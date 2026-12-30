import { importNamesOf } from "../analysis/imports/importChange";
import { RslImporterWinners } from "../analysis/imports/importerWinners";
import { RslImportRemovals } from "../analysis/imports/importRemovals";
import { moduleReferenceKey } from "../language/moduleName";
import { moduleIdOf, uriKey, type UriKey } from "../core/identity/uriKey";
import { RslProjectIndexView } from "../indexing/projectIndexView";
import type {
    PlatformModuleCatalog
} from "../builtins/platformModuleCatalog";
import {
    isRslDirectImportComplete,
    type IRslDirectImport
} from "../analysis/resolvedImportContext";
import {
    GetDynamicMacroReferencesFromTokens,
    GetImportDefinitionTargetsFromTokens,
    IImportDefinitionTarget,
    importTitle
} from "../execMacroDefinition";
import {
    IRslToken,
    normalizeIdentifier
} from "../parsing/lexer";
import {
    RslScopeResolver
} from "../scopeResolver";
import {
    IIndexedModule,
    RSL_MAX_LISTED_IMPORTERS,
    WorkspaceIndex
} from "../workspaceIndex";
import {
    CompletionItemKind,
    Diagnostic,
    DiagnosticSeverity
} from "vscode-languageserver";
import {
    createImportDiagnostic,
    normalizeModuleReference
} from "./diagnosticFactory";
import {
    type IRslDiagnosticStage,
    budgetExpired
} from "./stages";

/*
 * Проверки Import.
 *
 * Существование импортированного модуля, импорт самого себя,
 * неиспользуемый Import.
 */

/**
 * Повторный и конфликтующий по расширению Import.
 *
 * Строго локальная проверка: смотрит только на текст Import текущего файла и
 * не обращается к индексу, поэтому её результат не зависит от готовности
 * обхода workspace (см. addSelfImportDiagnostics).
 */
export function addBasicImportDiagnostics(
    module: IIndexedModule,
    result: Diagnostic[]
): void {
    const references = GetImportDefinitionTargetsFromTokens(module.lex.tokens);
    const seenImports = new Set<string>();
    const importedByStem = new Map<string, string>();

    for (const reference of references) {
        const normalizedImport = normalizeModuleReference(reference.moduleName);

        if (seenImports.has(normalizedImport)) {
            result.push(repeatedImport(module, reference));
        } else {
            seenImports.add(normalizedImport);
        }

        const stem = normalizedImport
            .replace(/^.*\//u, "")
            /* Resolver добавляет .mac к неизвестному расширению. */
            .replace(/\.(?:mac|rsm|d32|dlm)$/iu, "")
            .replace(/\.(?:mac|rsm|d32|dlm)$/iu, "");
        const previous = importedByStem.get(stem);
        if (previous && previous !== normalizedImport) {
            /*
             * Одно ли это и то же, решает каталог: см.
             * addLibraryImportDiagnostics.
             */
            if (!isLibraryPair(previous, normalizedImport)) {
                result.push(sameNameImport(module, reference));
            }
        } else if (stem) {
            importedByStem.set(stem, normalizedImport);
        }

        /*
         * Отсутствие файла в workspace не является ошибкой:
         * модуль может входить в базовую поставку RS-Bank.
         */
    }
}

/** Библиотека рядом с одноимённым файлом; к именам разбор приписал `.mac`. */
function isLibraryPair(left: string, right: string): boolean {
    const isLibrary = (name: string): boolean => name.endsWith(".d32.mac");
    const isMacro = (name: string): boolean => /^[^.]*\.mac$/u.test(
        name.replace(/^.*\//u, ""));

    return isLibrary(left) && isMacro(right) ||
        isLibrary(right) && isMacro(left);
}

function repeatedImport(
    module: IIndexedModule, reference: IImportDefinitionTarget
): Diagnostic {
    return createImportDiagnostic(
        module,
        reference,
        DiagnosticSeverity.Information,
        `Модуль ${importTitle(reference)} импортирован повторно`,
        "duplicate-import",
        true,
        {
            start: reference.start,
            end: reference.end,
            moduleName: reference.moduleName
        }
    );
}

function sameNameImport(
    module: IIndexedModule, reference: IImportDefinitionTarget
): Diagnostic {
    return createImportDiagnostic(
        module,
        reference,
        DiagnosticSeverity.Error,
        "Нельзя импортировать файлы с одинаковым именем и " +
            "разными расширениями",
        "duplicate-import-basename"
    );
}

/**
 * `Import osfile, "osfile.d32"` — повтор, если своего osfile.mac в проекте
 * нет; иначе это два разных модуля с одним именем.
 *
 * Проверка workspace-фазы: ответ зависит от состава проекта и каталога.
 */
export function addLibraryImportDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    platform: PlatformModuleCatalog | undefined,
    result: Diagnostic[]
): void {
    const seen = new Map<string, IImportDefinitionTarget>();
    const names = new Set<string>();
    const hasFile = (name: string): boolean =>
        index.resolveWorkspaceFile(name).kind !== "missing" ||
        index.importedModule(name) !== undefined;

    for (const reference of GetImportDefinitionTargetsFromTokens(
        module.lex.tokens
    )) {
        const name = normalizeModuleReference(reference.moduleName);
        const stem = name.replace(/^.*\//u, "").replace(/(?:\.d32)?\.mac$/u, "");
        const previous = seen.get(stem);

        /* То же написание второй раз назвала локальная проверка. */
        if (names.has(name)) {
            continue;
        }

        names.add(name);

        if (!previous) {
            seen.set(stem, reference);
        } else if (isLibraryPair(
            normalizeModuleReference(previous.moduleName), name
        )) {
            result.push(
                [previous, reference].every(({ rawText }) =>
                    platform?.importsPlatformModule(rawText, hasFile))
                    ? repeatedImport(module, reference)
                    : sameNameImport(module, reference)
            );
        }
    }
}

/**
 * Файл импортирует сам себя.
 *
 * Проверка workspace-фазы, а не локальной: имя из Import сопоставляется с
 * файлом через каталог workspace и загруженные модули, то есть результат
 * зависит от готовности индекса. В локальной фазе она молча пропадала бы на
 * файлах, открытых до завершения обхода workspace — ключ локального кэша
 * состояние индекса не учитывает и пересчёта бы не случилось.
 */
export function addSelfImportDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    result: Diagnostic[]
): void {
    for (const reference of GetImportDefinitionTargetsFromTokens(
        module.lex.tokens
    )) {
        const imported = index.importedModule(reference.moduleName);
        const workspaceUri = index.findWorkspaceFileUri(reference.moduleName);

        if (
            (imported && imported.uri === module.uri) ||
            workspaceUri === module.uri
        ) {
            result.push(createImportDiagnostic(
                module,
                reference,
                DiagnosticSeverity.Warning,
                `Файл импортирует сам себя: ${importTitle(reference)}`,
                "self-import"
            ));
        }
    }
}

export interface IUnusedImportContext {
    references: readonly IImportDefinitionTarget[];
    importInfos: Array<{
        reference: IImportDefinitionTarget;
        closureUris: Set<string>;
        publicNames: Set<string>;
        /**
         * Полон ли контекст ЭТОГО Import.
         *
         * Пока нет — вывод «не используется» делать нельзя: имя, которым
         * Import оправдан, может лежать в непрочитанной части его цепочки.
         */
        complete: boolean;
    }>;
    allPublicNames: Set<string>;
    usedImportedUris: Set<string>;
    directImports: readonly IRslDirectImport[];
    platformModules?: PlatformModuleCatalog;
    /** Имена прикладных модулей, встреченные в файле, и чьи они. */
    platformNames: Map<string, readonly string[]>;
}

/**
 * Неиспользуемые Import — порциями.
 *
 * Проверка идёт по всем идентификаторам файла и для похожих на импортированное
 * имя обращается к резолверу. Одним куском на модуле 700 КБ это занимало поток
 * на двадцать миллисекунд; теперь бюджет сверяется перед каждым обращением, а
 * дешёвый просмотр — изредка, как и в остальных таких проверках.
 *
 * Резолвер берётся общий: свой означал бы холодные кэши на каждый пересчёт.
 */
export function createUnusedImportStage(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    result: Diagnostic[]
): IRslDiagnosticStage {
    let context: IUnusedImportContext | undefined;
    let cursor = 0;

    return (_isCancelled, shouldYield) => {
        /* Бюджет уже израсходован соседним этапом: см. createScanStage. */
        if (shouldYield?.() === true) {
            return true;
        }

        if (!context) {
            /*
             * Каталог прикладных модулей берётся у резолвера: без него
             * `Import PTInter` выглядит ненайденным файлом, а не
             * прикладным модулем, и полнота считается не про то.
             */
            context = prepareUnusedImports(module, index, resolver);
        }

        cursor = scanImportUsage(
            module, index, resolver, context, cursor, shouldYield
        );

        if (cursor < module.lex.tokens.length) {
            return true;
        }

        reportUnusedImports(module, index, context, result);

        return false;
    };
}

/**
 * Какие Import оправданы именами файла.
 *
 * Возвращает, до какого токена дошёл: число токенов — просмотрено всё.
 * Обход один на предупреждение и на действие «удалить неиспользуемые», иначе
 * они назвали бы разное.
 */
export function scanImportUsage(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    context: IUnusedImportContext,
    from = 0,
    shouldYield?: () => boolean
): number {
    const tokens = module.lex.tokens;

    for (let cursor = from; cursor < tokens.length; cursor++) {
        const token = tokens[cursor];
        const imported = token.kind === "identifier" &&
            context.allPublicNames.has(normalizeIdentifier(token.value)) &&
            !insideImport(token, context);

        if (
            imported
                ? shouldYield?.() === true
                : budgetExpired(cursor - from, shouldYield)
        ) {
            return cursor;
        }

        if (imported) {
            markUsedImport(module, index, resolver, token, context);
        } else if (token.kind === "identifier") {
            notePlatformName(module, resolver, cursor, context);
        }
    }

    return tokens.length;
}

/** Имя модуля в самом Import использованием не считается. */
function insideImport(
    token: IRslToken,
    context: IUnusedImportContext
): boolean {
    return context.references.some(reference =>
        reference.start <= token.start && token.end <= reference.end);
}

/** Что импортировано и какие имена оттуда видны: считается один раз. */
export function prepareUnusedImports(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver
): IUnusedImportContext {
    const platformModules = resolver.platformModuleCatalog;
    const references = GetImportDefinitionTargetsFromTokens(module.lex.tokens);
    const dynamicMacroNames = GetDynamicMacroReferencesFromTokens(module.lex.tokens);
    const importInfos: IUnusedImportContext["importInfos"] = [];

    /*
     * Полнота считается отдельно для каждого прямого Import: см.
     * getResolvedImportContext. Соседний непрозрачный Import на вывод про
     * этот влиять не должен.
     */
    const context = resolver.getResolvedImportContext(module.uri);
    /*
     * Ключ — каноническая идентичность модуля, а не написание: ссылка даёт
     * `beta.mac`, директива `beta`, и это один и тот же модуль.
     */
    const byName = new Map(context.directImports.map(item =>
        [moduleIdOf(item.name) as string, item]));

    for (const reference of references) {
        const direct = byName.get(
            moduleIdOf(reference.moduleName) as string
        );

        /*
         * Имя разрешает общий resolver — он один знает порядок «проект,
         * потом библиотеки». Поиск среди загруженных по базовому имени
         * этого порядка не знает.
         */
        if (!direct || direct.kind !== "workspace" || !direct.uri) {
            continue;
        }

        const imported = index.getModule(direct.uri);

        /* Проверяем только модули, известные текущему проекту. */
        if (!imported || imported.uri === module.uri) {
            continue;
        }

        const closure = [...direct.closureUris]
            .map(item => index.getModule(item))
            .filter((item): item is IIndexedModule => item !== undefined);
        const closureUris = new Set(closure.map(item => item.uri));
        const publicNames = new Set<string>();

        closure.forEach(item => {
            item.symbolTree.children
                .filter(child => !child.isPrivate)
                .filter(child =>
                    child.kind === CompletionItemKind.Variable ||
                    child.kind === CompletionItemKind.Constant ||
                    child.kind === CompletionItemKind.Function ||
                    child.kind === CompletionItemKind.Class
                )
                .forEach(child =>
                    publicNames.add(normalizeIdentifier(child.name))
                );
        });

        importInfos.push({
            reference,
            closureUris,
            publicNames,
            complete: isRslDirectImportComplete(direct)
        });
    }

    const allPublicNames = new Set<string>();
    importInfos.forEach(info =>
        info.publicNames.forEach(name => allPublicNames.add(name))
    );

    const usedImportedUris = new Set<string>();

    /*
     * Динамические вызовы учитываются сразу: их немного, и они не зависят от
     * обхода токенов.
     */
    dynamicMacroNames.forEach(name => {
        index.findImportedSymbols(module.uri, name)
            .forEach(resolved => usedImportedUris.add(resolved.uri));
    });

    return {
        references,
        importInfos,
        allPublicNames,
        usedImportedUris,
        directImports: context.directImports,
        platformModules,
        platformNames: new Map()
    };
}

/**
 * Запомнить имя прикладного модуля, которым файл пользуется.
 *
 * Прикладной модуль приходит и по цепочке: `Import utils` открывает имена
 * CTInter, который подключает utils. Среди объявлений файлов проекта такого
 * имени нет, и Import выглядел неиспользуемым.
 */
function notePlatformName(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    tokenIndex: number,
    context: IUnusedImportContext
): void {
    const token = module.lex.tokens[tokenIndex];
    const name = normalizeIdentifier(token.value);

    if (!context.platformModules || context.platformNames.has(name)) {
        return;
    }

    const owners = context.platformModules.modulesDeclaring(name);

    if (owners.length === 0 || insideImport(token, context)) {
        return;
    }

    /* Член объекта и своё объявление к прикладному модулю не относятся. */
    if (
        module.lex.tokens[tokenIndex - 1]?.raw === "." ||
        resolver.resolveAt(module.uri, module.symbolTree, token.start)
            ?.uri === module.uri
    ) {
        return;
    }

    context.platformNames.set(name, owners);
}

/** Одна ссылка: из какого импортированного модуля пришло это имя. */
function markUsedImport(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    token: IRslToken,
    context: IUnusedImportContext
): void {
    const candidates = index.findImportedSymbols(module.uri, token.value);

    if (candidates.length > 1) {
        candidates.forEach(candidate =>
            context.usedImportedUris.add(candidate.uri)
        );

        return;
    }

    const resolved = resolver.resolveAt(
        module.uri,
        module.symbolTree,
        token.start
    );

    if (resolved && resolved.uri !== module.uri) {
        context.usedImportedUris.add(resolved.uri);
    }
}

/**
 * Import, без которых файл и все, кто его подключает, обойдутся.
 *
 * Один ответ на двоих: предупреждение в Problems и действие «удалить
 * неиспользуемые Import» обязаны называть одно и то же.
 */
export function findUnusedImportInfos(
    module: IIndexedModule,
    index: WorkspaceIndex,
    context: IUnusedImportContext
): IUnusedImportContext["importInfos"] {
    const { importInfos, usedImportedUris } = context;
    const candidates = importInfos.filter(info => {
        /*
         * Контекст этого Import неполон: часть его цепочки ещё не
         * прочитана, неоднозначна или непрозрачна. Имя, которым он
         * оправдан, может лежать именно там — и «не используется» тогда
         * неправда. Сосед с таким же изъяном проверку не выключает: у
         * каждого Import полнота своя.
         */
        if (!info.complete) {
            return false;
        }

        /* Модуль без публичных объявлений может импортироваться ради side effects. */
        if (info.publicNames.size === 0) {
            return false;
        }

        return !Array.from(info.closureUris)
            .some(uri => usedImportedUris.has(uri));
    });

    if (candidates.length === 0) {
        return candidates;
    }

    const directOf = new Map(context.directImports.map(item =>
        [moduleIdOf(item.name) as string, item]));
    const importOf = (
        info: IUnusedImportContext["importInfos"][number]
    ): IRslDirectImport | undefined => directOf.get(
        moduleIdOf(info.reference.moduleName) as string
    );
    const doubtful = new Set(candidates.map(importOf));
    const staying = new Set<string>();

    context.directImports
        .filter(item => !doubtful.has(item))
        .forEach(item => item.platformModules.forEach(name =>
            staying.add(normalizeIdentifier(name))));

    /* Прикладные модули, которые без сомнительных Import пропали бы. */
    const needed = new Set<string>();

    context.platformNames.forEach(owners => {
        const keys = owners.map(normalizeIdentifier);

        if (!keys.some(key => staying.has(key))) {
            keys.forEach(key => needed.add(key));
        }
    });

    const names = importNamesOf(module.lex.tokens);
    const importers = new RslImporterWinners(
        index, module.uri, [...names.values()]
    );
    const removals = new RslImportRemovals(index, names, left => {
        const after = [...left.values()];

        return (importers.problem(after) ||
            importers.shakyWithOthers(after)) !== undefined;
    });

    return candidates.filter(info => {
        const direct = importOf(info);

        if (
            direct?.uri === undefined ||
            [...direct.platformModules].some(name =>
                needed.has(normalizeIdentifier(name))) ||
            importersNeedImport(index, module.uri, direct.uri)
        ) {
            return false;
        }

        return removals.accept(
            moduleReferenceKey(info.reference.moduleName),
            direct.closureUris
        );
    });
}

/**
 * Потеряет ли модуль кто-то из тех, кто подключает этот файл.
 *
 * Имена видны по всей цепочке, поэтому Import бывает нужен не самому файлу, а
 * тем, кто его подключил. Пользуются ли они этими именами, без чтения их
 * текста не узнать, поэтому хватает того, что другого пути к модулю у них
 * нет.
 *
 * Другой путь обязан остаться и после остальных советов — их выполняют
 * вместе. Поэтому не считаются:
 *
 *   прямой Import подключившего: он приходит через этот файл, и его назовёт
 *   лишним redundant-import;
 *   Import в файле, который по порядку позже: там совет опирается на этот
 *   файл. Первый по порядку не опирается ни на кого и свой Import сохраняет;
 *   Import внутри кольца: у взаимных зависимостей первого по порядку нет.
 *
 * Общий модуль вроде utils не проверяется вовсе: его Import и есть стартовый
 * набор для остальных, и убирать из него нечего.
 */
function importersNeedImport(
    index: WorkspaceIndex,
    uri: string,
    importedUri: string
): boolean {
    if (!index.ensureImportersKnown()) {
        /* Кто подключает файл, неизвестно: советовать удаление нельзя. */
        return true;
    }

    const view = new RslProjectIndexView(index);
    const importers = view.dependentsOf(uri);

    if (importers.length > RSL_MAX_LISTED_IMPORTERS) {
        return true;
    }

    if (importers.length === 0) {
        return false;
    }

    const own = uriKey(uri);
    const wanted = uriKey(importedUri);
    const ring = new Set<UriKey>();

    for (const { key } of importChain(view, importedUri)) {
        ring.add(key);
    }

    if (ring.has(own)) {
        return true;
    }

    return importers.some(importer => {
        const first = uriKey(importer.uri);

        for (const { key, from } of importChain(view, importer.uri, wanted)) {
            if (
                key === wanted &&
                from !== first && from < own && !ring.has(from)
            ) {
                return false;
            }
        }

        return true;
    });
}

/**
 * Все Import по цепочке от файла: что подключено и кем.
 *
 * end — модуль, дальше которого идти незачем.
 */
function* importChain(
    view: RslProjectIndexView,
    uri: string,
    end?: UriKey
): IterableIterator<{ key: UriKey; from: UriKey }> {
    const seen = new Set<UriKey>([uriKey(uri)]);

    const queue = [uri];

    for (const current of queue) {
        const from = uriKey(current);

        for (const name of view.importsOf(current)) {
            const target = view.resolveModule(name);

            if (target.kind !== "resolved") {
                continue;
            }

            const key = uriKey(target.value);

            yield { key, from };

            if (key !== end && !seen.has(key)) {
                seen.add(key);
                queue.push(target.value);
            }
        }
    }
}

/** Итог обхода: какие Import остались невостребованными. */
export function reportUnusedImports(
    module: IIndexedModule,
    index: WorkspaceIndex,
    context: IUnusedImportContext,
    result: Diagnostic[]
): void {
    findUnusedImportInfos(module, index, context).forEach(info => {
        result.push(createImportDiagnostic(
            module,
            info.reference,
            DiagnosticSeverity.Warning,
            `Импорт ${importTitle(info.reference)}, возможно, не используется`,
            "unused-import",
            true,
            {
                start: info.reference.start,
                end: info.reference.end,
                moduleName: info.reference.moduleName
            }
        ));
    });
}
