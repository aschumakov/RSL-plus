import { type CompletionItem, CompletionItemKind } from "vscode-languageserver";

import { type IRslHotStamp, sameRslHotStamp } from "../analysis/semanticState";
import {
    normalizeIdentifier,
    normalizeReferenceIdentifier,
    tokenAtOffset
} from "../parsing/lexer";
import { createSymbolId, RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import { RSL_BUILTIN_URI } from "./resolvedSymbol";
import { RslResolverPart } from "./resolverPart";
import {
    ACCEPT_ANY,
    getChildrenByName,
    getScopeChain,
    innermostClass,
    isHiddenFromNestedScope,
    selectBestVisibleCandidate
} from "./scopeLookup";

/**
 * Запись кэша разрешения имён: результат и интервал его действительности.
 *
 * Интервал обязателен. До объявления имя видит внешнюю область, после —
 * местную, и кэш без границ отвечал бы на «использование выше объявления» так
 * же, как на «использование ниже».
 */
interface IResolutionCacheEntry {
    from: number;
    to: number;
    resolved: IIndexedSymbol | undefined;
}

/** Разрешённые имена по самой внутренней области, где о них спросили. */
type ScopeNames = Map<
    RslSymbol | undefined,
    Map<string, IResolutionCacheEntry>
>;

function namesOfScope(
    cache: ScopeNames,
    scope: RslSymbol | undefined
): Map<string, IResolutionCacheEntry> {
    let names = cache.get(scope);

    if (!names) {
        names = new Map();
        cache.set(scope, names);
    }

    return names;
}

/*
 * Прочие фильтры различаются по ссылке на функцию. Их всего несколько и все
 * заданы константами модуля, поэтому ссылка — устойчивый ключ; переменные в
 * замыкании фильтров не участвуют.
 */
const acceptTags = new WeakMap<(symbol: RslSymbol) => boolean, string>();
let acceptTagCounter = 0;

function acceptTag(accept: (symbol: RslSymbol) => boolean): string {
    let tag = acceptTags.get(accept);

    if (tag === undefined) {
        tag = `f${++acceptTagCounter}`;
        acceptTags.set(accept, tag);
    }

    return tag;
}

/**
 * Имя без получателя: области видимости, предки класса, Import, платформа.
 */
export class RslNameResolver extends RslResolverPart {
    resolutionCacheHits = 0;
    resolutionCacheMisses = 0;

    /**
     * Разрешение имени по паре «область + имя», а не по позиции токена.
     *
     * Кэш по позиции помогает только повторному запросу той же версии: внутри
     * одного построения подсветки каждый токен — свой ключ, и все промахиваются.
     * Между тем на файле 379 КБ 37 627 идентификаторов дают 34 различные пары
     * «область + имя».
     */
    private namesByModule = new WeakMap<IIndexedModule, {
        stamp: IRslHotStamp;
        byScope: ScopeNames;
    }>();

    getCacheStats(): { hits: number; misses: number } {
        return {
            hits: this.resolutionCacheHits,
            misses: this.resolutionCacheMisses
        };
    }

    /**
     * Обычное разрешение имени: только то, что видно компилятору в этой точке.
     *
     * Порядок фиксирован и совпадает с правилами языка:
     *
     *   1. параметры и локальные переменные текущего Macro или метода;
     *   2. собственные свойства и методы текущего класса — по имени, без this;
     *   3. унаследованные свойства и методы;
     *   4. имена текущего модуля;
     *   5. полное Import-замыкание;
     *   6. стандартная библиотека;
     *   7. импортированные прикладные модули.
     *
     * Глобального поиска по workspace здесь НЕТ. Он находил символ в файле,
     * который документ не импортирует: Hover, Definition, подсветка и вывод типа
     * показывали имя как известное, а компилятор его не знает. Неимпортированные
     * имена — дело Auto Import, у которого поиск по проекту свой: см.
     * features/completion/autoImportProvider.
     */
    resolveName(
        uri: string,
        tree: RslSymbol,
        name: string,
        offset: number,
        /*
         * Ограничение на род символа.
         *
         * В позиции вызова годятся только класс, процедура и метод: переменная
         * с тем же именем вызываемым быть не может. Без этого `service =
         * Service()` внутри `Var service;` разрешал бы Service в саму
         * переменную — и тип переменной остался бы неизвестным.
         */
        accept: (symbol: RslSymbol) => boolean = ACCEPT_ANY
    ): IIndexedSymbol | undefined {
        const referenceName = normalizeReferenceIdentifier(name);
        const chain = getScopeChain(tree, offset);
        /*
         * Кэш по паре «область + имя» с интервалом действительности.
         *
         * Одно и то же имя в одной области разрешается в одно и то же — но
         * только пока смещение не пересекло объявление-кандидата: до объявления
         * имя видит внешнюю область, после — местную. Поэтому ключа мало,
         * нужен ещё интервал, внутри которого набор видимых кандидатов тот же.
         *
         * Ради этого всё и делается: на файле 379 КБ 37 627 идентификаторов
         * дают 34 различные пары «область + имя», то есть повторность 1107 раз,
         * и без кэша каждый из них заново обходит цепочку областей, наследование
         * и Import-замыкание. Разрешение имён — 98% времени семантической
         * подсветки.
         */
        const cache = this.nameResolutionCache(uri);
        const names = cache && namesOfScope(cache, chain[chain.length - 1]);
        const key = accept === ACCEPT_ANY
            ? referenceName
            : `${acceptTag(accept)}|${referenceName}`;
        const entry = names?.get(key);

        if (entry && offset >= entry.from && offset <= entry.to) {
            this.resolutionCacheHits++;
            return entry.resolved;
        }

        this.resolutionCacheMisses++;
        const resolved = this.resolveNameUncached(
            uri,
            tree,
            referenceName,
            offset,
            accept,
            chain
        );

        if (names) {
            names.set(key, {
                ...this.resolutionValidity(chain, referenceName, offset),
                resolved
            });
        }

        return resolved;
    }

    private resolveNameUncached(
        uri: string,
        tree: RslSymbol,
        referenceName: string,
        offset: number,
        accept: (symbol: RslSymbol) => boolean,
        chain: RslSymbol[]
    ): IIndexedSymbol | undefined {
        const pick = (
            scope: RslSymbol,
            nested = false
        ): RslSymbol | undefined => {
            const candidates = getChildrenByName(scope).get(referenceName);
            return candidates
                ? selectBestVisibleCandidate(
                    candidates.filter(candidate =>
                        accept(candidate) &&
                        !(nested && isHiddenFromNestedScope(scope, candidate))
                    ),
                    offset
                )
                : undefined;
        };

        /* 1–2: от внутренней области к внешней, кроме самого модуля. */
        for (let position = chain.length - 1; position >= 1; position--) {
            const selected = pick(
                chain[position],
                position < chain.length - 1
            );

            if (selected) {
                return {
                    uri,
                    symbolId: selected.id,
                    symbol: selected
                };
            }
        }

        /* 3: унаследованные члены текущего класса — ближайшего изнутри. */
        const currentClass = innermostClass(chain);

        if (currentClass) {
            const inherited = this.parts.hierarchy.resolveInheritedMember(
                uri,
                tree,
                offset,
                { uri, symbolId: currentClass.id, symbol: currentClass },
                referenceName
            );

            if (inherited && accept(inherited.symbol)) {
                return inherited;
            }

            /*
             * Предопределённый инициализатор базового класса: Init + имя базы.
             * В тексте его объявления нет, поэтому среди детей класса он и не
             * найдётся — но именем он существует.
             */
            const initializer = this.resolveBaseInitializer(
                uri,
                tree,
                referenceName,
                { uri, symbolId: currentClass.id, symbol: currentClass }
            );

            if (initializer && accept(initializer.symbol)) {
                return initializer;
            }
        }

        /* 4: имена модуля. */
        const moduleSymbol = pick(tree);

        if (moduleSymbol) {
            return {
                uri,
                symbolId: moduleSymbol.id,
                symbol: moduleSymbol
            };
        }

        /* 5: полное Import-замыкание. */
        const imported = this.index
            .findImportedSymbols(uri, referenceName)
            .find(item => accept(item.symbol));

        if (imported) {
            return imported;
        }

        /* 6: стандартная библиотека. */
        const builtin = this.builtins.findSymbol(referenceName);

        if (builtin && accept(builtin)) {
            return {
                uri: RSL_BUILTIN_URI,
                symbolId: builtin.id,
                symbol: builtin
            };
        }

        /*
         * 7: символ импортированного прикладного модуля — последним, после
         * объявлений файла, импортированных модулей проекта и стандартной
         * библиотеки: он доступен только через Import и не должен перекрывать
         * одноимённое объявление, которое ближе к пользователю.
         */
        const platform = this.platformModules?.findSymbol(
            this.parts.imports.visiblePlatformModules(uri),
            referenceName
        );

        return platform && accept(platform.symbol)
            ? {
                uri: RSL_BUILTIN_URI,
                symbolId: platform.symbol.id,
                symbol: platform.symbol,
                platformModule: platform.moduleKey
            }
            : undefined;
    }

    /**
     * Интервал смещений, внутри которого разрешение имени не меняется.
     *
     * Ответ зависит от смещения только через видимость объявлений: пока оно не
     * пересекло ни одного кандидата с этим именем, набор видимого тот же, а
     * значит и результат. Границами служат ближайшие объявления-кандидаты слева
     * и справа, а также границы самой внутренней области — за ней меняется уже
     * цепочка областей.
     */
    private resolutionValidity(
        chain: readonly RslSymbol[],
        referenceName: string,
        offset: number
    ): { from: number; to: number } {
        const innermost = chain[chain.length - 1];
        let from = innermost ? innermost.range.start : 0;
        let to = innermost ? innermost.range.end : Number.MAX_SAFE_INTEGER;

        for (const scope of chain) {
            const candidates = getChildrenByName(scope).get(referenceName);

            if (!candidates) {
                continue;
            }

            for (const candidate of candidates) {
                /*
                 * Границей служит НАЧАЛО имени объявления, а не конец.
                 *
                 * На самом имени запрос обязан разрешиться в это объявление, а
                 * до него — во внешнее. То есть ответ меняется ровно в
                 * selectionRange.start. С границей по концу имени оба смещения
                 * попадали в один интервал, и ответ зависел от того, какой из
                 * них спросили первым: `Var x` внутри Macro разрешался во
                 * внешний x, если до этого спрашивали строку выше.
                 */
                const boundary = candidate.selectionRange.start;

                if (boundary <= offset) {
                    from = Math.max(from, boundary);
                } else {
                    to = Math.min(to, boundary - 1);
                }
            }
        }

        return { from, to };
    }

    /**
     * Кэш разрешения имён этого модуля.
     *
     * Живёт ровно столько же, сколько кэш по позициям токенов: пока не сменился
     * Import-контекст и пока это та же модель документа. Модель неизменяема, и
     * новая версия файла даёт новый объект — старый кэш уходит с ним.
     */
    private nameResolutionCache(
        uri: string
    ): ScopeNames | undefined {
        const module = this.index.getModule(uri);

        if (!module) {
            return undefined;
        }

        /*
         * Актуальность проверяется парой чисел, а не ключом Import-контекста.
         *
         * Ключ — строка, и он собирает Import-замыкание. Первая версия этого
         * кэша звала его на каждое разрешение имени и на каждую запись: 75 288
         * вызовов на файл вместо 37 627 разрешений, и кэш вышел дороже того,
         * что он экономил. Ревизии индекса и каталога меняются ровно тогда же,
         * когда изменился бы ключ, а стоят одно сравнение. Ревизия — документа,
         * а не всего индекса: см. getSemanticRevision.
         */
        const stamp = this.state.hotStamp(module.uri);
        let cache = this.namesByModule.get(module);

        if (!cache || !sameRslHotStamp(cache.stamp, stamp)) {
            cache = { stamp, byScope: new Map() };
            this.namesByModule.set(module, cache);
        }

        return cache.byScope;
    }

    /**
     * Предопределённый инициализатор базового класса.
     *
     * Руководство: «Для инициализации базового класса необходимо вызвать
     * предопределенный метод, название которого образуется путем добавления к
     * имени класса приставки Init». То есть `Class (Персона) Сотрудник`
     * вызывает `InitПерсона` — метод, которого в тексте нет ни у одного из двух
     * классов.
     *
     * Проверяется только НЕПОСРЕДСТВЕННАЯ база: каждый класс инициализирует
     * свою, а та — свою. Придумывать `InitПрародитель` руководство повода не
     * даёт.
     */
    private resolveBaseInitializer(
        uri: string,
        tree: RslSymbol,
        referenceName: string,
        classSymbol: IIndexedSymbol
    ): IIndexedSymbol | undefined {
        if (!referenceName.startsWith(BASE_INITIALIZER_PREFIX)) {
            return undefined;
        }

        const baseName = referenceName.slice(BASE_INITIALIZER_PREFIX.length);

        if (!baseName) {
            return undefined;
        }

        const base = this.parts.hierarchy.firstBaseClass(uri, tree, classSymbol);

        if (
            !base ||
            normalizeIdentifier(base.symbol.name) !== baseName
        ) {
            return undefined;
        }

        return {
            uri: RSL_BUILTIN_URI,
            symbolId: baseInitializerSymbol(base.symbol).id,
            symbol: baseInitializerSymbol(base.symbol)
        };
    }

    /**
     * Базовый класс, который инициализирует `Init<База>` в этой позиции.
     *
     * Нужно переходу к определению: у самого инициализатора объявления нет, а
     * осмысленная цель перехода есть — объявление базового класса. Возвращается
     * НАСТОЯЩИЙ символ класса, с его файлом и позицией, поэтому переход ведёт
     * туда же, куда переход по имени базы в заголовке `Class (База)`.
     *
     * Переименование этим методом не пользуется намеренно: оно работает через
     * resolveAt и получает синтетический символ, от которого отказывается.
     * Иначе новое имя для `InitПерсона` переписало бы класс `Персона`.
     */
    resolveBaseInitializerClass(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): IIndexedSymbol | undefined {
        const module = this.index.getModule(uri);

        if (!module) {
            return undefined;
        }

        const token = tokenAtOffset(this.parts.getTokens(module), offset, true);

        if (!token || token.kind !== "identifier") {
            return undefined;
        }

        const referenceName = normalizeReferenceIdentifier(token.value);

        if (!referenceName.startsWith(BASE_INITIALIZER_PREFIX)) {
            return undefined;
        }

        const currentClass = innermostClass(getScopeChain(tree, offset));

        if (!currentClass) {
            return undefined;
        }

        const base = this.parts.hierarchy.firstBaseClass(uri, tree, {
            uri,
            symbolId: currentClass.id,
            symbol: currentClass
        });

        return base &&
            `${BASE_INITIALIZER_PREFIX}${normalizeIdentifier(
                base.symbol.name
            )}` === referenceName
            ? base
            : undefined;
    }

    /**
     * Имя инициализатора базового класса для текущей позиции, если он есть.
     *
     * Нужно автодополнению: подсказать `InitПерсона` внутри `Class (Персона)`
     * иначе неоткуда — объявления с таким именем в проекте не существует.
     */
    baseInitializerCompletion(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): CompletionItem | undefined {
        const currentClass = innermostClass(getScopeChain(tree, offset));

        if (!currentClass) {
            return undefined;
        }

        const base = this.parts.hierarchy.firstBaseClass(uri, tree, {
            uri,
            symbolId: currentClass.id,
            symbol: currentClass
        });

        return base
            ? baseInitializerSymbol(base.symbol).completionItem
            : undefined;
    }

    resolveInScopeChain(
        tree: RslSymbol,
        name: string,
        offset: number
    ): RslSymbol | undefined {
        const normalized = normalizeIdentifier(name);
        const scopes = getScopeChain(tree, offset).reverse();

        for (let position = 0; position < scopes.length; position++) {
            const scope = scopes[position];
            const found = getChildrenByName(scope).get(normalized);
            const candidates = found && position > 0
                ? found.filter(candidate =>
                    !isHiddenFromNestedScope(scope, candidate)
                )
                : found;

            if (!candidates || candidates.length === 0) {
                continue;
            }

            const selected = selectBestVisibleCandidate(candidates, offset);

            if (selected) {
                return selected;
            }
        }

        return undefined;
    }
}

/** Приставка предопределённого инициализатора базового класса. */
const BASE_INITIALIZER_PREFIX = "init";

/*
 * Инициализаторы строятся один раз на базовый класс: имя разрешается на каждое
 * нажатие клавиши, а сам символ от позиции запроса не зависит.
 */
const baseInitializerCache = new WeakMap<RslSymbol, RslSymbol>();

/**
 * Символ `Init<База>`.
 *
 * Тип результата — variant: руководство о возвращаемом значении инициализатора
 * ничего не говорит, и придумывать его нельзя. Символ помечен встроенным, поэтому
 * переименование им отказывается заниматься: в тексте его объявления нет, и
 * переименовать его значило бы переименовать базовый класс, чего пользователь не
 * просил.
 */
function baseInitializerSymbol(base: RslSymbol): RslSymbol {
    const cached = baseInitializerCache.get(base);

    if (cached) {
        return cached;
    }

    const name = `Init${base.name}`;
    const parameterText = base.parameterText || "()";
    const symbol = new RslSymbol({
        id: createSymbolId(
            undefined,
            CompletionItemKind.Method,
            name
        ),
        name,
        kind: CompletionItemKind.Method,
        range: { start: 0, end: 0 },
        selectionRange: { start: 0, end: 0 },
        parameterText,
        builtin: true,
        documentation:
            `Предопределённый инициализатор базового класса ${base.name}. ` +
            "Вызывается один раз в определении дочернего класса; место вызова " +
            "значения не имеет."
    });
    baseInitializerCache.set(base, symbol);
    return symbol;
}
