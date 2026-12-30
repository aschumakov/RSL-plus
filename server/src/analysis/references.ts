/*
 * Поиск ссылок на символ: по открытым файлам и по всему проекту.
 *
 * Сначала отвечает граф ссылок; файлы, за которые он не отвечает, отбирает
 * индекс имён и разбирает resolver. Локальное имя весь проект не обходит.
 */

import { RslRequestSourceCache } from "./requestSourceCache";
import { rslSymbolRefKey } from "../symbols/symbolRef";
import {
    RslProjectIndexView
} from "../indexing/projectIndexView";
import { performance } from "perf_hooks";

import {
    CompletionItemKind,
    Location,
    Position,
    Range
} from "vscode-languageserver";

import { isCallableKind, RslSymbol } from "../symbols/rslSymbol";
import {
    cachedSignificantTokens,
    isAfterDot,
    normalizeIdentifier,
    normalizeReferenceIdentifier
} from "../parsing/lexer";
import { rangeInModule } from "../core/documentPosition";
import { collectRslCallSites } from "./callSiteFacts";
import { rslStringCallLink } from "./callSiteResolution";
import {
    isRslImporterNamePlace,
    RslImporterNames
} from "./imports/importerNames";
import { RslProjectLinks } from "./projectLinks";
import { RslScopeResolver } from "../scopeResolver";
import { ReferenceIndex } from "./referenceIndex";
import type {
    IRslShardReference,
    RslReferenceShardStore
} from "./referenceShards";
import { sameUri, uriKey, type UriKey } from "../core/identity/uriKey";
import { extractCompactDeclarations } from "./declarationExtractor";
import {
    RSL_ANY_FILE,
    RSL_IN_WITH,
    RSL_UNSEEN,
    type IRslGraphLink
} from "./referenceGraph";
import { rslSurfaceOf } from "./referenceSurface";
import { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

import { yieldToEventLoop } from "../core/eventLoop";
/*
 * Сколько кандидатов проходит обе фазы за раз и сколько им отведено памяти.
 *
 * Пакет обязан помещаться в свой кэш прочитанного целиком: иначе часть файлов
 * вытесняется до того, как до них дойдёт вторая фаза, и читается второй раз.
 * Отсюда и числа: самый крупный файл проверенного проекта — 770 КБ, тридцать
 * два таких дают 24 МБ, и предел взят с запасом. Обычный файл там 17 КБ, то
 * есть настоящий пакет весит около полумегабайта.
 *
 * Кэш живёт ровно пакет и освобождается вместе с ним.
 */
const REFERENCE_CANDIDATE_BATCH = 32;
const REFERENCE_BATCH_CACHE_BYTES = 32 * 1024 * 1024;

const REFERENCE_CPU_SLICE_MS = 8;

/**
 * Почему имя ведёт к цели не наверняка: его дают разные подключающие, файл
 * ExecMacroFile известен только при запуске, имя стоит внутри With.
 */
export type RslReferenceDoubt = "importers" | "file" | "with";
/** Файлы, где цель, может быть, названа, а может, и нет. */
export type RslReferenceDoubts = Map<string, RslReferenceDoubt>;

/** Что ищут: объявление и то, как его узнать в чужом файле. */
interface IReferenceTarget {
    key: string;
    name: string;
    /** Где объявлена цель: URI модуля и точный диапазон её имени. */
    uri: string;
    selection: { start: number; end: number };
    includeDeclaration: boolean;
    /** Ведёт ли к цели имя, которого файл сам не видит или видит дважды. */
    isGivenTo(uri: string): boolean;
    uncertain?: RslReferenceDoubts;
    /** Такое имя без известного объявления может оказаться целью. */
    doubt(kind: string, uri: string, leadsHere: boolean): void;
}

function referenceTarget(
    names: RslImporterNames,
    /** Дерево файла цели: снаружи видны только имена верхнего уровня. */
    root: RslSymbol,
    uri: string,
    symbol: RslSymbol,
    includeDeclaration: boolean,
    /** Сюда — файлы, где имя ведёт к цели не наверняка. */
    uncertain?: RslReferenceDoubts
): IReferenceTarget {
    const name = normalizeIdentifier(symbol.name);
    const isTopLevel = root.children.some(child => child.id === symbol.id);
    const isMember = !isTopLevel && findObjectPath(root, symbol)
        ?.at(-2)?.kind === CompletionItemKind.Class;
    const isPublic = !symbol.isPrivate && (
        symbol.kind === CompletionItemKind.Class || isCallableKind(symbol.kind)
    ) &&
        isTopLevel;

    return {
        key: symbolKey(uri, symbol),
        name,
        uri,
        selection: symbol.selectionRange,
        includeDeclaration,
        uncertain,
        isGivenTo: from => {
            if (!isPublic) {
                return false;
            }

            /* Строка `ExecMacro("Calc")` при двух подключённых Calc. */
            const isOneOf = names.sees(from, uri) &&
                names.seesSeveral(from, name);

            if (!isOneOf && !names.leadsTo(from, name, uri)) {
                return false;
            }

            if (uncertain && (isOneOf || !names.leadsOnlyTo(from, name, uri))) {
                uncertain.set(from, "importers");
            }

            return true;
        },
        doubt: (kind, from, leadsHere) => {
            /* ExecMacroFile запускает и закрытую процедуру. */
            if (kind === RSL_ANY_FILE) {
                if (isTopLevel && isCallableKind(symbol.kind)) {
                    uncertain?.set(from, "file");
                }
            } else if (kind === RSL_IN_WITH && (leadsHere || isMember)) {
                uncertain?.set(from, "with");
            }
        }
    };
}

/** Совместимый быстрый поиск только по уже открытым полным моделям. */
export function findRslReferences(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    uri: string,
    offset: number,
    includeDeclaration: boolean,
    isCancelled: () => boolean = () => false
): Location[] {
    const sourceModule = index.getModule(uri);

    if (!sourceModule || isCancelled()) {
        return [];
    }

    const target = resolver.resolveAt(uri, sourceModule.symbolTree, offset);

    if (!target || isCancelled()) {
        return [];
    }

    const wanted = referenceTarget(
        new RslImporterNames(index, resolver.platformModuleCatalog),
        index.getModule(target.uri)?.symbolTree || sourceModule.symbolTree,
        target.uri,
        target.symbol,
        includeDeclaration
    );
    const result: Location[] = [];
    const seen = new Set<string>();

    for (const module of index.getOpenModules()) {
        collectModuleReferences(
            module,
            index,
            resolver,
            wanted,
            result,
            seen,
            isCancelled
        );
    }

    return result.sort(compareLocations);
}

/**
 * Workspace References с точным file-index и ограничением по Import-графу.
 * Локальные переменные и параметры никогда не запускают workspace scan.
 */
export async function findRslReferencesInWorkspace(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    referenceIndex: ReferenceIndex,
    uri: string,
    offset: number,
    includeDeclaration: boolean,
    isCancelled: () => boolean = () => false,
    /* Постоянные записи о ссылках, если сервер их ведёт. */
    shards?: RslReferenceShardStore,
    /** Сюда — файлы, где имя ведёт к цели не наверняка. */
    uncertain?: RslReferenceDoubts
): Promise<Location[]> {
    const sourceModule = index.getModule(uri);

    if (!sourceModule || isCancelled()) {
        return [];
    }

    const target = resolver.resolveAt(uri, sourceModule.symbolTree, offset);

    if (!target || isCancelled()) {
        return [];
    }

    return findRslReferencesForSymbol(
        index,
        resolver,
        referenceIndex,
        target.uri,
        target.symbol,
        includeDeclaration,
        isCancelled,
        shards,
        uncertain
    );
}

/**
 * Вариант workspace References для уже разрешённого символа.
 * Нужен Call Hierarchy, где дочерний элемент может быть compact external
 * summary без полного token stream объявления.
 */
export async function findRslReferencesForSymbol(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    referenceIndex: ReferenceIndex,
    targetUri: string,
    targetObject: RslSymbol,
    includeDeclaration: boolean,
    isCancelled: () => boolean = () => false,
    /* Постоянные записи о ссылках, если сервер их ведёт. */
    shards?: RslReferenceShardStore,
    /** Сюда — файлы, где имя ведёт к цели не наверняка. */
    uncertain?: RslReferenceDoubts
): Promise<Location[]> {
    const sourceModule = index.getModule(targetUri);

    if (!sourceModule || isCancelled()) {
        return [];
    }

    const names = new RslImporterNames(index, resolver.platformModuleCatalog);
    const target = referenceTarget(
        names, sourceModule.symbolTree, targetUri, targetObject,
        includeDeclaration, uncertain
    );
    const result: Location[] = [];
    const seen = new Set<string>();

    if (
        isLocalReferenceTarget(sourceModule.symbolTree, targetObject) &&
        /* Закрытую процедуру другой файл зовёт через ExecMacroFile. */
        !(isCallableKind(targetObject.kind) &&
            sourceModule.symbolTree.children
                .some(({ id }) => id === targetObject.id) &&
            new RslProjectIndexView(index).isLaunched(targetUri))
    ) {
        collectModuleReferences(
            sourceModule,
            index,
            resolver,
            target,
            result,
            seen,
            isCancelled
        );
        return result.sort(compareLocations);
    }

    /*
     * По идентичности файла: VS Code пишет `c%3A`, обход проекта — `c:`, и
     * по строке открытый файл разбирался ещё раз как закрытый — в ответе
     * появлялось его же объявление вторым адресом.
     */
    const openUris = new Set<string>();
    for (const module of index.getOpenModules()) {
        openUris.add(uriKey(module.uri));
        collectModuleReferences(
            module,
            index,
            resolver,
            target,
            result,
            seen,
            isCancelled
        );
    }

    if (isCancelled()) {
        return [];
    }

    /* Файлы, за которые не ответил граф; без графа — все. */
    const unanswered = shards?.graph && collectGraphReferences(
        new RslProjectLinks(shards.graph, index, names),
        index, target, targetObject, openUris, result, seen
    );

    if (unanswered?.size === 0) {
        return result.sort(compareLocations);
    }

    /*
     * Записи по именам помнят, куда имя вело, когда файл разбирали. Граф
     * оставил без ответа как раз те файлы, у которых это могло измениться.
     */
    const records = unanswered ? undefined : shards;

    /*
     * Кандидаты спрашиваются у общего входа к сведениям проекта.
     *
     * Сужение — забота индекса идентификаторов; если он не готов или
     * неполон, ответом остаётся весь состав проекта. Здесь важно, что
     * состав и загруженные модули берутся в одном месте, а не
     * складываются заново каждым потребителем.
     */
    const candidateUniverse = unanswered &&
        unanswered.size <= REFERENCE_CANDIDATE_BATCH
        /* Сужать десяток файлов дороже, чем посмотреть их. */
        ? index.getWorkspaceFileUris()
        : await new RslProjectIndexView(index, {
        referenceCandidates: (declarationUri, uris, modules, cancel) =>
            referenceIndex.getCandidateUris(
                declarationUri,
                uris,
                modules.map(module => ({
                    uri: module.uri,
                    imports: module.imports
                })),
                cancel
            ),
        besides: uri => names.besides(uri)
    }).referenceCandidateUris(targetUri, isCancelled);
    const externalUris = candidateUniverse.filter(candidateUri =>
        !openUris.has(uriKey(candidateUri)) &&
        (!unanswered || unanswered.has(uriKey(candidateUri)))
    );
    /*
     * Файлы, о которых уже есть запись, не читаются вовсе.
     *
     * На проверенном проекте популярное имя даёт 2533 файла-кандидата на
     * 66 МБ, и один только их разбор стоит 4,2 секунды — при каждом запросе.
     * Запись появилась при первом таком запросе и живёт, пока файл не менялся.
     */
    /*
     * Кандидаты обрабатываются пакетами.
     *
     * Обе фазы — проверка записей о ссылках и добор через индекс —
     * читают одни и те же файлы, и общий кэш прочитанного избавляет от
     * второго чтения. Но кэш ограничен по объёму, а популярное имя даёт
     * на проверенном проекте 2533 файла на 66 МБ: к моменту, когда до
     * файла дойдёт индекс, кэш его уже не держит.
     *
     * Поэтому пакет проходит обе фазы целиком и только потом уступает
     * место следующему. Кэш живёт ровно пакет — расширять общий предел
     * ради этого не нужно.
     */
    for (
        let from = 0;
        from < externalUris.length;
        from += REFERENCE_CANDIDATE_BATCH
    ) {
        const batch = externalUris.slice(
            from,
            from + REFERENCE_CANDIDATE_BATCH
        );
        const sources = new RslRequestSourceCache(
            REFERENCE_BATCH_CACHE_BYTES
        );
        const unknownUris: string[] = [];

        for (const candidateUri of batch) {
            if (isCancelled()) {
                return [];
            }

            const recorded = records
                ? await records.lookup(candidateUri, target.name, sources)
                : undefined;

            if (!recorded) {
                unknownUris.push(candidateUri);
                continue;
            }

            for (const reference of recorded) {
                target.doubt(
                    reference.targetKey,
                    candidateUri,
                    recorded.some(item => item !== reference &&
                        item.startLine === reference.startLine &&
                        item.startCharacter === reference.startCharacter &&
                        isTarget(item.targetKey, target, candidateUri))
                );

                if (reference.targetKey !== target.key && !(
                    reference.targetKey === RSL_UNSEEN &&
                    target.isGivenTo(candidateUri)
                )) {
                    continue;
                }

                if (reference.isDeclaration && !includeDeclaration) {
                    continue;
                }

                addLocation(result, seen, candidateUri, {
                    start: {
                        line: reference.startLine,
                        character: reference.startCharacter
                    },
                    end: {
                        line: reference.endLine,
                        character: reference.endCharacter
                    }
                });
            }
        }

        const candidates = await referenceIndex.findCandidates(
            target.name,
            unknownUris,
            isCancelled,
            sources
        );

        let sliceStarted = performance.now();

        for (const candidate of candidates) {
            if (isCancelled()) {
                return [];
            }

            const collected: IRslShardReference[] = [];

            index.withTransientOpenModule(candidate.uri, candidate.source, module => {
                collectModuleReferences(
                    module,
                    index,
                    resolver,
                    target,
                    result,
                    seen,
                    isCancelled,
                    collected
                );
            });

            if (records && !isCancelled()) {
                /*
                 * Записывается и пустой ответ: «имя в файле есть, но никуда не
                 * ведёт» — тоже знание, без которого файл перечитывался бы каждый
                 * раз.
                 */
                await records.record(
                    candidate.uri,
                    target.name,
                    collected,
                    candidate.source
                );
            }

            if (performance.now() - sliceStarted >= REFERENCE_CPU_SLICE_MS) {
                await yieldToEventLoop();
                sliceStarted = performance.now();
            }
        }

    }

    return result.sort(compareLocations);
}

/**
 * Ссылки из графа: без чтения и разбора файлов.
 *
 * Возвращает файлы, за которые граф не отвечает: их ссылки не посчитаны,
 * или то, что они видят, изменено в открытом и ещё не сохранённом файле.
 * Сам файл цели тоже среди них: граф хранит только ссылки между файлами.
 * undefined — граф не сверен с диском и не отвечает ни за кого.
 */
function collectGraphReferences(
    links: RslProjectLinks,
    index: WorkspaceIndex,
    wanted: IReferenceTarget,
    target: RslSymbol,
    openUris: ReadonlySet<string>,
    result: Location[],
    seen: Set<string>
): Set<UriKey> | undefined {
    const targetUri = wanted.uri;
    const { graph } = links;

    if (!graph.isSettled(key => openUris.has(key))) {
        return undefined;
    }

    const unanswered = new Set<UriKey>([uriKey(targetUri)]);

    for (const module of index.getOpenModules()) {
        for (const key of graph.affectedBy(module.uri, openSurface(module))) {
            unanswered.add(key);
        }
    }

    for (const uri of graph.missing(index.getWorkspaceFileUris())) {
        unanswered.add(uriKey(uri));
    }

    const isAnswered = ({ uri }: IRslGraphLink): boolean =>
        !openUris.has(uriKey(uri)) && !unanswered.has(uriKey(uri));
    const found = links.to(targetUri, target.id, wanted.uncertain)
        .filter(isAnswered);
    const placeOf = ({ uri, line, character }: IRslGraphLink): string =>
        uri + ":" + line + ":" + character;

    if (wanted.uncertain) {
        const places = new Set(found.map(placeOf));

        for (const kind of [RSL_ANY_FILE, RSL_IN_WITH] as const) {
            for (const link of graph.doubtfulLinks(wanted.name, kind)) {
                if (isAnswered(link)) {
                    wanted.doubt(kind, link.uri, places.has(placeOf(link)));
                }
            }
        }
    }

    for (const link of found) {
        addLocation(result, seen, link.uri, {
            start: { line: link.line, character: link.character },
            end: {
                line: link.line,
                character: link.character + link.length
            }
        });
    }

    for (const key of openUris) {
        unanswered.delete(key as UriKey);
    }

    return unanswered;
}

/** Что открытый файл показывает другим: считается раз на его версию. */
const openSurfaces = new WeakMap<RslSymbol, number[]>();

export function openSurface(module: IIndexedModule): number[] {
    let surface = openSurfaces.get(module.symbolTree);

    if (!surface) {
        const facts = extractCompactDeclarations(module.source, {
            includeCallableParameters: false,
            tokens: module.syntax.tokens
        });

        surface = rslSurfaceOf(facts.declarations, facts.imports);
        openSurfaces.set(module.symbolTree, surface);
    }

    return surface;
}

function collectModuleReferences(
    module: IIndexedModule,
    /* Нужен строковым формам вызова: имя ищется по модулям. */
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    target: IReferenceTarget,
    result: Location[],
    seen: Set<string>,
    isCancelled: () => boolean,
    /*
     * Куда записать ВСЕ разрешённые вхождения имени, а не только совпавшие с
     * целью. Разбирая файл ради одного символа, мы уже разрешили каждое
     * вхождение, и следующий вопрос про другой символ с тем же именем
     * ответится по записи, без чтения файла.
     */
    collected?: IRslShardReference[]
): void {
    /*
     * Токен объявления не ищется: он уже известен.
     *
     * Прежде перед основным обходом шёл ещё один: он проходил дерево
     * символов, отбирал объект по ключу и снова шёл по всему потоку
     * токенов, чтобы найти тот идентификатор, который дерево уже описало
     * полем selectionRange. Инвариант проверен на всех видах объявлений —
     * см. declaration-selection-range.test.js.
     */
    const declarationHere = sameUri(module.uri, target.uri);
    const hasWith = resolver.hasWith(module);

    const tokens = cachedSignificantTokens(module.syntax.tokens);

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (isCancelled()) {
            return;
        }

        if (
            token.kind !== "identifier" ||
            normalizeReferenceIdentifier(token.value) !== target.name
        ) {
            continue;
        }

        const resolved = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            token.start
        );

        const declaration = declarationHere &&
            target.selection.start === token.start &&
            target.selection.end === token.end;
        const range: Range = {
            start: { line: token.line, character: token.character },
            end: { line: token.endLine, character: token.endCharacter }
        };

        const leadsTo = resolved
            ? symbolKey(resolved.uri, resolved.symbol)
            : isRslImporterNamePlace(tokens, at) ? RSL_UNSEEN : undefined;
        const isDoubtful = hasWith && !isAfterDot(tokens, at) &&
            resolver.isDoubtfulInWith(module, token);

        if (leadsTo && collected) {
            collected.push({
                targetKey: leadsTo,
                startLine: range.start.line,
                startCharacter: range.start.character,
                endLine: range.end.line,
                endCharacter: range.end.character,
                isDeclaration: declaration
            });
        }

        if (isDoubtful) {
            target.doubt(
                RSL_IN_WITH, module.uri, isTarget(leadsTo, target, module.uri)
            );
            collected?.push({
                targetKey: RSL_IN_WITH,
                startLine: range.start.line,
                startCharacter: range.start.character,
                endLine: range.end.line,
                endCharacter: range.end.character,
                isDeclaration: false
            });
        }

        if (!isTarget(leadsTo, target, module.uri)) {
            continue;
        }

        if (declaration && !target.includeDeclaration) {
            continue;
        }
        addLocation(result, seen, module.uri, range);
    }

    collectStringCallReferences(
        module,
        index,
        resolver,
        target,
        result,
        seen,
        collected,
        isCancelled
    );
}

/**
 * Вызовы, записанные строкой: ExecMacro, ExecMacroFile, R2M, обработчики.
 *
 * Обход идентификаторов их не видит — там строка, а не имя. Для RSL это не
 * редкость, а обычный способ вызвать процедуру, и «найти использования» без
 * них показывает неполную картину.
 *
 * Разбор общий с иерархией вызовов и переходом: см. callSiteFacts.
 */
function collectStringCallReferences(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    target: IReferenceTarget,
    result: Location[],
    seen: Set<string>,
    collected: IRslShardReference[] | undefined,
    isCancelled: () => boolean
): void {
    for (const site of collectRslCallSites(module.syntax.tokens)) {
        if (isCancelled()) {
            return;
        }

        /*
         * Обычный вызов уже разобран обходом идентификаторов, и делать
         * это второй раз незачем.
         */
        if (site.kind === "call" || site.kind === "method") {
            continue;
        }

        if (normalizeReferenceIdentifier(site.targetName) !== target.name) {
            continue;
        }

        const found = rslStringCallLink(index, resolver, module, site);

        if (!found) {
            continue;
        }

        const leadsTo = "symbol" in found
            ? symbolKey(found.uri, found.symbol) : found.uri;

        const range = rangeInModule(module, site.start, site.end);

        if (collected) {
            collected.push({
                targetKey: leadsTo,
                startLine: range.start.line,
                startCharacter: range.start.character,
                endLine: range.end.line,
                endCharacter: range.end.character,
                isDeclaration: false
            });
        }

        target.doubt(leadsTo, module.uri, false);

        if (!isTarget(leadsTo, target, module.uri)) {
            continue;
        }

        addLocation(result, seen, module.uri, range);
    }
}

function isTarget(
    leadsTo: string | undefined,
    target: IReferenceTarget,
    from: string
): boolean {
    return leadsTo === target.key ||
        leadsTo === RSL_UNSEEN && target.isGivenTo(from);
}

/** Кладёт находку, если такой ещё не было. */
function addLocation(
    result: Location[],
    seen: Set<string>,
    uri: string,
    range: Range
): void {
    const key = [
        uri,
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character
    ].join(":");

    if (seen.has(key)) {
        return;
    }

    seen.add(key);
    result.push({ uri, range });
}

/**
 * Символ, который не может иметь использования в другом файле: внутри
 * процедуры или приватный. Приватный член класса сюда не входит: его видят
 * наследники, а они бывают и в других файлах.
 */
export function isLocalReferenceTarget(root: RslSymbol, target: RslSymbol): boolean {
    const path = findObjectPath(root, target);

    if (!path) {
        return target.isPrivate;
    }

    if (target.isPrivate && path.length === 2) {
        return true;
    }

    return path.slice(0, -1).some(symbol =>
        symbol.kind === CompletionItemKind.Function ||
        symbol.kind === CompletionItemKind.Method
    );
}

/*
 * Сравнение по устойчивому номеру объявления, а не по ссылке.
 *
 * Дерево здесь из текущей модели файла, а искомый символ мог прийти из
 * кэша, собранного до её пересборки: поля те же, объект другой.
 */
function findObjectPath(
    current: RslSymbol,
    target: RslSymbol,
    path: RslSymbol[] = []
): RslSymbol[] | undefined {
    const currentPath = [...path, current];

    if (current.id === target.id) {
        return currentPath;
    }

    for (const child of getReferenceTreeChildren(current)) {
        if (child.id === target.id) {
            return [...currentPath, child];
        }

        if (!child.isContainer) {
            continue;
        }

        const found = findObjectPath(child, target, currentPath);
        if (found) {
            return found;
        }
    }

    return undefined;
}

function getReferenceTreeChildren(current: RslSymbol): RslSymbol[] {
    return [...current.children];
}

/**
 * Тождество цели: файл и устойчивый номер объявления.
 *
 * Прежде сюда входили имя, вид и ГРАНИЦЫ объявления. Из-за границ сдвиг
 * объявления от правки выше по файлу делал цель «другим символом»:
 * сохранённые записи о ссылках переставали к ней относиться, хотя
 * снаружи модуль не изменился вовсе. Положение символа не является его
 * тождеством.
 */
function symbolKey(uri: string, symbol: RslSymbol): string {
    return rslSymbolRefKey({ uri, symbolId: symbol.id });
}

function compareLocations(left: Location, right: Location): number {
    const uriComparison = left.uri.localeCompare(right.uri);
    return uriComparison !== 0
        ? uriComparison
        : comparePositions(left.range.start, right.range.start);
}

function comparePositions(left: Position, right: Position): number {
    return left.line !== right.line
        ? left.line - right.line
        : left.character - right.character;
}
