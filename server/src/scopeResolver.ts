import {
    CompletionItem,
    CompletionItemKind
} from "vscode-languageserver";

import { createSymbolId, RslSymbol } from "./symbols/rslSymbol";
import {
    type IRslImportContextState
} from "./analysis/importContextState";
import {
    resolveRslImportContext,
    type IRslResolvedImportContext
} from "./analysis/resolvedImportContext";
import {
    displayTypeName,
    isRslType,
    PRIMITIVE_TYPES
} from "./language/rslLanguageReference";
import {
    IRslToken,
    tokenAtOffset,
    normalizeIdentifier,
    normalizeReferenceIdentifier,
    lowerBoundTokenIndex,
    matchingParenIndex
} from "./lexer";
import {
    IIndexedModule,
    IIndexedSymbol,
    WorkspaceIndex
} from "./workspaceIndex";
import {
    RslSemanticState,
    sameRslHotStamp,
    type IRslHotStamp,
    type IRslSemanticDependencies,
    type IRslSemanticStamp
} from "./analysis/semanticState";
import { getDefaults } from "./defaults";
import type { IRslSyntaxNode } from "./syntaxParser";
import type { BuiltinCatalog } from "./builtins/builtinSymbol";
import type {
    PlatformModuleCatalog
} from "./builtins/platformModuleCatalog";
import { rslReturnValueSpan } from "./analysis/declarationExtractor";

export const RSL_BUILTIN_URI = "rsl-builtin:/standard-library";

/**
 * Полнота Import-контекста зависит от окружения документа целиком.
 *
 * Обобщающего числа довольно: различать, ЧТО именно изменилось, здесь
 * незачем — ответ пересчитывается при любом изменении окружения.
 */
const IMPORT_CONTEXT_STATE_DEPENDS = {
    semantic: true,
    platform: true
} as const;

/**
 * Полные условия семантического расчёта документа.
 *
 * Свой текст плюс окружение: написанные Import, интерфейсы замыкания и
 * каталог платформы. Ключ один на всех потребителей — иначе один из них
 * признавал бы свой кэш устаревшим, а другой нет, и подсветка расходилась
 * бы с переходом.
 */
const FULL_CONTEXT_DEPENDS = {
    text: true,
    imports: true,
    closure: true,
    platform: true
} as const;

/**
 * То же, но без самого документа: «узнал ли сервер что-то о других файлах».
 *
 * Полный ключ содержит версию открытого документа и меняется от каждой
 * правки. Потребителям, которых волнует только окружение файла, это
 * обнуляет кэш на каждое нажатие клавиши — при том что об импортах ничего
 * не изменилось. Собственное содержимое документа такие потребители обязаны
 * учитывать сами: см. moduleWideNamesFingerprint в diagnostics.
 */
const IMPORTED_CONTEXT_DEPENDS = {
    imports: true,
    closure: true,
    platform: true
} as const;

export interface IResolvedSymbol {
    uri: string;
    symbol: RslSymbol;
    token: IRslToken;
    /**
     * Имя прикладного модуля-владельца, если символ оттуда.
     *
     * У символа платформы файла нет вовсе: его uri — общий
     * `rsl-builtin:`, и по нему модуль не назвать. А назвать надо:
     * подключается такой символ по имени модуля.
     */
    platformModuleName?: string;
}

interface IResolutionCache {
    /* Горячий набор состояний вместо строкового ключа: см. resolveAt. */
    stamp: IRslHotStamp;
    byTokenStart: Map<number, IResolvedSymbol | null>;
}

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

/**
 * Класс для быстрого пути вместе с источником.
 *
 * moduleUri — класс файла workspace, owner — встроенный или прикладной.
 * Источник нужен, чтобы разрешить базу в его собственном контексте.
 */
export interface IRslFastClass {
    symbol: RslSymbol;
    moduleUri?: string;
    owner?: IRslExternalClass;
}

/** Внешний класс вместе с модулем-владельцем; пустой ключ — библиотека. */
export interface IRslExternalClass {
    symbol: RslSymbol;
    moduleKey: string;
}

/** Фильтр «годится любой символ»: узнаётся по ссылке, поэтому он один. */
const ACCEPT_ANY = (): boolean => true;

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

/**
 * Фильтр «только класс»: тоже один на весь модуль.
 *
 * Именно ссылка на функцию служит ключом кэша разрешения имён. Пока такой
 * фильтр создавался литералом внутри метода, каждый вызов давал новую ссылку,
 * новый ключ и новую запись: кэш только рос и не попадал ни разу.
 */
const ACCEPT_CLASS = (symbol: RslSymbol): boolean =>
    symbol.kind === CompletionItemKind.Class;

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
 * Присваивание, из которого можно вывести тип переменной.
 *
 * Ни тип, ни класс получателя здесь не вычисляются: и то и другое требует
 * разрешения имён В ПОЗИЦИИ ВЫЗОВА, а индекс строится один раз на модуль.
 * Раньше тип прямого вызова считался при построении индекса — глобальным
 * поиском по всему workspace, без области видимости и без позиции, — и
 * `x = Get()` получал тип чужого класса Get из произвольного файла проекта.
 */
interface IConstructorAssignment {
    /** Позиция имени цели присваивания. */
    offset: number;
    /**
     * Условный блок, внутри которого стоит присваивание.
     *
     * Пусто — присваивание выполняется всегда. Иначе оно могло не выполниться, и
     * за пределами этого блока считать его тип действующим нельзя: у кода
     *
     *     If (c) x = A(); Else x = B(); End;
     *
     * последнее по тексту присваивание — B, но тип на выходе из IF зависит от
     * ветки. Ранее выбиралось просто последнее, и подсказка уверенно предлагала
     * члены B.
     */
    guard?: { start: number; end: number };
    /** Имя в правой части: конструктор класса или процедура. */
    callee?: string;
    /**
     * Голое имя в правой части: `MessageText = TStringList;`.
     *
     * Отличается от callee тем, что типом считается только класс. Пропустить
     * такое имя через getCallableResultType нельзя: у `callback = SomeMacro`
     * переменная получила бы тип результата процедуры, хотя присвоена сама
     * процедура, а не то, что она возвращает.
     */
    bareClass?: string;
    /**
     * Вызов метода получателя: `rs = cmd.Execute()`.
     *
     * Тип здесь нельзя посчитать на этапе разбора токенов: сначала нужно
     * выяснить класс получателя, а это уже разрешение имён. Поэтому имена
     * запоминаются, а тип берётся при выводе (см. inferAssignedType).
     */
    member?: {
        receiver: string;
        method: string;
        /**
         * Остальные звенья цепочки по порядку.
         *
         * `env = This.Connection().Environment()` — это два звена, и
         * тип у переменной от второго. Раньше запоминалось только
         * первое, остаток строки отбрасывался, и env получала тип
         * Connection: обращения к членам окружения оказывались
         * несуществующими.
         */
        rest?: readonly string[];
    };
}

/**
 * Ключ присваивания.
 *
 * Объявленная переменная адресуется своим symbolId — то есть областью, в
 * которой объявлена. Переменная без объявления symbolId не имеет, и ключом
 * становится область самого присваивания плюс имя.
 *
 * Раньше ключом было одно имя на весь модуль, и тип «протекал» между
 * одноимёнными переменными разных Macro, методов и классов: `doc = TBFile(...)`
 * в одной процедуре задавал тип `doc` во всех остальных. Именно поэтому ключ
 * теперь всегда содержит область.
 */
function declaredAssignmentKey(symbol: RslSymbol): string {
    return `sym:${symbol.id}`;
}

function implicitAssignmentKey(scope: RslSymbol, name: string): string {
    return `scope:${scope.id}/${normalizeIdentifier(name)}`;
}

/*
 * RslSymbol после построения syntax tree фактически неизменяем. Кэши WeakMap
 * не удерживают старые деревья после обновления документа.
 */
const objectChildrenCache = new WeakMap<RslSymbol, RslSymbol[]>();
const childrenByNameCache = new WeakMap<RslSymbol, Map<string, RslSymbol[]>>();

/**
 * Разрешает имена с учётом областей видимости RSL.
 *
 * Горячий путь используется semantic tokens для каждого идентификатора,
 * поэтому здесь нельзя заново фильтровать весь token stream или линейно
 * перебирать все объявления scope при каждом вызове.
 */
export class RslScopeResolver {
    private readonly importRanges = new WeakMap<
        object, readonly { start: number; end: number }[]
    >();
    private tokensByModule = new WeakMap<IIndexedModule, IRslToken[]>();
    private resolutionByModule = new WeakMap<IIndexedModule, IResolutionCache>();
    private constructorAssignmentsByModule = new WeakMap<
        IIndexedModule,
        Map<string, IConstructorAssignment[]>
    >();
    private resolutionCacheHits = 0;
    private resolutionCacheMisses = 0;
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
    /**
     * Предки класса: ключи всех его баз по цепочке.
     *
     * Считаются один раз на символ класса. Спрашивает их проверка
     * доступа к приватному члену, а её зовут на каждый член каждого
     * уровня иерархии — вести цепочку заново каждый раз значит
     * пройти её столько раз, сколько в классе членов.
     */
    private ancestorsByClass = new WeakMap<RslSymbol, ReadonlySet<string>>();
    /**
     * Тип присваивания: его спрашивает каждое обращение к переменной ниже.
     *
     * Запоминается, только если расчёт не упёрся в защиту от цикла: такой
     * ответ верен лишь для того, кто этот расчёт начал.
     */
    private assignedTypes = new WeakMap<IConstructorAssignment, {
        stamp: IRslHotStamp;
        returnInference: boolean;
        typeName: string;
    }>();
    /** Сколько раз расчёт типа оборвала защита от цикла. */
    private guardHits = 0;
    /** Присваивания, тип которых сейчас вычисляется: защита от цикла. */
    private memberTypeGuard = new Set<IConstructorAssignment>();
    /**
     * Тип результата процедуры, выведенный по её return.
     *
     * Запоминается на символ и действует, пока не сменился горячий набор
     * модуля процедуры: он учитывает и правки в её Import, от которых
     * вывод тоже зависит.
     */
    private returnTypeBySymbol = new WeakMap<RslSymbol, {
        stamp: IRslHotStamp;
        typeName: string;
    }>();
    /** Процедуры, тип результата которых выводится сейчас: защита от цикла. */
    private returnTypeGuard = new Set<RslSymbol>();
    /** Вывод по return выключен: см. withoutReturnInference. */
    private returnInferenceOff = 0;
    /** Модули, индекс присваиваний которых строится сейчас. */
    private assignmentIndexInProgress = new WeakSet<IIndexedModule>();

    /**
     * Общая модель актуальности семантических ответов.
     *
     * Живёт здесь, потому что resolver и есть общий семантический узел:
     * у него на руках и индекс проекта, и каталог платформы, и его
     * держат все прочие потребители. Заводить её отдельным объектом и
     * протаскивать через десяток конструкторов — то же самое, только
     * длиннее.
     */
    private readonly state: RslSemanticState;

    constructor(
        private index: WorkspaceIndex,
        private builtins: BuiltinCatalog = getDefaults(),
        private platformModules?: PlatformModuleCatalog
    ) {
        this.state = new RslSemanticState({
            textVersion: uri => this.index.getModule(uri)?.version ?? -1,
            importsKey: uri => this.index.getDeclaredImportsKey(uri),
            closureKey: uri => this.index.getImportedClosureKey(uri),
            catalogRevision: () => this.index.catalog?.revision ?? 0,
            importersKey: uri => this.index.getImportersKey(uri),
            workspaceRevision: () =>
                this.index.workspaceFilesRevision,
            platformRevision: () => this.platformModules?.revision ?? 0,
            semanticRevision: uri => this.index.getSemanticRevision(uri)
        });
    }

    /**
     * Индекс проекта, на котором работает резолвер.
     *
     * Нужен слою типов: он обязан смотреть на тот же индекс, иначе ответы
     * разойдутся. Отдаётся только для чтения — менять его снаружи нельзя.
     */
    get workspaceIndex(): WorkspaceIndex {
        return this.index;
    }

    /**
     * Каталог прикладных модулей, если он есть.
     *
     * Нужен проверке «модуль не подключён»: обратный указатель имён лежит в
     * каталоге, а второй его копии заводить незачем.
     */
    get platformModuleCatalog(): PlatformModuleCatalog | undefined {
        return this.platformModules;
    }

    /**
     * Модель актуализации для прочих семантических потребителей.
     *
     * Одна на всех намеренно. Пока каждый складывал свой ключ, они
     * расходились: один признавал свой кэш устаревшим, другой нет, и
     * подсветка расходилась с переходом.
     */
    get semanticState(): RslSemanticState {
        return this.state;
    }

    /** Слепок условий: см. RslSemanticState.capture. */
    captureSemanticStamp(
        uri: string,
        depends: IRslSemanticDependencies,
        settings?: string
    ): IRslSemanticStamp {
        return this.state.capture(uri, depends, { settings });
    }

    /** Устарели ли условия, при которых считался ответ. */
    isSemanticStampStale(
        stamp: IRslSemanticStamp,
        settings?: string
    ): boolean {
        return this.state.isStale(stamp, { settings });
    }

    /**
     * Слово внутри Import — имя модуля, а не символ.
     *
     * Имена областей разные: `Import late;` не вызывает макрос late, а
     * переименование макроса не должно менять имя подключаемого файла.
     */
    private isImportName(module: IIndexedModule, offset: number): boolean {
        let ranges = this.importRanges.get(module.syntax);

        if (!ranges) {
            ranges = module.syntax.root.children
                .filter(node => node.kind === "ImportDeclaration");
            this.importRanges.set(module.syntax, ranges);
        }

        return ranges.length > 0 && offset < ranges[ranges.length - 1].end &&
            ranges.some(item => item.start <= offset && offset < item.end);
    }

    resolveAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): IResolvedSymbol | undefined {
        const module = this.index.getModule(uri);

        if (!module) {
            return undefined;
        }

        const tokens = this.getTokens(module);
        let token = tokenAtOffset(tokens, offset, true);

        /*
         * По грамматике @ — отдельный унарный оператор, а не часть NAME.
         * При переходе с самого символа @ всё равно разрешаем следующий
         * идентификатор, чтобы навигация по ссылочному аргументу не ухудшилась.
         */
        if (token?.kind === "symbol" && token.raw === "@") {
            const operatorIndex = findTokenIndex(tokens, token);
            const operand = tokens[operatorIndex + 1];

            if (operand?.kind === "identifier") {
                token = operand;
            }
        }

        if (
            !token || token.kind !== "identifier" ||
            this.isImportName(module, token.start)
        ) {
            return undefined;
        }

        /*
         * Актуальность — по ревизиям, а не по ключу Import-контекста: ключ
         * собирает Import-замыкание в строку, а вызывался он здесь на каждый
         * идентификатор файла. На файле 379 КБ это 37 627 сборок ключа.
         *
         * Ревизия берётся документа, а не всего индекса. Общая росла от любого
         * модуля проекта, и фоновая индексация постороннего файла обнуляла этот
         * кэш — тысячи раз подряд в режимах workspaceIdle и full.
         */
        const stamp = this.state.hotStamp(module.uri);
        let cache = this.resolutionByModule.get(module);

        if (!cache || !sameRslHotStamp(cache.stamp, stamp)) {
            cache = {
                stamp,
                byTokenStart: new Map<number, IResolvedSymbol | null>()
            };
            this.resolutionByModule.set(module, cache);
        }

        if (cache.byTokenStart.has(token.start)) {
            this.resolutionCacheHits++;
            return cache.byTokenStart.get(token.start) || undefined;
        }

        this.resolutionCacheMisses++;
        const resolved = this.resolveTokenAt(
            uri,
            tree,
            offset,
            token,
            tokens
        );
        cache.byTokenStart.set(token.start, resolved || null);
        return resolved;
    }

    /**
     * Ключ, по которому кэшируется всё, что зависит от Import-контекста.
     *
     * Кроме Import-замыкания в него входит ревизия каталога прикладных модулей:
     * имя, не разрешившееся до чтения состава модуля, обязано разрешиться после.
     * Ключ один на всех потребителей — иначе один из них признавал бы свой кэш
     * устаревшим, а другой нет, и подсветка расходилась бы с переходом.
     */
    getImportContextKey(uri: string): string {
        return this.state.capture(uri, FULL_CONTEXT_DEPENDS).key;
    }

    /**
     * То же, но без самого документа: «узнал ли сервер что-то о других файлах».
     *
     * Полный ключ содержит версию открытого документа, и от каждой правки
     * меняется. Потребителям, которых волнует только окружение файла, это
     * обнуляет кэш на каждое нажатие клавиши — при том что об импортах ничего
     * не изменилось. Собственное содержимое документа такие потребители обязаны
     * учитывать сами: см. moduleWideNamesFingerprint в diagnostics.
     */
    getImportedContextKey(uri: string): string {
        return this.state.capture(uri, IMPORTED_CONTEXT_DEPENDS).key;
    }

    /**
     * Разобранный Import-контекст документа — один на всех потребителей.
     *
     * Считается один раз на окружение и кэшируется тем же ключом, что и
     * остальные семантические ответы. Спрашивать его отдельно каждому
     * потребителю нельзя: расчёт не дорогой, но ответы обязаны быть
     * одним и тем же ответом, а не двумя похожими.
     */
    getResolvedImportContext(uri: string): IRslResolvedImportContext {
        return this.state.remember(
            uri,
            "resolvedImportContext",
            IMPORT_CONTEXT_STATE_DEPENDS,
            () => resolveRslImportContext(this.index, uri, {
                platformModules: this.platformModules
            })
        );
    }

    /**
     * Полнота Import-контекста документа.
     *
     * Нужна проверкам, которые делают вывод из отсутствия символа: пока
     * контекст не complete, «не нашли» и «нет» — разные утверждения.
     */
    getImportContextState(uri: string): IRslImportContextState {
        return this.getResolvedImportContext(uri).state;
    }

    getCacheStats(): { hits: number; misses: number } {
        return {
            hits: this.resolutionCacheHits,
            misses: this.resolutionCacheMisses
        };
    }

    /**
     * Имена, допустимые в позиции типа.
     *
     * Примитивы, встроенные классы, классы текущего файла, классы полного
     * Import-замыкания и классы импортированных прикладных модулей. Классы
     * неимпортированных файлов сюда НЕ попадают: подставленное имя не
     * скомпилировалось бы, а Auto Import для позиции типа не предусмотрен.
     */
    getTypeCompletions(uri: string, tree: RslSymbol): CompletionItem[] {
        const result: CompletionItem[] = PRIMITIVE_TYPES.map(name => ({
            label: displayTypeName(name),
            kind: CompletionItemKind.TypeParameter,
            detail: "Тип RSL",
            insertText: displayTypeName(name)
        }));

        for (const item of this.builtins.completionItems) {
            if (item.kind === CompletionItemKind.Class) {
                result.push(asTypeItem(item));
            }
        }

        for (const child of tree.children) {
            if (child.kind === CompletionItemKind.Class) {
                result.push(asTypeItem(child.completionItem));
            }
        }

        for (const module of this.index.getImportedModules(uri)) {
            for (const child of module.symbolTree.children) {
                if (
                    child.kind === CompletionItemKind.Class &&
                    !child.isPrivate
                ) {
                    result.push(asTypeItem(child.completionItem));
                }
            }
        }

        if (this.platformModules) {
            for (const item of this.platformModules.classCompletionItems(
                this.visiblePlatformModules(uri)
            )) {
                result.push(asTypeItem(item));
            }
        }

        return deduplicateCompletionItems(result);
    }

    /** Разрешает имя в позиции типа, не позволяя переменной затенить CLASS. */
    resolveTypeName(
        uri: string,
        tree: RslSymbol,
        name: string
    ): IIndexedSymbol | undefined {
        return this.findClassSymbol(uri, tree, name);
    }

    /**
     * Разрешает имя метода, переданное строкой в R2M(object, "Method").
     * Обычный resolveAt здесь неприменим: строковый token не является NAME,
     * но тип receiver определяется тем же способом, что для object.Method().
     */
    resolveMemberReference(
        uri: string,
        tree: RslSymbol,
        receiverOffset: number,
        memberName: string
    ): IIndexedSymbol | undefined {
        const module = this.index.getModule(uri);
        if (!module) {
            return undefined;
        }

        const receiver = tokenAtOffset(
            this.getTokens(module),
            receiverOffset,
            true
        );
        if (!receiver || receiver.kind !== "identifier") {
            return undefined;
        }

        return this.resolveMember(
            uri,
            tree,
            receiverOffset,
            receiver,
            memberName
        );
    }

    private resolveTokenAt(
        uri: string,
        tree: RslSymbol,
        offset: number,
        token: IRslToken,
        tokens: IRslToken[]
    ): IResolvedSymbol | undefined {
        const tokenIndex = findTokenIndex(tokens, token);
        const receiver = this.getReceiverToken(tokens, tokenIndex);
        const referenceName = normalizeReferenceIdentifier(token.value);

        if (receiver) {
            const member = this.resolveMember(
                uri,
                tree,
                offset,
                receiver,
                token.value
            );

            return member
                ? {
                    uri: member.uri,
                    symbol: member.symbol,
                    token
                }
                : undefined;
        }

        const resolved = this.resolveName(uri, tree, referenceName, offset);

        if (!resolved) {
            return undefined;
        }

        return {
            uri: resolved.uri,
            symbol: resolved.symbol,
            token,
            platformModuleName: resolved.platformModule
                ? this.platformModules?.moduleDisplayName(
                    resolved.platformModule
                ) || resolved.platformModule
                : undefined
        };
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
     * features/autoImportProvider.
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
            const inherited = this.resolveInheritedMember(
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
            this.visiblePlatformModules(uri),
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

        const base = this.firstBaseClass(uri, tree, classSymbol);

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

        const token = tokenAtOffset(this.getTokens(module), offset, true);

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

        const base = this.firstBaseClass(uri, tree, {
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
    private baseInitializerCompletion(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): CompletionItem | undefined {
        const currentClass = innermostClass(getScopeChain(tree, offset));

        if (!currentClass) {
            return undefined;
        }

        const base = this.firstBaseClass(uri, tree, {
            uri,
            symbolId: currentClass.id,
            symbol: currentClass
        });

        return base
            ? baseInitializerSymbol(base.symbol).completionItem
            : undefined;
    }

    /**
     * Член, унаследованный текущим классом.
     *
     * Собственные члены сюда не попадают: их уже нашла область видимости. Здесь
     * обходятся только базовые классы, поэтому обращение `Amount = 1` внутри
     * метода производного класса разрешается в свойство базового.
     */
    private resolveInheritedMember(
        uri: string,
        tree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol,
        memberName: string
    ): IIndexedSymbol | undefined {
        const visited = new Set<string>([
            `${classSymbol.uri}#${classSymbol.symbol.id}`
        ]);

        for (const base of this.resolveBaseClasses(
            uri,
            tree,
            classSymbol
        )) {
            const found = this.resolveMemberInHierarchy(
                uri,
                tree,
                offset,
                base,
                memberName,
                visited
            );

            if (found) {
                return found;
            }
        }

        return undefined;
    }

    getCompletions(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): CompletionItem[] {
        const module = this.index.getModule(uri);

        if (!module) {
            return [];
        }

        const tokens = this.getTokens(module);
        const dotIndex = this.getDotIndexBeforeOffset(tokens, offset);

        if (dotIndex >= 0) {
            const receiver = this.getPreviousIdentifier(tokens, dotIndex);

            if (receiver) {
                const classObject = this.resolveReceiverClass(
                    uri,
                    tree,
                    offset,
                    receiver
                );

                if (classObject) {
                    return deduplicateCompletionItems(
                        this.collectMembersInHierarchy(
                            uri,
                            tree,
                            offset,
                            classObject
                        ).map(child => withCompletionPriority(
                            child.completionItem,
                            "0"
                        ))
                    );
                }

                /*
                 * После точки предлагаются только члены — и ничего, если класс
                 * получателя неизвестен.
                 *
                 * Раньше здесь начинался общий список области видимости, и на
                 * `doc.rec.` подсказка показывала локальные переменные и
                 * процедуры файла. Членами они не являются: тип Record
                 * описывается словарём базы данных, состав его полей
                 * расширению неизвестен, и честный ответ — пустой список, а не
                 * посторонние имена.
                 */
                return [];
            }

            /*
             * Точка есть, а простого получателя перед ней нет: значит слева
             * цепочка вроде `GetRecordset().` или `cmd.Execute().`. Разобрать
             * её здесь нечем — тип результата вызова знает слой типов, а он
             * стоит выше резолвера, — но провалиться в общий список нельзя:
             * после точки общих имён не бывает. Пустой ответ отдаст
             * вызывающему право спросить состав по цепочке.
             */
            return [];
        }

        const result: CompletionItem[] = [];
        const scopes = getScopeChain(tree, offset).reverse();

        for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex++) {
            const scope = scopes[scopeIndex];
            const priority = scopeIndex === 0
                ? "0"
                : scope === tree
                    ? "2"
                    : "1";
            for (const child of scope.children) {
                if (
                    !isVisibleAt(child, offset) ||
                    (scopeIndex > 0 && isHiddenFromNestedScope(scope, child))
                ) {
                    continue;
                }

                result.push(withCompletionPriority(
                    this.completionItemWithInferredType(
                        uri,
                        tree,
                        child,
                        offset
                    ),
                    priority
                ));
            }
        }

        /*
         * Инициализатор базового класса — рядом с локальными именами: внутри
         * `Class (Персона)` он нужен так же часто, как собственные свойства, а
         * подсказать его больше некому — объявления с таким именем нет.
         */
        const initializer = this.baseInitializerCompletion(uri, tree, offset);

        if (initializer) {
            result.push(withCompletionPriority(initializer, "0"));
        }

        result.push(...this.index.getImportedCompletionItems(uri));

        /*
         * Классы прикладных модулей — только тех, что импортированы. Данные к
         * этому моменту уже прочитаны (ensureLoaded вызывается по готовности
         * списка Import), поэтому здесь остаётся чтение готовых map.
         */
        if (this.platformModules) {
            result.push(...this.platformModules.completionItems(
                this.visiblePlatformModules(uri)
            ));
        }

        return deduplicateCompletionItems(result);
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

    private getTokens(module: IIndexedModule): IRslToken[] {
        let result = this.tokensByModule.get(module);

        if (!result) {
            /* syntax.tokens уже не содержит trivia/comments. */
            result = module.syntax.tokens.filter(token =>
                token.kind !== "square"
            );
            this.tokensByModule.set(module, result);
        }

        return result;
    }

    /**
     * Прикладные модули, чьи классы видны в этом документе.
     *
     * Только по Import — как прямым, так и через уже разобранные
     * импортированные файлы: модуль, импортированный внутри импортированного
     * файла, тоже доступен. Транзитивный обход идёт ИСКЛЮЧИТЕЛЬНО по модулям,
     * которые уже лежат в индексе: ни чтения файла, ни постановки в очередь
     * загрузки здесь не происходит. Иначе Ctrl+Space в файле с десятком Import
     * запускал бы обход проекта — ровно в тот момент, когда пользователь ждёт
     * ответа. Ещё не разобранный Import просто не даёт своих модулей, а
     * появятся они при следующем запросе, когда индекс их уже построит.
     */
    visiblePlatformModules(
        uri: string,
        /*
         * Import текущего текста, если он свежее разобранной модели.
         *
         * Нужен быстрому пути Completion: там модель отстаёт на одну правку, а
         * только что набранный Import должен действовать сразу. Кэш в этом
         * случае не используется — его ключ состав Import не описывает.
         */
        seedImports?: readonly string[]
    ): readonly string[] {
        const catalog = this.platformModules;

        if (!catalog?.ready) {
            return [];
        }

        /*
         * Свежий текст: контекст собирается на месте, кэш не годится —
         * его ключ только что набранный Import ещё не описывает.
         */
        if (seedImports) {
            return resolveRslImportContext(this.index, uri, {
                platformModules: catalog,
                seedImports
            }).visiblePlatformModules;
        }

        return this.getResolvedImportContext(uri).visiblePlatformModules;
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
                item.kind === CompletionItemKind.Class &&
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
            this.visiblePlatformModules(uri, seedImports),
            className
        );

        return platform
            ? { symbol: platform.symbol, moduleKey: platform.moduleKey }
            : undefined;
    }

    /**
     * Первая объявленная база.
     *
     * Нужна там, где речь об одном классе: инициализатор `InitBase`
     * называет именно его.
     */
    private firstBaseClass(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol
    ): IIndexedSymbol | undefined {
        return this.resolveBaseClasses(
            requestUri,
            requestTree,
            classSymbol
        )[0];
    }

    private resolveBaseClasses(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol
    ): IIndexedSymbol[] {
        /*
         * Баз бывает несколько: описания поставки объявляют класс
         * наследником двух сразу — TRsbActiveVisualComponent наследует
         * TRsbVisualComponent и TRsbEventSource.
         */
        return classSymbol.symbol.baseClassNames
            .map(name => this.resolveOneBaseClass(
                requestUri,
                requestTree,
                classSymbol,
                name
            ))
            .filter((item): item is IIndexedSymbol => item !== undefined);
    }

    /**
     * Базовый класс, разрешённый относительно модуля объявления.
     *
     * Имя базового класса ищется в том модуле, где объявлен текущий класс, а
     * не обязательно в исходном документе: Import у них разные. Для класса
     * стандартной библиотеки модуля нет, и имя разрешается от документа
     * запроса — оттуда поиск всё равно доходит до каталога встроенных классов.
     *
     * У класса прикладного модуля владелец известен, и база ищется ТОЛЬКО в нём
     * и в объявленных зависимостях этого модуля. Раньше здесь начинался общий
     * поиск от документа запроса, а он доходил до workspace: база `RsbPayment`
     * класса `RsbBBPayment` могла разрешиться в произвольный одноимённый класс
     * проекта — и подставить его состав членов.
     */
    private resolveOneBaseClass(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol,
        baseClassName: string
    ): IIndexedSymbol | undefined {
        if (!baseClassName) {
            return undefined;
        }

        if (classSymbol.platformModule) {
            const base = this.platformModules?.findBaseClass(
                classSymbol.platformModule,
                baseClassName
            );

            if (base) {
                return {
                    uri: RSL_BUILTIN_URI,
                    symbolId: base.symbol.id,
                    symbol: base.symbol,
                    platformModule: base.moduleKey
                };
            }

            /*
             * Стандартная библиотека — единственный допустимый выход за пределы
             * модуля и его зависимостей: она видна без Import. Так цепочка
             * TAcqDocument -> TPersistVarRecord -> TVarRecord доходит до
             * стандартного TVarRecord, описанного полностью.
             */
            const standard = this.builtins.findClass(baseClassName);

            return standard
                ? {
                    uri: RSL_BUILTIN_URI,
                    symbolId: standard.id,
                    symbol: standard
                }
                : undefined;
        }

        const classModule = classSymbol.uri === RSL_BUILTIN_URI
            ? undefined
            : this.index.getModule(classSymbol.uri);

        return classModule
            ? this.findClassSymbol(
                classSymbol.uri,
                classModule.symbolTree,
                baseClassName
            )
            : this.findClassSymbol(requestUri, requestTree, baseClassName);
    }

    /**
     * Члены класса вместе с унаследованными — для Ctrl+Space после точки.
     *
     * Разрешение одного члена цепочку наследования обходит (см.
     * resolveMemberInHierarchy), а список для автодополнения раньше брал
     * только собственных детей класса. Из-за этого переход по унаследованному
     * свойству работал, но в подсказке его не было — то есть найти его можно
     * было только зная, что оно существует.
     */
    private collectMembersInHierarchy(
        requestUri: string,
        requestTree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol
    ): RslSymbol[] {
        const result: RslSymbol[] = [];
        const taken = new Set<string>();
        const visited = new Set<string>();
        /* Очередь, а не цепочка: у класса бывает несколько баз. */
        const queue: IIndexedSymbol[] = [classSymbol];

        for (let at = 0; at < queue.length; at++) {
            const current = queue[at];
            const classKey = `${current.uri}#${current.symbol.id}`;

            /* Та же защита от циклической цепочки, что и в разрешении члена. */
            if (visited.has(classKey)) {
                continue;
            }
            visited.add(classKey);

            const allowPrivate = this.canAccessPrivateMembers(
                requestUri,
                requestTree,
                offset,
                current
            );

            for (const child of current.symbol.children) {
                if (!allowPrivate && child.isPrivate) {
                    continue;
                }

                const key = normalizeIdentifier(child.name);

                /* Член производного класса перекрывает член базового. */
                if (taken.has(key)) {
                    continue;
                }
                taken.add(key);
                result.push(child);
            }

            queue.push(...this.resolveBaseClasses(
                requestUri,
                requestTree,
                current
            ));
        }

        return result;
    }

    private resolveMemberInHierarchy(
        requestUri: string,
        requestTree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol,
        memberName: string,
        visited: Set<string>
    ): IIndexedSymbol | undefined {
        const classKey = `${classSymbol.uri}#${classSymbol.symbol.id}`;

        /*
        * Защита от ошибочной циклической цепочки наследования:
        *
        *     Class A(B)
        *     Class B(A)
        */
        if (visited.has(classKey)) {
            return undefined;
        }

        visited.add(classKey);

        const normalizedName = normalizeIdentifier(memberName);
        const allowPrivate = this.canAccessPrivateMembers(
            requestUri,
            requestTree,
            offset,
            classSymbol
        );

        const directCandidates = getChildrenByName(classSymbol.symbol).get(
            normalizedName
        );

        const directMember = directCandidates?.find(
            child => allowPrivate || !child.isPrivate
        );

        /*
        * Член производного класса перекрывает одноимённый член базового.
        */
        if (directMember) {
            return {
                uri: classSymbol.uri,
                symbolId: directMember.id,
                symbol: directMember,
                /*
                 * Владелец наследуется от класса: без этого база класса, до
                 * которого дошли по цепочке, снова искалась бы вне модуля.
                 */
                platformModule: classSymbol.platformModule
            };
        }

        /*
         * Базы перебираются по порядку: первая объявленная ближе, и её
         * член перекрывает одноимённый из второй — как перекрывает
         * собственный член класса.
         */
        for (const baseClass of this.resolveBaseClasses(
            requestUri,
            requestTree,
            classSymbol
        )) {
            const found = this.resolveMemberInHierarchy(
                requestUri,
                requestTree,
                offset,
                baseClass,
                memberName,
                visited
            );

            if (found) {
                return found;
            }
        }

        return undefined;
    }

    private resolveMember(
        uri: string,
        tree: RslSymbol,
        offset: number,
        receiver: IRslToken,
        memberName: string
    ): IIndexedSymbol | undefined {
        const receiverClass = this.resolveReceiverClass(
            uri,
            tree,
            offset,
            receiver
        );

        if (!receiverClass) {
            return undefined;
        }

        return this.resolveMemberInHierarchy(
            uri,
            tree,
            offset,
            receiverClass,
            memberName,
            new Set<string>()
        );
    }

    private resolveReceiverClass(
        uri: string,
        tree: RslSymbol,
        offset: number,
        receiver: IRslToken
    ): IIndexedSymbol | undefined {
        const receiverName = normalizeIdentifier(receiver.value);

        if (receiverName === "this") {
            const currentClass = innermostClass(
                getScopeChain(tree, offset)
            );

            return currentClass
                ? { uri, symbolId: currentClass.id, symbol: currentClass }
                : undefined;
        }

        /*
         * Получатель разрешается обычными правилами видимости, включая
         * унаследованные члены класса: `Payment.Sum` внутри метода производного
         * класса — это свойство базового, а не неизвестное имя.
         *
         * Сначала — только то, чему присваивают значение. Слева от точки стоит
         * объект, а RSL не различает регистр: без этого фильтра `ledger.Balance`
         * при наличии класса Ledger разрешался бы в сам класс, и тип получателя
         * терялся.
         */
        const receiverSymbol = this.resolveName(
            uri,
            tree,
            receiver.value,
            offset,
            isAssignableObject
        );
        const receiverObject = receiverSymbol?.uri === uri
            ? receiverSymbol.symbol
            : undefined;
        const module = this.index.getModule(uri);

        /*
         * Отсутствие объявления не повод сдаваться: в RSL переменная возникает
         * и просто от присваивания. Код вида
         *
         *     rs = ExecSQLselect (sql, ..., true);
         *     while (rs.movenext ())
         *
         * не содержит Var, поэтому rs нет в дереве символов — а тип у него
         * тем не менее известен из присваивания.
         */
        if (!receiverSymbol && !module) {
            return undefined;
        }

        /*
         * Кандидаты в порядке убывания доверия.
         *
         * Явно объявленный тип идёт ПЕРВЫМ: по руководству декларация типа —
         * это приведение, и присваивание её не меняет. `Var sql: String` держит
         * строку, чем бы её потом ни присваивали.
         *
         * Присваивание задаёт тип только там, где декларации нет. Руководство:
         * «Любая переменная без декларации типа эквивалентна декларации с
         * использованием ключевого слова Variant. В этом случае переменная может
         * содержать значение любого типа». Поэтому variant — что явный, что
         * подразумеваемый — уступает присваиванию, а всё остальное нет.
         *
         * Вывод из текста работает только по объявлениям ЭТОГО документа:
         * позиции символа чужого модуля к нашему token stream отношения не
         * имеют. Символ из Import или каталога уже несёт готовый тип.
         */
        let typeName = this.declaredTypeOf(
            module,
            receiverSymbol?.symbol,
            receiverObject
        );

        /*
         * Декларации нет — значит Variant, и тип задаёт присваивание.
         *
         * Перебора вариантов здесь быть не должно: если переменная объявлена как
         * String, членов у неё нет, и «не нашли класс String — посмотрим
         * присваивание» вернуло бы состав типа, к которому приведения не было.
         */
        if (!typeName && module && (!receiverSymbol || receiverObject)) {
            typeName = this.inferAssignedType(
                module,
                tree,
                receiver.value,
                offset,
                receiverObject
            );
        }

        /*
         * Получатель мог оказаться не переменной, а вызовом или членом чужого
         * модуля с объявленным типом: `Config().Value`, свойство импортированного
         * класса. Тогда годится обычное разрешение без фильтра.
         */
        if (!typeName && !receiverSymbol) {
            const anySymbol = this.resolveName(
                uri,
                tree,
                receiver.value,
                offset
            );

            typeName = anySymbol
                ? normalizeIdentifier(this.resultTypeOf(anySymbol))
                : "";

            /*
             * Тип результата назван в файле процедуры, и класс бывает виден
             * только там: синглтон отдаёт объект Private-класса своего
             * модуля. Из вызывающего файла такое имя не находится, а сам
             * объект и его члены доступны.
             */
            const home = anySymbol && anySymbol.uri !== uri &&
                typeName && normalizeIdentifier(typeName) !== "variant" &&
                !this.findClassSymbol(uri, tree, typeName)
                ? this.index.getModule(anySymbol.uri)
                : undefined;

            if (home && anySymbol) {
                const returned = anySymbol.symbol.returnClass;

                return this.findClassSymbol(
                    home.uri,
                    home.symbolTree,
                    typeName
                ) || (
                    returned && normalizeIdentifier(returned.name) ===
                        normalizeIdentifier(typeName)
                        ? {
                            uri: home.uri,
                            symbolId: returned.id,
                            symbol: returned
                        }
                        : undefined
                );
            }
        }

        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return undefined;
        }

        return this.findClassSymbol(uri, tree, typeName);
    }

    /**
     * Явно объявленный тип символа, если он есть.
     *
     * Пусто означает «декларации нет», то есть Variant: руководство приравнивает
     * переменную без декларации к Variant, и такая переменная может содержать
     * значение любого типа. Всё остальное — приведение, которое присваиванием не
     * отменяется.
     *
     * Второй источник, разбор `: Тип` из текста, нужен там, где symbolTree
     * пришёл из компактной модели и тип в нём не сохранился.
     */
    private declaredTypeOf(
        module: IIndexedModule | undefined,
        symbol: RslSymbol | undefined,
        localSymbol: RslSymbol | undefined
    ): string {
        const declared = normalizeIdentifier(symbol?.typeName || "");

        /*
         * Именно ОБЪЯВЛЕННЫЙ тип. Тип, выведенный из инициализатора
         * (`Var sql = "aaa"`), декларацией не является: переменная остаётся
         * Variant, и следующее присваивание её тип меняет.
         */
        if (symbol && !symbol.isTypeVariant && declared) {
            return declared;
        }

        if (!module || !localSymbol) {
            return "";
        }

        const fromText = inferDeclaredType(
            this.getTokens(module),
            localSymbol
        );

        return fromText && fromText !== "variant" ? fromText : "";
    }

    private findClassSymbol(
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
         * Import: см. features/autoImportProvider.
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
            this.visiblePlatformModules(uri),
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

    /**
     * Поддерживает распространённый RSL-шаблон:
     *     Var command;
     *     command = RsdCommand(...);
     *     command.Execute();
     *
     * Индекс присваиваний строится один раз на immutable module model, поэтому
     * Semantic Tokens не сканирует весь Macro заново для каждого вызова.
     *
     * Тип берётся из ближайшего ПРЕДШЕСТВУЮЩЕГО присваивания той же
     * переменной — не одноимённой. Объявленная переменная адресуется своим
     * symbolId, переменная без объявления — областью присваивания и именем; для
     * неявной переменной области просматриваются от текущей к модулю, поэтому
     * `doc = TBFile(...)` на уровне модуля продолжает давать тип внутри Macro, а
     * присваивание в соседнем Macro — нет.
     */
    private inferAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        receiverName: string,
        offset: number,
        declaredSymbol?: RslSymbol
    ): string {
        const index = this.getConstructorAssignments(module);
        const keys: string[] = [];

        if (declaredSymbol) {
            keys.push(declaredAssignmentKey(declaredSymbol));
        } else {
            /*
             * От внутренней области к модулю: одноимённая переменная соседнего
             * Macro в эту цепочку не попадает никогда.
             */
            const chain = getScopeChain(tree, offset);
            for (let position = chain.length - 1; position >= 0; position--) {
                keys.push(implicitAssignmentKey(chain[position], receiverName));
            }
        }

        for (const key of keys) {
            const assignments = index.get(key);

            if (!assignments || assignments.length === 0) {
                continue;
            }

            let last = upperBoundAssignmentOffset(assignments, offset) - 1;

            /* В `FD = Doc(FD.Kind)` справа ещё прежнее значение FD. */
            if (
                last >= 0 &&
                isInsideAssignedValue(
                    module.syntax.tokens,
                    assignments[last].offset,
                    offset
                )
            ) {
                last--;
            }

            const typeName = this.reachingAssignedType(
                module,
                tree,
                assignments,
                last,
                offset
            );

            if (typeName) {
                return typeName;
            }
        }

        return "";
    }

    /**
     * Тип, к которому приводят ВСЕ пути исполнения до этой точки.
     *
     * Обход идёт назад от ближайшего присваивания. Присваивание вне условного
     * блока — или внутри того, который содержит саму точку запроса, — выполняется
     * гарантированно, и на нём поиск заканчивается. Условное добавляется в число
     * возможных, и обход продолжается: последним могло выполниться и оно, и
     * что-то до него.
     *
     * Расхождение возможных типов означает, что тип неизвестен: подставить один
     * из них — значит предложить члены класса, которого в этой ветке нет.
     * Объединение общих членов было бы точнее, но требует хранить несколько типов
     * сразу; пока честнее не отвечать.
     *
     * Единственное условное присваивание без альтернативы даёт свой тип: путь
     * либо прошёл через него, либо переменная не инициализирована вовсе, а у
     * неинициализированной членов всё равно нет.
     */
    private reachingAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        from: number,
        offset: number
    ): string {
        let result = "";

        for (let index = from; index >= 0; index--) {
            const assignment = assignments[index];
            const typeName = this.assignedTypeOf(module, tree, assignment);

            /*
             * Тип этой ветки неизвестен — значит неизвестен и общий: именно она
             * могла выполниться последней.
             */
            if (!typeName) {
                return "";
            }

            if (
                result &&
                normalizeIdentifier(result) !== normalizeIdentifier(typeName)
            ) {
                return "";
            }
            result = typeName;

            const definite = !assignment.guard ||
                (assignment.guard.start <= offset &&
                    offset <= assignment.guard.end);

            if (definite) {
                return result;
            }
        }

        return result;
    }

    /**
     * Элемент автодополнения с типом из присваивания.
     *
     * Вывод запускается только для переменных без объявленного типа, поэтому в
     * обычном списке он не стоит почти ничего: остальные элементы возвращаются
     * как есть, без создания нового объекта.
     */
    private completionItemWithInferredType(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol,
        offset: number
    ): CompletionItem {
        const item = symbol.completionItem;

        if (
            !isAssignableObject(symbol) ||
            (symbol.typeName &&
                normalizeIdentifier(symbol.typeName) !== "variant")
        ) {
            return item;
        }

        const inferred = this.effectiveTypeName(uri, tree, symbol, offset);

        if (!inferred || normalizeIdentifier(inferred) === "variant") {
            return item;
        }

        return {
            ...item,
            detail: `Переменная: ${symbol.name},\nтип ${inferred}`
        };
    }

    /**
     * Действующий тип имени в этой точке, даже если объявления нет.
     *
     * В RSL переменная возникает и просто от присваивания:
     *
     *     rs = ExecSQLselect(sql, ..., true);
     *     while (rs.movenext())
     *
     * Такого имени в дереве символов нет, и разрешение имени по нему
     * молчит. Разрешение ЧЛЕНА получателя это учитывает — иначе
     * подсказка после точки в таком коде не работала бы, — а прочие
     * потребители получали `variant` там, где тип известен.
     *
     * Правило то же, что у effectiveTypeName: объявленный тип сильнее
     * присваивания, а из присваиваний берётся только достижимое и
     * только подтверждённое — имя неразрешённого вызова типом не
     * считается.
     */
    effectiveTypeNameAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): string {
        const module = this.index.getModule(uri);

        if (!module) {
            return "";
        }

        const resolved = this.resolveAt(uri, tree, offset);

        /*
         * Объявление есть и оно наше: обычный расчёт. Объявление из
         * другого файла уже несёт готовый тип, а его положения к нашему
         * потоку токенов отношения не имеют.
         */
        if (resolved) {
            return resolved.uri === uri
                ? this.effectiveTypeName(
                    uri,
                    tree,
                    resolved.symbol,
                    offset
                )
                : resolved.symbol.typeName;
        }

        const token = tokenAtOffset(this.getTokens(module), offset, true);

        if (!token || token.kind !== "identifier") {
            return "";
        }

        const assigned = this.inferAssignedType(
            module,
            tree,
            token.value,
            offset
        );

        return this.isResolvableTypeName(uri, tree, assigned)
            ? assigned
            : "";
    }

    /**
     * Действующий тип символа: объявленный, а если его нет — из присваивания.
     *
     * Тот же вывод, что и для обращения к членам, но доступный снаружи. Без
     * него подсказка и автодополнение показывали `variant` у переменной, по
     * которой при этом успешно предлагались методы класса: тип выводился
     * только внутри разрешения членов и никуда больше не попадал.
     */
    effectiveTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol,
        offset: number
    ): string {
        const declared = symbol.typeName;

        /*
         * Объявленный тип — это приведение, и присваивание его не меняет.
         * Руководство: декларация типа необязательна, а переменная без неё
         * эквивалентна Variant и может содержать значение любого типа. Значит
         * выводить тип из присваивания следует ровно для таких переменных.
         *
         * Тип из инициализатора (`Var sql = "aaa"`) декларацией не считается: он
         * описывает текущее значение Variant, а не приведение.
         */
        if (!symbol.isTypeVariant && declared) {
            return declared;
        }

        const module = isAssignableObject(symbol)
            ? this.index.getModule(uri)
            : undefined;

        if (!module) {
            return declared;
        }

        const fromDeclaration = inferDeclaredType(
            this.getTokens(module),
            symbol
        );

        if (fromDeclaration && fromDeclaration !== "variant") {
            return fromDeclaration;
        }

        /*
         * Присваивание — но только подтверждённое. У неизвестного вызова
         * inferAssignedType возвращает само имя вызываемого: предположение, что
         * это ещё не загруженный класс. Показать такое имя как тип значило бы
         * назвать типом то, что типом не является.
         */
        const assigned = this.inferAssignedType(
            module,
            tree,
            symbol.name,
            offset,
            symbol
        );

        return this.isResolvableTypeName(uri, tree, assigned)
            ? assigned
            : declared;
    }

    /**
     * Тип из самого объявления: написанный либо выведенный из инициализатора.
     *
     * Отличается от effectiveTypeName тем, что не смотрит на присваивания ниже
     * по тексту — и потому не строит индекс присваиваний всего файла. Для
     * подсказки у объявления этого достаточно: она показывает тип начального
     * значения, а не того, что переменной присвоят позже.
     *
     * Замер, ради которого это выделено: первый запрос подсказок после каждой
     * правки стоил 11 мс на файле 54 КБ и 27 мс на 224 КБ, потому что индекс
     * строился заново для каждой новой модели — при том, что редактор просит
     * подсказки только для видимых строк.
     */
    declarationTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol
    ): string {
        const declared = symbol.typeName;

        if (!symbol.isTypeVariant && declared) {
            return declared;
        }

        const module = isAssignableObject(symbol)
            ? this.index.getModule(uri)
            : undefined;

        if (!module) {
            return declared;
        }

        const tokens = this.getTokens(module);
        const fromDeclaration = inferDeclaredType(tokens, symbol);

        if (fromDeclaration && fromDeclaration !== "variant") {
            return fromDeclaration;
        }

        const initializer = this.initializerTypeName(
            uri,
            tree,
            tokens,
            symbol
        );

        return this.isResolvableTypeName(uri, tree, initializer)
            ? initializer
            : declared;
    }

    /**
     * Тип инициализатора объявления: `Var doc = TBFile (...)`.
     *
     * Разбирается ровно то, что стоит сразу за `=` и занимает весь остаток
     * оператора: вызов `Имя (…)` или голое `Имя`. Выражение сложнее этого
     * типом не считается — угадывать тип у `a + b` неоткуда.
     */
    private initializerTypeName(
        uri: string,
        tree: RslSymbol,
        tokens: IRslToken[],
        symbol: RslSymbol
    ): string {
        const nameIndex = lowerBoundTokenIndex(tokens, symbol.range.start);

        if (
            nameIndex >= tokens.length ||
            tokens[nameIndex].start !== symbol.range.start
        ) {
            return "";
        }

        let index = nameIndex + 1;

        /* Написанный тип пропускается: `Var doc: Variant = TBFile ()`. */
        if (
            tokens[index]?.kind === "symbol" && tokens[index].raw === ":" &&
            tokens[index + 1]?.kind === "identifier"
        ) {
            index += 2;
        }

        const equals = tokens[index];

        if (
            !equals || equals.kind !== "symbol" || equals.raw !== "=" ||
            tokens[index + 1]?.kind !== "identifier"
        ) {
            return "";
        }

        const value = tokens[index + 1];
        const after = tokens[index + 2];

        if (endsStatement(after)) {
            return this.bareClassName(uri, tree, value.value, value.start);
        }

        return after.kind === "symbol" && after.raw === "("
            ? this.getCallableResultType(uri, tree, value.value, value.start)
            : "";
    }

    /** Существует ли такой тип: примитив языка или разрешимый класс. */
    private isResolvableTypeName(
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

    private assignedTypeOf(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): string {
        /* Дерево набираемого текста новее модели: ответ по нему не общий. */
        if (tree !== module.symbolTree) {
            return this.computeAssignedType(module, tree, assignment);
        }

        const stamp = this.state.hotStamp(module.uri);
        const returnInference = this.returnInferenceEnabled;
        const known = this.assignedTypes.get(assignment);

        if (
            known && known.returnInference === returnInference &&
            sameRslHotStamp(known.stamp, stamp)
        ) {
            return known.typeName;
        }

        const guardHits = this.guardHits;
        const typeName = this.computeAssignedType(module, tree, assignment);

        if (guardHits === this.guardHits) {
            this.assignedTypes.set(assignment, {
                stamp,
                returnInference,
                typeName
            });
        }

        return typeName;
    }

    private computeAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): string {
        if (assignment.member) {
            return this.memberResultType(module, tree, assignment);
        }

        if (assignment.bareClass) {
            return this.bareClassName(
                module.uri,
                tree,
                assignment.bareClass,
                assignment.offset
            );
        }

        return assignment.callee
            ? this.getCallableResultType(
                module.uri,
                tree,
                assignment.callee,
                assignment.offset
            )
            : "";
    }

    /**
     * Имя класса, если справа от `=` стоит именно класс.
     *
     * Для всего остального — пусто. Процедура, переменная и ссылка на
     * процедуру справа типом не считаются: `callback = SomeMacro` присваивает
     * саму процедуру, и тип её результата к переменной отношения не имеет.
     */
    private bareClassName(
        uri: string,
        tree: RslSymbol,
        name: string,
        offset: number
    ): string {
        const resolved = this.resolveName(
            uri,
            tree,
            name,
            offset,
            ACCEPT_CLASS
        );

        if (resolved) {
            return resolved.symbol.name;
        }

        /* Класс импортированного прикладного модуля. */
        const platform = this.platformModules?.findClass(
            this.visiblePlatformModules(uri),
            name
        );

        return platform ? platform.symbol.name : "";
    }

    /**
     * Тип результата вызова метода получателя: `rs = cmd.Execute()`.
     *
     * Класс получателя ищется на позиции самого присваивания, а не запроса:
     * дальше по тексту переменной могли присвоить что-то другое.
     *
     * Защита от зацикливания обязательна: у кода вида `a = a.Next()` разрешение
     * получателя привело бы обратно к этому же присваиванию.
     */
    private memberResultType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): string {
        const member = assignment.member;

        if (!member) {
            return "";
        }

        if (this.memberTypeGuard.has(assignment)) {
            this.guardHits++;
            return "";
        }

        this.memberTypeGuard.add(assignment);
        try {
            const receiverClass = this.resolveReceiverClass(
                module.uri,
                tree,
                assignment.offset,
                { value: member.receiver } as IRslToken
            );

            if (!receiverClass) {
                return "";
            }

            let current = receiverClass;
            let typeName = "";

            for (const name of [member.method, ...(member.rest || [])]) {
                const resolved: IIndexedSymbol | undefined =
                    this.resolveMemberInHierarchy(
                        module.uri,
                        tree,
                        assignment.offset,
                        current,
                        name,
                        new Set<string>()
                    );

                typeName = resolved ? this.resultTypeOf(resolved) : "";

                if (!typeName || normalizeIdentifier(typeName) === "variant") {
                    return "";
                }

                /* Следующее звено ищется в классе этого типа. */
                const next = this.findClassSymbol(module.uri, tree, typeName);

                if (!next) {
                    /* Класса нет — но сам тип известен и годится итогом. */
                    return typeName;
                }

                current = next;
            }

            return typeName;
        } finally {
            this.memberTypeGuard.delete(assignment);
        }
    }

    private getConstructorAssignments(
        module: IIndexedModule
    ): ReadonlyMap<string, IConstructorAssignment[]> {
        const cached = this.constructorAssignmentsByModule.get(module);
        if (cached) {
            return cached;
        }

        /*
         * Защита от повторного входа.
         *
         * Построение индекса разрешает имена целей присваивания, а разрешение
         * имени в принципе способно дойти до вывода типа — то есть обратно
         * сюда. Сегодня такого пути нет, но обнаружился бы он переполнением
         * стека, а не понятной ошибкой. Незавершённый индекс отвечает «нет
         * присваиваний»: тип просто останется невыведенным.
         */
        if (this.assignmentIndexInProgress.has(module)) {
            this.guardHits++;
            return EMPTY_ASSIGNMENTS;
        }
        this.assignmentIndexInProgress.add(module);

        const result = new Map<string, IConstructorAssignment[]>();
        const tokens = this.getTokens(module);
        const tree = module.symbolTree;
        const conditionals = getConditionalRanges(module);

        for (let index = 0; index + 3 < tokens.length; index++) {
            const target = tokens[index];
            const equals = tokens[index + 1];
            const callee = tokens[index + 2];
            const next = tokens[index + 3];

            if (
                target.kind !== "identifier" ||
                equals.kind !== "symbol" || equals.raw !== "=" ||
                callee.kind !== "identifier"
            ) {
                continue;
            }

            /*
             * Слева от точки стоит получатель, а не цель присваивания — кроме
             * одного случая: `this.field = ...` присваивает полю текущего
             * класса, то есть ровно тому же символу, что и `field = ...`.
             * Раньше такое присваивание отбрасывалось целиком, и тип поля,
             * заданный через this, не выводился вовсе.
             */
            if (isAfterDot(tokens, index) && !isThisAccess(tokens, index)) {
                continue;
            }

            let assignment: IConstructorAssignment | undefined;

            if (next.kind === "symbol" && next.raw === "(") {
                /*
                 * Прямой вызов: конструктор класса или процедура. Какой именно —
                 * решается при выводе типа, разрешением имени callee в позиции
                 * самого вызова.
                 */
                assignment = {
                    offset: target.start,
                    callee: callee.value
                };
            } else if (
                next.kind === "symbol" && next.raw === "." &&
                tokens[index + 4]?.kind === "identifier"
            ) {
                /*
                 * Вызов метода: `rs = cmd.Execute()`. Тип результата у метода
                 * известен каталогу, но чтобы его взять, нужно сначала знать
                 * класс получателя — это делается при выводе, не здесь.
                 */
                assignment = {
                    offset: target.start,
                    member: {
                        receiver: callee.value,
                        method: tokens[index + 4].value,
                        rest: chainRest(tokens, index + 5)
                    }
                };
            } else if (endsStatement(next)) {
                /*
                 * Голое имя: `MessageText = TStringList;`. Классом оно окажется
                 * или нет — решается при выводе типа; здесь запоминается только
                 * то, что справа стоит одно имя и больше ничего.
                 */
                assignment = {
                    offset: target.start,
                    bareClass: callee.value
                };
            }

            if (!assignment) {
                continue;
            }

            assignment.guard = innermostRange(conditionals, target.start);

            const key = this.assignmentKeyAt(module.uri, tree, target);
            const values = result.get(key) || [];
            values.push(assignment);
            result.set(key, values);
        }

        this.assignmentIndexInProgress.delete(module);
        this.constructorAssignmentsByModule.set(module, result);
        return result;
    }

    /**
     * Ключ, под которым запоминается присваивание.
     *
     * Если имя цели разрешается в объявление, ключом становится это объявление:
     * тогда присваивание внутри Macro корректно относится к переменной модуля,
     * а не создаёт вторую запись. Если объявления нет — ключом становится
     * область самого присваивания.
     */
    private assignmentKeyAt(
        uri: string,
        tree: RslSymbol,
        target: IRslToken
    ): string {
        const declared = this.resolveName(
            uri,
            tree,
            target.value,
            target.start
        );

        if (
            declared?.uri === uri &&
            isAssignableObject(declared.symbol)
        ) {
            return declaredAssignmentKey(declared.symbol);
        }

        const chain = getScopeChain(tree, target.start);
        return implicitAssignmentKey(
            chain[chain.length - 1] || tree,
            target.value
        );
    }

    /** Включён ли вывод типа результата по return. */
    get returnInferenceEnabled(): boolean {
        return this.returnInferenceOff === 0;
    }

    /**
     * Выполнить без вывода типа результата по return.
     *
     * Нужен проверке «нет такого члена»: выведенный тип пока служит
     * подсказке, переходу и описанию, а предупреждения на нём не строятся —
     * ошибка вывода дала бы ложное предупреждение там, где подсказка всего
     * лишь предложила бы лишнее.
     */
    withoutReturnInference<T>(action: () => T): T {
        this.returnInferenceOff++;

        try {
            return action();
        } finally {
            this.returnInferenceOff--;
        }
    }

    /**
     * Тип значения имени: у процедуры — тип её результата, у прочего — тип.
     */
    resultTypeOf(resolved: IIndexedSymbol): string {
        const kind = resolved.symbol.kind;

        return kind === CompletionItemKind.Function ||
            kind === CompletionItemKind.Method
            ? this.callableResultTypeOf(resolved)
            : resolved.symbol.typeName || "";
    }

    /**
     * Тип результата процедуры: объявленный, а без объявления — по return.
     *
     * Синглтон RSL пишется без типа результата:
     *
     *     Macro transactionW4Service
     *         if (nTransactionW4Service == NULL)
     *             nTransactionW4Service = CTransactionW4Service();
     *         end;
     *         return nTransactionW4Service;
     *     End;
     *
     * и после `transactionW4Service.` подсказка была пустой, а переход к
     * члену не работал: тип результата брался только из объявления.
     *
     * Вывод осторожный. Каждый return со значением, кроме NULL, должен
     * дать один и тот же КЛАСС: вызов конструктора, переменную с
     * объявленным или выведенным типом, вызов процедуры с известным
     * результатом. Литерал, выражение, обращение к члену или расхождение
     * между ветками — и тип остаётся неизвестным.
     */
    callableResultTypeOf(resolved: IIndexedSymbol): string {
        const symbol = resolved.symbol;
        const declared = symbol.typeName || "";

        if (declared && normalizeIdentifier(declared) !== "variant") {
            return declared;
        }

        if (
            !this.returnInferenceEnabled ||
            (symbol.kind !== CompletionItemKind.Function &&
                symbol.kind !== CompletionItemKind.Method)
        ) {
            return "";
        }

        if (this.returnTypeGuard.has(symbol)) {
            this.guardHits++;
            return "";
        }

        const stamp = this.semanticState.hotStamp(resolved.uri);
        const cached = this.returnTypeBySymbol.get(symbol);

        if (cached && sameRslHotStamp(cached.stamp, stamp)) {
            return cached.typeName;
        }

        this.returnTypeGuard.add(symbol);
        let typeName = "";

        try {
            typeName = this.inferReturnType(resolved);
        } finally {
            this.returnTypeGuard.delete(symbol);
        }

        this.returnTypeBySymbol.set(symbol, { stamp, typeName });
        return typeName;
    }

    private inferReturnType(resolved: IIndexedSymbol): string {
        const module = this.index.getModule(resolved.uri);
        const symbol = resolved.symbol;

        if (!module || symbol.range.end <= symbol.range.start) {
            return "";
        }

        const tree = module.symbolTree;
        const tokens = this.getTokens(module);

        /*
         * Модуль из Import известен по объявлениям, без текста: тогда тип
         * выводится по сводке return, которую оставил сканер.
         */
        if (tokens.length === 0) {
            return this.typeFromReturnHints(resolved, tree);
        }

        let result = "";

        for (
            let index = lowerBoundTokenIndex(tokens, symbol.range.start);
            index < tokens.length && tokens[index].start < symbol.range.end;
            index++
        ) {
            const token = tokens[index];

            if (
                token.kind !== "identifier" ||
                normalizeIdentifier(token.value) !== "return"
            ) {
                continue;
            }

            /* return вложенной процедуры к этой отношения не имеет. */
            const owner = getScopeChain(tree, token.start)
                .filter(scope => isCallableSymbol(scope) &&
                    scope.kind !== CompletionItemKind.Class)
                .pop();

            if (owner !== symbol) {
                continue;
            }

            const typeName = this.returnedTypeName(
                resolved.uri,
                tree,
                tokens,
                index + 1
            );

            if (typeName === undefined) {
                continue;
            }

            if (
                !typeName ||
                (result && normalizeIdentifier(result) !==
                    normalizeIdentifier(typeName))
            ) {
                return "";
            }

            result = typeName;
        }

        return result;
    }

    /**
     * Класс значения после return.
     *
     * undefined — значения нет вовсе (`return;`, `return NULL;`): такой
     * return типа не задаёт и не мешает остальным. Пустая строка — значение
     * есть, но класс его неизвестен.
     */
    private returnedTypeName(
        uri: string,
        tree: RslSymbol,
        tokens: readonly IRslToken[],
        from: number
    ): string | undefined {
        /* Тот же разбор значения, что у сводки return: rslReturnValueSpan. */
        const { first, last } = rslReturnValueSpan(tokens, from);

        if (last < first) {
            return undefined;
        }

        const head = tokens[first];

        if (first === last) {
            if (normalizeIdentifier(head.value) === "null") {
                return undefined;
            }

            if (head.kind !== "identifier") {
                return "";
            }

            return this.classTypeOrEmpty(
                uri,
                tree,
                this.effectiveTypeNameAt(uri, tree, head.start)
            );
        }

        /* Name(...) — вызов процедуры или конструктор класса. */
        if (
            head.kind === "identifier" &&
            tokens[first + 1].value === "(" &&
            matchingParenIndex(tokens, first + 1) === last
        ) {
            return this.classTypeOrEmpty(
                uri,
                tree,
                this.getCallableResultType(uri, tree, head.value, head.start)
            );
        }

        return "";
    }

    /** Тип результата по сводке return: см. scanRslReturnHints. */
    private typeFromReturnHints(
        resolved: IIndexedSymbol,
        tree: RslSymbol
    ): string {
        const symbol = resolved.symbol;
        let result = "";

        for (const hint of symbol.returnHints) {
            const separator = hint.indexOf(":");
            const kind = hint.slice(0, separator);
            const name = hint.slice(separator + 1);
            const own = symbol.returnClass &&
                normalizeIdentifier(symbol.returnClass.name) ===
                    normalizeIdentifier(name)
                ? symbol.returnClass.name
                : "";
            const typeName = own || this.classTypeOrEmpty(
                resolved.uri,
                tree,
                kind === "type"
                    ? name
                    : this.getCallableResultType(
                        resolved.uri,
                        tree,
                        name,
                        symbol.range.start
                    )
            );

            if (
                !typeName ||
                (result && normalizeIdentifier(result) !==
                    normalizeIdentifier(typeName))
            ) {
                return "";
            }

            result = typeName;
        }

        return result;
    }

    /** Имя типа, только если это известный класс. */
    private classTypeOrEmpty(
        uri: string,
        tree: RslSymbol,
        typeName: string
    ): string {
        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return "";
        }

        const found = this.findClassSymbol(uri, tree, typeName);

        return found ? found.symbol.name : "";
    }

    /**
     * Тип значения, которое даёт вызов: класс — сам себя, процедура — свой
     * объявленный тип результата.
     *
     * Имя разрешается В ПОЗИЦИИ ВЫЗОВА и по обычным правилам видимости — то
     * есть локальная область, текущий класс с базовыми, модуль, Import-замыкание,
     * стандартная библиотека, импортированные прикладные модули. Раньше здесь
     * стоял глобальный обход workspace без позиции: `x = Get()` брал тип у
     * произвольного класса или Macro с именем Get из любого файла проекта.
     *
     * Неизвестное имя возвращается как есть: тогда это скорее всего имя класса,
     * который просто ещё не загружен, и findClassSymbol попробует его найти.
     */
    private getCallableResultType(
        uri: string,
        tree: RslSymbol,
        name: string,
        offset: number
    ): string {
        const resolved = this.resolveName(
            uri,
            tree,
            name,
            offset,
            isCallableSymbol
        );

        if (resolved) {
            if (resolved.symbol.kind === CompletionItemKind.Class) {
                return resolved.symbol.name;
            }

            return this.callableResultTypeOf(resolved);
        }

        /* Процедура импортированного прикладного модуля. */
        const platform = this.platformModules?.findResultType(
            this.visiblePlatformModules(uri),
            name
        );

        return platform || normalizeIdentifier(name);
    }

    /**
     * Доступен ли приватный член этого класса из точки запроса.
     *
     * Приватным в RSL закрывают состав от чужих, но не от наследников:
     * справка «Структура программы» называет модификатор protected —
     * «private c автоматическим объявлением всех классов наследников
     * друзьями базового класса». Поэтому `private var m_bCol`,
     * объявленный в CAddress, виден и в теле CAddressDiapazon. Пока
     * доступ разрешался одному только своему классу, строгий режим
     * сообщал о таких полях «идентификатор не определён» — на коде,
     * который компилятор принимает.
     */
    private canAccessPrivateMembers(
        uri: string,
        tree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol
    ): boolean {
        const inner = innermostClass(getScopeChain(tree, offset));

        if (!inner) {
            return false;
        }

        if (classSymbol.uri === uri && inner === classSymbol.symbol) {
            return true;
        }

        return this.ancestorClasses(uri, tree, inner).has(
            `${classSymbol.uri}#${classSymbol.symbol.id}`
        );
    }

    /** Ключи всех предков класса — тех, чьим другом он является. */
    private ancestorClasses(
        uri: string,
        tree: RslSymbol,
        classSymbol: RslSymbol
    ): ReadonlySet<string> {
        const cached = this.ancestorsByClass.get(classSymbol);

        if (cached) {
            return cached;
        }

        const keys = new Set<string>();
        const queue: IIndexedSymbol[] = [{
            uri,
            symbolId: classSymbol.id,
            symbol: classSymbol
        }];

        for (let at = 0; at < queue.length; at++) {
            for (const base of this.resolveBaseClasses(
                uri,
                tree,
                queue[at]
            )) {
                const key = `${base.uri}#${base.symbol.id}`;

                /* Тот же ключ — та же ветка: он и от цикла защищает. */
                if (keys.has(key)) {
                    continue;
                }

                keys.add(key);
                queue.push(base);
            }
        }

        this.ancestorsByClass.set(classSymbol, keys);

        return keys;
    }

    private getReceiverToken(
        tokens: IRslToken[],
        tokenIndex: number
    ): IRslToken | undefined {
        if (tokenIndex < 2) {
            return undefined;
        }

        const dot = tokens[tokenIndex - 1];
        const receiver = tokens[tokenIndex - 2];

        return dot.kind === "symbol" &&
            dot.raw === "." &&
            receiver.kind === "identifier"
                ? receiver
                : undefined;
    }

    private getDotIndexBeforeOffset(
        tokens: IRslToken[],
        offset: number
    ): number {
        let candidateIndex = upperBoundByStart(tokens, offset) - 1;

        if (candidateIndex < 0) {
            return -1;
        }

        const candidate = tokens[candidateIndex];

        if (candidate.kind === "symbol" && candidate.raw === ".") {
            return candidateIndex;
        }

        if (candidate.kind === "identifier" && candidateIndex > 0) {
            const previous = tokens[candidateIndex - 1];

            if (previous.kind === "symbol" && previous.raw === ".") {
                return candidateIndex - 1;
            }
        }

        return -1;
    }

    private getPreviousIdentifier(
        tokens: IRslToken[],
        tokenIndex: number
    ): IRslToken | undefined {
        if (tokenIndex <= 0) {
            return undefined;
        }

        const previous = tokens[tokenIndex - 1];
        return previous.kind === "identifier"
            ? previous
            : undefined;
    }
}

/** Приставка предопределённого инициализатора базового класса. */
const BASE_INITIALIZER_PREFIX = "init";

/**
 * Конструкции, тело которых может не выполниться.
 *
 * WITH сюда не входит: он выполняется всегда. Тело WHILE и FOR может не
 * выполниться ни разу, поэтому они условные наравне с IF.
 */
const CONDITIONAL_NODE_KINDS: ReadonlySet<string> = new Set([
    "IfStatement",
    "ElseIfClause",
    "ElseClause",
    "WhileStatement",
    "ForStatement",
    "OnErrorClause"
]);

/*
 * Диапазоны условных блоков считаются один раз на модуль: они нужны каждому
 * присваиванию, а дерево неизменяемо.
 */
const conditionalRangesByModule = new WeakMap<
    IIndexedModule,
    readonly { start: number; end: number }[]
>();

function getConditionalRanges(
    module: IIndexedModule
): readonly { start: number; end: number }[] {
    let result = conditionalRangesByModule.get(module);

    if (!result) {
        const ranges: { start: number; end: number }[] = [];
        const visit = (node: IRslSyntaxNode): void => {
            if (CONDITIONAL_NODE_KINDS.has(node.kind)) {
                ranges.push({ start: node.start, end: node.end });
            }
            node.children.forEach(visit);
        };

        visit(module.syntax.root);
        ranges.sort((left, right) => left.start - right.start);
        result = Object.freeze(ranges);
        conditionalRangesByModule.set(module, result);
    }

    return result;
}

/** Самый внутренний из диапазонов, содержащих offset. */
function innermostRange(
    ranges: readonly { start: number; end: number }[],
    offset: number
): { start: number; end: number } | undefined {
    /*
     * Диапазоны отсортированы по началу, поэтому кандидаты — префикс до первого
     * начинающегося после offset, а самый внутренний из них — последний
     * содержащий. Граница префикса ищется двоичным поиском, дальше идём назад.
     *
     * Прежде префикс просматривался с начала, и для правки в конце файла это
     * означало обход почти всех диапазонов — на каждое присваивание. В профиле
     * диагностики эта строка была одной из самых дорогих.
     */
    let low = 0;
    let high = ranges.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (ranges[middle].start <= offset) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    for (let index = low - 1; index >= 0; index--) {
        if (offset <= ranges[index].end) {
            return ranges[index];
        }
    }

    return undefined;
}

/**
 * Звенья цепочки после первого вызова: `.Environment()`, `.Command`.
 *
 * Просмотр начинается со скобки первого вызова и идёт до конца
 * инструкции. Скобки пропускаются вместе с содержимым: аргумент вызова
 * сам бывает цепочкой, и его звенья к нашей не относятся.
 */
function chainRest(
    tokens: readonly IRslToken[],
    openIndex: number
): string[] {
    const rest: string[] = [];
    let depth = 0;

    for (let at = openIndex; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            depth++;
            continue;
        }

        if (token.raw === ")") {
            depth--;

            if (depth < 0) {
                /* Закрылась чужая скобка: цепочка кончилась. */
                break;
            }

            continue;
        }

        if (depth > 0) {
            continue;
        }

        if (token.raw === ".") {
            const name = tokens[at + 1];

            if (!name || name.kind !== "identifier") {
                break;
            }

            rest.push(name.value);
            at++;
            continue;
        }

        /* Что угодно ещё на нулевой глубине заканчивает цепочку. */
        break;
    }

    return rest;
}

function isAfterDot(tokens: readonly IRslToken[], index: number): boolean {
    const previous = tokens[index - 1];
    return previous?.kind === "symbol" && previous.raw === ".";
}

/** Стоит ли перед `.имя` именно this: `this.field`. */
function isThisAccess(tokens: readonly IRslToken[], index: number): boolean {
    const receiver = tokens[index - 2];
    return receiver?.kind === "identifier" &&
        normalizeIdentifier(receiver.value) === "this" &&
        !isAfterDot(tokens, index - 2);
}

/** Пустой индекс присваиваний: общий на всех, изменять его никто не должен. */
const EMPTY_ASSIGNMENTS: ReadonlyMap<string, IConstructorAssignment[]> =
    new Map<string, IConstructorAssignment[]>();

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

/**
 * Элемент для позиции типа: подставляется одно имя, без скобок вызова.
 *
 * Класс в completionItem конструктора вставляется как `Name`, но метод и
 * процедура — как `Name()`; в позиции типа скобки не нужны никогда.
 */
function asTypeItem(item: CompletionItem): CompletionItem {
    return {
        ...item,
        insertText: String(item.label),
        insertTextFormat: undefined
    };
}

function withCompletionPriority(
    item: CompletionItem,
    priority: string
): CompletionItem {
    return {
        ...item,
        sortText: `${priority}_${normalizeIdentifier(String(item.label))}`
    };
}

/**
 * Не виден ли символ области из вложенной в неё области.
 *
 * Параметр конструктора класса виден в теле класса, но не в методах:
 * интерпретатор на `class C(p) macro M() return p; end; end;` отвечает
 * «Неопределённый идентификатор p». В методе такое имя — поле класса,
 * переменная модуля или импорта, если они есть.
 */
export function isHiddenFromNestedScope(
    scope: RslSymbol,
    symbol: RslSymbol
): boolean {
    return scope.kind === CompletionItemKind.Class && symbol.isParameter;
}

/**
 * Ближайший класс изнутри цепочки областей.
 *
 * Цепочка идёт от модуля к внутренней области, поэтому «текущий класс» — это
 * последний класс в ней, а не первый. Раньше это выражалось тремя способами в
 * трёх местах, причём один из них брал внешний класс.
 */
function innermostClass(chain: readonly RslSymbol[]): RslSymbol | undefined {
    for (let position = chain.length - 1; position >= 0; position--) {
        if (chain[position].kind === CompletionItemKind.Class) {
            return chain[position];
        }
    }

    return undefined;
}

export function getScopeChain(
    root: RslSymbol,
    offset: number
): RslSymbol[] {
    const result: RslSymbol[] = [root];
    let current = root;

    while (true) {
        const nested = findContainingObject(
            getObjectChildren(current),
            offset
        );

        if (!nested) {
            break;
        }

        result.push(nested);
        current = nested;
    }

    return result;
}

function getObjectChildren(scope: RslSymbol): RslSymbol[] {
    let result = objectChildrenCache.get(scope);

    if (!result) {
        result = scope.children
            .filter(child => child.isContainer)
            .sort((left, right) =>
                left.range.start - right.range.start
            );
        objectChildrenCache.set(scope, result);
    }

    return result;
}


function findContainingObject(
    objects: RslSymbol[],
    offset: number
): RslSymbol | undefined {
    let left = 0;
    let right = objects.length - 1;
    let candidate = -1;

    while (left <= right) {
        const middle = (left + right) >>> 1;

        if (objects[middle].range.start <= offset) {
            candidate = middle;
            left = middle + 1;
        } else {
            right = middle - 1;
        }
    }

    if (candidate < 0) {
        return undefined;
    }

    const symbol = objects[candidate];
    return offset <= symbol.range.end ? symbol : undefined;
}

function getChildrenByName(scope: RslSymbol): Map<string, RslSymbol[]> {
    let result = childrenByNameCache.get(scope);

    if (!result) {
        result = new Map<string, RslSymbol[]>();

        for (const child of scope.children) {
            const name = normalizeIdentifier(child.name);
            let values = result.get(name);

            if (!values) {
                values = [];
                result.set(name, values);
            }

            values.push(child);
        }

        childrenByNameCache.set(scope, result);
    }

    return result;
}

/** Конец выражения справа от `=`: дальше присваиваемого значения нет. */
function endsStatement(token: IRslToken | undefined): boolean {
    return !token ||
        (token.kind === "symbol" && (token.raw === ";" || token.raw === ","));
}

function inferDeclaredType(
    tokens: IRslToken[],
    symbol: RslSymbol
): string {
    const nameIndex = lowerBoundTokenIndex(tokens, symbol.range.start);

    if (
        nameIndex >= tokens.length ||
        tokens[nameIndex].start !== symbol.range.start
    ) {
        return "";
    }

    let depth = 0;

    for (let index = nameIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            depth++;
            continue;
        }

        if (token.raw === ")" && depth > 0) {
            depth--;
            continue;
        }

        /*
         * Закрывающая скобка на нулевой глубине закрывает список параметров:
         * само объявление кончилось.
         *
         * Открывающая скобка списка стоит ДО имени и в depth не попадает,
         * поэтому раньше `)` здесь просто пропускалась — и просмотр уходил из
         * заголовка в тело процедуры. Последний параметр без типа получал тип
         * первого же объявления с двоеточием: у `Macro AddGroupDoc(pDocs,
         * pDocID)` со строкой `Var CurDoc: TDocCount;` типом pDocID
         * становился TDocCount, и обращение `pDocID.Size` объявлялось
         * несуществующим членом.
         */
        if (depth === 0 && (
            token.raw === ";" || token.raw === "," || token.raw === ")"
        )) {
            break;
        }

        if (depth === 0 && token.raw === ":") {
            const typeToken = tokens[index + 1];
            return typeToken && typeToken.kind === "identifier"
                ? normalizeIdentifier(typeToken.value)
                : "";
        }

        /*
         * Присваивание здесь намеренно не разбирается.
         *
         * Раньше `Var x = Name(...)` давало тип "Name" — верно для
         * конструктора класса и неверно для процедуры: у
         * `Macro Get():RsdRecordset` типом становилось имя Get, класса с таким
         * именем нет, и подсказка по x пропадала совсем. Хуже того, непустой
         * результат отменял разбор присваивания ниже, который как раз умеет
         * посмотреть объявленный тип результата (см. getCallableResultType).
         */
        if (depth === 0 && token.raw === "=") {
            break;
        }
    }

    return "";
}

/** То, что может стоять в позиции вызова: конструктор класса или процедура. */
function isCallableSymbol(symbol: RslSymbol): boolean {
    return symbol.kind === CompletionItemKind.Class ||
        symbol.kind === CompletionItemKind.Function ||
        symbol.kind === CompletionItemKind.Method;
}

/**
 * Символы, тип которых имеет смысл выводить из присваивания.
 *
 * Только то, чему присваивают значение. У процедуры typeName — это тип
 * результата, и присваивание переменной с тем же именем к нему отношения не
 * имеет.
 */
function isAssignableObject(symbol: RslSymbol): boolean {
    return symbol.kind === CompletionItemKind.Variable ||
        symbol.kind === CompletionItemKind.Field ||
        symbol.kind === CompletionItemKind.Property;
}

function isVisibleAt(symbol: RslSymbol, offset: number): boolean {
    if (
        symbol.kind === CompletionItemKind.Variable ||
        symbol.kind === CompletionItemKind.Constant ||
        symbol.kind === CompletionItemKind.Property ||
        symbol.kind === CompletionItemKind.Field
    ) {
        return symbol.range.start <= offset;
    }

    return true;
}

function selectBestVisibleCandidate(
    candidates: RslSymbol[],
    offset: number
): RslSymbol | undefined {
    let firstVisible: RslSymbol | undefined;
    let nearestPreceding: RslSymbol | undefined;

    for (const candidate of candidates) {
        if (!isVisibleAt(candidate, offset)) {
            continue;
        }

        if (!firstVisible) {
            firstVisible = candidate;
        }

        if (
            candidate.range.start <= offset &&
            (
                !nearestPreceding ||
                candidate.range.start > nearestPreceding.range.start
            )
        ) {
            nearestPreceding = candidate;
        }
    }

    return nearestPreceding || firstVisible;
}

function findTokenIndex(
    tokens: IRslToken[],
    token: IRslToken
): number {
    const index = lowerBoundTokenIndex(tokens, token.start);

    for (let current = index; current < tokens.length; current++) {
        const candidate = tokens[current];

        if (candidate.start !== token.start) {
            break;
        }

        if (candidate === token || candidate.end === token.end) {
            return current;
        }
    }

    return -1;
}
function upperBoundByStart(tokens: readonly IRslToken[], start: number): number {
    let left = 0;
    let right = tokens.length;

    while (left < right) {
        const middle = (left + right) >>> 1;

        if (tokens[middle].start <= start) {
            left = middle + 1;
        } else {
            right = middle;
        }
    }

    return left;
}

/**
 * Стоит ли точка внутри значения, которое присваивает `имя = значение`.
 *
 * Значение кончается точкой с запятой или скобкой, открытой до него: в
 * `if ((rs = F()) and rs.MoveNext())` второе rs — уже новое.
 */
function isInsideAssignedValue(
    tokens: readonly IRslToken[],
    target: number,
    offset: number
): boolean {
    let depth = 0;

    for (
        let at = upperBoundByStart(tokens, target);
        at < tokens.length;
        at++
    ) {
        const token = tokens[at];

        if (token.start >= offset) {
            return depth >= 0 && token.start > target &&
                tokens[at - 1].start > target;
        }

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(" || token.raw === "[") {
            depth++;
        } else if (token.raw === ")" || token.raw === "]") {
            if (--depth < 0) {
                return false;
            }
        } else if (token.raw === ";") {
            return false;
        }
    }

    return false;
}

function upperBoundAssignmentOffset(
    assignments: readonly IConstructorAssignment[],
    offset: number
): number {
    let left = 0;
    let right = assignments.length;

    while (left < right) {
        const middle = (left + right) >>> 1;

        if (assignments[middle].offset <= offset) {
            left = middle + 1;
        } else {
            right = middle;
        }
    }

    return left;
}

function deduplicateCompletionItems(
    items: CompletionItem[]
): CompletionItem[] {
    const result: CompletionItem[] = [];
    const seen = new Set<string>();

    for (const item of items) {
        const key = normalizeIdentifier(String(item.label));

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        result.push(item);
    }

    return result;
}
