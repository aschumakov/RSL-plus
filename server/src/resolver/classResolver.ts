import { CompletionItemKind } from "vscode-languageserver";

import { isRslType } from "../language/rslLanguageReference";
import { normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedSymbol } from "../workspaceIndex";
import { IMPORT_CONTEXT_STATE_DEPENDS } from "./importContexts";
import {
    type IRslExternalClass,
    type IRslFastClass,
    RSL_BUILTIN_URI
} from "./resolvedSymbol";
import { RslResolverPart } from "./resolverPart";
import { getChildrenByName } from "./scopeLookup";

/**
 * Класс по имени: в файле, в Import, в проекте, среди встроенных.
 */
export class RslClassResolver extends RslResolverPart {
    /** Разрешает имя в позиции типа, не позволяя переменной затенить CLASS. */
    resolveTypeName(
        uri: string,
        tree: RslSymbol,
        name: string
    ): IIndexedSymbol | undefined {
        return this.findClassSymbol(uri, tree, name);
    }

    /**
     * Ревизия прикладных каталогов.
     *
     * Входит в ключ сеанса Completion: состав подсказок зависит от того,
     * какие модули уже прочитаны, и догрузка каталога обязана попасть в
     * следующий сеанс, а не изменить уже открытый список.
     */
    get catalogRevision(): number {
        return this.platformModules?.revision ?? 0;
    }

    /**
     * Класс по имени для быстрого пути: модуль workspace, встроенный или
     * прикладной.
     *
     * Порядок тот же, что у полного разрешения имени типа, и живёт он здесь, а
     * не в реестре подсказок: правила видимости — знание resolver, и дублировать
     * их значит однажды разойтись.
     */
    findFastClass(
        uri: string,
        className: string,
        imports: readonly string[]
    ): IRslFastClass | undefined {
        const find = (): IRslFastClass | undefined =>
            this.searchFastClass(uri, className, imports);

        /*
         * Одни и те же классы файл спрашивает на каждом обращении через точку,
         * а поиск обходит всё, что видно через Import. Запомнить можно ответ
         * по разобранным Import; по свежим, из набираемого текста, — нельзя.
         */
        return imports === this.index.getModule(uri)?.imports
            ? this.state.remember(
                uri,
                "fastClass:" + normalizeIdentifier(className),
                IMPORT_CONTEXT_STATE_DEPENDS,
                find
            )
            : find();
    }

    private searchFastClass(
        uri: string,
        className: string,
        imports: readonly string[]
    ): IRslFastClass | undefined {
        /*
         * Обход начинается со СВЕЖЕГО списка Import, а не с того, что лежит в
         * разобранной модели документа: она отстаёт на правку, и только что
         * набранный Import иначе не действовал бы.
         */
        const found = this.findWorkspaceClasses(
            this.resolveImportUris(imports),
            className,
            2
        );

        /*
         * Одноимённые классы в разных Import — неоднозначность. Какой выберет
         * компилятор, без полной модели неизвестно, и показать члены наугад хуже,
         * чем не показать ничего.
         */
        if (found.length > 1) {
            return undefined;
        }

        if (found.length === 1) {
            return found[0];
        }

        const external = this.findExternalClass(uri, className, imports);

        return external
            ? { symbol: external.symbol, owner: external }
            : undefined;
    }

    /** URI модулей из списка Import; неразрешённые пропускаются. */
    private resolveImportUris(imports: readonly string[]): string[] {
        const result: string[] = [];

        for (const name of imports) {
            const resolved = this.index.resolveWorkspaceFile(name);

            if (resolved.kind === "resolved") {
                result.push(resolved.value);
            }
        }

        return result;
    }

    /**
     * База класса, разрешённая относительно ЕГО источника.
     *
     * Класс модуля workspace может наследовать класс того же модуля, класс его
     * Import, встроенный или прикладной — переход между источниками обязан
     * работать в обе стороны. Класс прикладного модуля разрешает базу через
     * своего владельца: одноимённый класс проекта в его иерархию попасть не
     * должен.
     */
    findFastBaseClass(
        from: IRslFastClass,
        baseClassName: string,
        imports: readonly string[]
    ): IRslFastClass | undefined {
        if (!baseClassName) {
            return undefined;
        }

        if (from.owner) {
            const base = this.findExternalBaseClass(from.owner, baseClassName);

            return base ? { symbol: base.symbol, owner: base } : undefined;
        }

        if (!from.moduleUri) {
            return undefined;
        }

        /*
         * Класс своего модуля перекрывает импортированные, поэтому сначала
         * ищется только он сам.
         */
        const inOwn = this.findClassInModule(from.moduleUri, baseClassName);

        if (inOwn) {
            return inOwn;
        }

        const owned = this.index.getModule(from.moduleUri);
        /*
         * Среди подключений допускается ровно один кандидат: две одноимённые
         * базы — неоднозначность, и какую выберет компилятор, без полной
         * модели неизвестно.
         */
        const imported = this.findWorkspaceClasses(
            this.resolveImportUris(owned ? owned.imports : []),
            baseClassName,
            2
        );

        if (imported.length > 1) {
            return undefined;
        }

        if (imported.length === 1) {
            return imported[0];
        }

        /* В модуле базы нет: остаются встроенные и прикладные классы. */
        const external = this.findExternalClass(
            from.moduleUri,
            baseClassName,
            owned ? owned.imports : imports
        );

        return external
            ? { symbol: external.symbol, owner: external }
            : undefined;
    }

    /** Класс с таким именем в одном модуле, без его подключений. */
    private findClassInModule(
        uri: string,
        className: string
    ): IRslFastClass | undefined {
        const module = this.index.getModule(uri);

        if (!module) {
            return undefined;
        }

        const wanted = normalizeIdentifier(className);
        const symbol = module.symbolTree.children.find(item =>
            item.kind === CompletionItemKind.Class &&
            normalizeIdentifier(item.name) === wanted
        );

        return symbol ? { symbol, moduleUri: uri } : undefined;
    }

    /** Классы с таким именем в модулях и во всём, что видно через их Import. */
    private findWorkspaceClasses(
        seeds: readonly string[],
        className: string,
        limit: number
    ): IRslFastClass[] {
        const wanted = normalizeIdentifier(className);
        const seen = new Set<string>();
        const queue = seeds.slice();
        const result: IRslFastClass[] = [];

        for (let position = 0; position < queue.length; position++) {
            const current = queue[position];

            if (seen.has(current)) {
                continue;
            }
            seen.add(current);
            const module = this.index.getModule(current);

            if (!module) {
                continue;
            }

            const symbol = module.symbolTree.children.find(item =>
                item.kind === CompletionItemKind.Class && !item.isPrivate &&
                normalizeIdentifier(item.name) === wanted
            );

            if (symbol) {
                result.push({ symbol, moduleUri: current });

                if (result.length >= limit) {
                    return result;
                }
            }

            for (const name of module.imports) {
                const resolved = this.index.resolveWorkspaceFile(name);

                if (resolved.kind === "resolved") {
                    queue.push(resolved.value);
                }
            }
        }

        return result;
    }

    /** База внешнего класса, разрешённая относительно его модуля. */
    findExternalBaseClass(
        owner: IRslExternalClass,
        baseClassName: string
    ): IRslExternalClass | undefined {
        if (!baseClassName) {
            return undefined;
        }

        if (owner.moduleKey) {
            const platform = this.platformModules?.findBaseClass(
                owner.moduleKey,
                baseClassName
            );

            if (platform) {
                return {
                    symbol: platform.symbol,
                    moduleKey: platform.moduleKey
                };
            }
        }

        /* У класса стандартной библиотеки модуля нет: база тоже встроенная. */
        const builtin = this.builtins.findClass(baseClassName);

        return builtin ? { symbol: builtin, moduleKey: "" } : undefined;
    }

    private findExternalClass(
        uri: string,
        className: string,
        seedImports: readonly string[]
    ): IRslExternalClass | undefined {
        const builtin = this.builtins.findClass(className);

        if (builtin) {
            return { symbol: builtin, moduleKey: "" };
        }

        const platform = this.platformModules?.findClass(
            this.parts.imports.visiblePlatformModules(uri, seedImports),
            className
        );

        return platform
            ? { symbol: platform.symbol, moduleKey: platform.moduleKey }
            : undefined;
    }

    findClassSymbol(
        uri: string,
        tree: RslSymbol,
        typeName: string
    ): IIndexedSymbol | undefined {
        const normalizedType = normalizeIdentifier(typeName);
        const localClass = (getChildrenByName(tree).get(normalizedType) || [])
            .find(child =>
                child.kind === CompletionItemKind.Class
            );

        if (localClass) {
            return { uri, symbolId: localClass.id, symbol: localClass };
        }

        /*
         * Полное Import-замыкание — и на этом поиск по проекту заканчивается.
         *
         * Глобального обхода workspace здесь больше нет. Он находил класс в
         * файле, который текущий документ не импортирует: подсказка и переход
         * работали, а компилятор такое имя не знает. Хуже того, при двух
         * одноимённых классах в проекте выбирался произвольный из них — тот, что
         * первым попал в индекс. Неимпортированные имена остаются делом Auto
         * Import: см. features/completion/autoImportProvider.
         */
        const imported = this.index.findImportedSymbols(uri, normalizedType)
            .find(symbol =>
                symbol.symbol.kind === CompletionItemKind.Class
            );

        if (imported) {
            return imported;
        }

        const builtin = this.builtins.findClass(normalizedType);
        if (builtin) {
            return {
                uri: RSL_BUILTIN_URI,
                symbolId: builtin.id,
                symbol: builtin
            };
        }

        /*
         * Класс прикладного модуля — последним: он доступен только через
         * Import, поэтому не должен перекрывать ни файл проекта, ни встроенный
         * класс с тем же именем.
         */
        const platform = this.platformModules?.findClass(
            this.parts.imports.visiblePlatformModules(uri),
            normalizedType
        );

        return platform
            ? {
                uri: RSL_BUILTIN_URI,
                symbolId: platform.symbol.id,
                symbol: platform.symbol,
                platformModule: platform.moduleKey
            }
            : undefined;
    }

    /** Существует ли такой тип: примитив языка или разрешимый класс. */
    isResolvableTypeName(
        uri: string,
        tree: RslSymbol,
        typeName: string
    ): boolean {
        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return false;
        }

        return isRslType(typeName) ||
            !!this.findClassSymbol(uri, tree, typeName);
    }
}
