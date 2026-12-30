/*
 * Вызовы удалённой или закрытой процедуры, о которых граф ссылок молчит.
 *
 * Имя в них стоит в строке рядом с файлом — `ExecMacroFile("lib.mac",
 * "Rate")` — или ищется в классе объекта. После правки такой вызов либо не
 * ведёт никуда, либо молча достаётся одноимённому объявлению, поэтому о
 * каждом месте решается одно и то же: чьё оно было и чьё стало.
 *
 * Все имена ищутся за один проход: файл читается раз, сколько бы процедур в
 * правке ни переименовали.
 */

import * as fs from "fs";

import { uriToPath } from "../core/identity/filePath";
import { sameUri, uriKey, uriPathKey, type UriKey } from "../core/identity/uriKey";
import { matchLines } from "../core/matchLines";
import { decodeRslSourceText } from "../core/textDecoding";
import { collectRslCallSites } from "../analysis/callSiteFacts";
import {
    findMissingMacroTargets
} from "../analysis/macroFileTargets";
import {
    RSL_UNSEEN,
    unpackRslGraphLinks,
    type IRslGraphTarget
} from "../analysis/referenceGraph";
import { isRslOwnCall } from "../analysis/callSiteResolution";
import { GetMacroFileCallsFromTokens } from "../execMacroDefinition";
import type { ModuleResolution } from "../indexing/indexTypes";
import { normalizeModuleName } from "../language/moduleName";
import {
    cachedSignificantTokens,
    isAfterDot,
    isSymbolToken,
    lexRsl,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import type { IRslRelationContext } from "./relations";

export interface ICallPlace {
    uri: string;
    line: number;
}

/** Утраченное объявление. */
export interface ILostName {
    uri: string;
    /** Имена — нормализованные. */
    name: string;
    /** Класс, если это метод. */
    container: string;
    /** Базовые классы его класса: метод мог найтись у них. */
    bases: ReadonlySet<string>;
    /** Нет и самого файла. */
    isFileGone: boolean;
    /** Видно ли было объявление из этого файла. */
    sees(uri: string): boolean;
}

/** Вызовы, доставшиеся другому объявлению. */
interface IMovedCalls {
    uri: string;
    /** Нет — известен только файл. */
    symbolId?: string;
    /** Утраченное ли звали раньше, видно не наверняка. */
    isGuess: boolean;
    calls: ICallPlace[];
}

/** Что стало с вызовами. */
export interface ILostCalls {
    /** Никуда не ведут. */
    missing: ICallPlace[];
    moved: IMovedCalls[];
    /** Куда ведут, по коду не узнать. */
    unknown: ICallPlace[];
    /** Имя слишком общее: вызовы не искали, и пустые списки не ответ. */
    isUnchecked: boolean;
}

/** Файлов с именем больше — имя слишком общее, чтобы читать все файлы. */
export const FILES_READ = 200;
/** Метод класса: module/7:класс/2:метод. */
const METHOD = /\/7:([^/#]+)[^/]*\/2:([^/#]+)[^/]*$/u;

/** Вызовы `ExecMacroFile("файл", "имя")`, где файл и имя — утраченные. */
export function lostMacroFileCalls(
    { project, graph }: IRslRelationContext,
    lost: readonly ILostName[]
): Map<ILostName, ILostCalls> {
    const result = new Map(lost.map(item => [item, noCalls()]));
    const callers = new Map<string, ILostName[]>();

    for (const items of groupBy(lost, item => item.uri).values()) {
        for (const file of graph.filesNaming(items[0].uri)) {
            append(callers, file, ...items);
        }
    }

    const names = project.importerNames();
    const gone = [...new Set(lost.filter(item => item.isFileGone)
        .map(item => item.uri))];
    const before = new Map<string, ModuleResolution<string>>();
    /** Куда вело имя файла до правки. */
    const resolveBefore = (name: string): ModuleResolution<string> => {
        const key = normalizeModuleName(name);
        const known = before.get(key) || project.resolveWith(gone, name);

        before.set(key, known);

        return known;
    };

    for (const [file, items] of callers) {
        const source = readSource(file);
        const wanted = mentioned(source, items);

        if (!source || wanted.size === 0) {
            continue;
        }

        project.index.withTransientOpenModule(file, source, module => {
            const calls = GetMacroFileCallsFromTokens(module.lex.tokens)
                .filter(call => wanted.has(normalizeIdentifier(call.macro.value)));

            if (calls.length === 0) {
                return;
            }

            const broken = new Set(
                findMissingMacroTargets(module, project.resolver)
                    .map(call => call.macro.token)
            );

            for (const call of calls) {
                const name = normalizeIdentifier(call.macro.value);
                const target = project.index.resolveWorkspaceFile(call.file);
                const found = target.kind === "resolved"
                    ? target.value : undefined;
                const place = { uri: file, line: call.macro.token.line };
                const was = resolveBefore(call.file);
                const files = was.kind === "resolved" ? [was.value]
                    : was.kind === "ambiguous" ? was.candidates : [];

                for (const item of wanted.get(name)!) {
                    if (!files.some(uri => sameUri(uri, item.uri))) {
                        continue;
                    }

                    const { missing, moved, unknown } = result.get(item)!;

                    if (isRslOwnCall(
                        module, project.resolver, call.name.start
                    )) {
                        unknown.push(place);
                    } else if (
                        target.kind === "missing" ||
                        broken.has(call.macro.token) ||
                        /* Каталог назван, а файл с таким именем уже в другом. */
                        found && isNamed(item.uri, call.file) &&
                            !isNamed(found, call.file)
                    ) {
                        missing.push(place);
                    } else {
                        /* Имя, известное только подключившему, не в счёт. */
                        const owner = found && names.leadsFrom(found, name)
                            .find(uri => names.sees(found, uri));

                        if (owner) {
                            moveTo(
                                moved, { uri: owner }, files.length > 1, place
                            );
                        } else {
                            unknown.push(place);
                        }
                    }
                }
            }
        });
    }

    return result;
}

/** Так ли файл назван в вызове: `a/lib.mac` — только в каталоге a. */
function isNamed(uri: string, name: string): boolean {
    return ("/" + uriPathKey(uri)).endsWith("/" + normalizeModuleName(name));
}

/** Где в тексте назван метод. */
interface IMemberPlace {
    name: string;
    line: number;
    character: number;
    /** Имя без точки. */
    isBare: boolean;
    /** Чей метод зовут, как это написано: `doc` в `doc.Rate()`. */
    receiver: string;
}

/** Обращение, которое до правки могло вести к утраченному методу. */
interface ISuspect {
    items: readonly ILostName[];
    place: IMemberPlace;
    /** Внутри чего стоит. */
    from: string;
    /** Куда ведёт теперь. */
    now?: IRslGraphTarget;
}

/**
 * Обращения к утраченным методам: `x.имя`, `имя` внутри класса, `R2M(x, "имя")`.
 *
 * Тип объекта по коду виден не всегда: такие места — unknown. А ведущие к
 * методу базового класса звали и его, и утраченный, и отличить их может
 * только прежний текст.
 */
export function lostMemberCalls(
    { project, graph, catalog }: IRslRelationContext,
    lost: readonly ILostName[],
    /** Прежний текст изменённых файлов; undefined — файл новый. */
    before: ReadonlyMap<UriKey, string | undefined>
): Map<ILostName, ILostCalls> {
    const result = new Map<ILostName, ILostCalls>();
    const callers = new Map<string, ILostName[]>();

    for (const item of lost) {
        const files = [item.uri, ...graph.filesMentioning(item.uri, item.name)
            .filter(file => item.sees(file))];

        const isUnchecked = files.length > FILES_READ;

        result.set(item, { ...noCalls(), isUnchecked });

        if (!isUnchecked) {
            files.forEach(file => append(callers, file, item));
        }
    }

    const suspects = new Map<string, { source: string; places: ISuspect[] }>();

    for (const [uri, items] of callers) {
        const source = readSource(uri);
        const wanted = mentioned(source, items);

        if (!source || wanted.size === 0) {
            continue;
        }

        const places: ISuspect[] = [];
        const links = new Map(graph.linksFrom(uri, true)
            .map(link => [link.line + ":" + link.character, link]));

        for (const place of memberPlaces(source, wanted)) {
            const link = links.get(placeKey(place));
            const now = link?.uri === RSL_UNSEEN ? undefined : link;
            const items = wanted.get(place.name)!;

            if (place.isBare) {
                /* Имя без точки ведёт к методу только внутри класса. */
                if (link?.from.includes("/7:")) {
                    places.push({ items, place, from: link.from, now });
                }
            } else if (!now) {
                items.forEach(item =>
                    result.get(item)!.unknown.push({ uri, line: place.line }));
            } else {
                const owner = METHOD.exec(now.symbolId)?.[1];
                const heirs = items.filter(item =>
                    owner !== undefined && item.bases.has(owner));

                if (heirs.length > 0) {
                    places.push({ items: heirs, place, from: now.from, now });
                }
            }
        }

        if (places.length > 0 &&
            !(before.has(uriKey(uri)) && before.get(uriKey(uri)) === undefined)) {
            suspects.set(uri, { source, places });
        }
    }

    if (suspects.size === 0) {
        return result;
    }

    const old = new Map<string, string>();

    for (const uri of [...lost.map(item => item.uri), ...suspects.keys()]) {
        const text = before.get(uriKey(uri));

        if (text !== undefined) {
            old.set(uri, text);
        }
    }

    project.withSources(old, uri => catalog.record(uriToPath(uri)), () => {
        for (const [uri, { source, places }] of suspects) {
            const text = old.get(uri);
            const links = new Map(unpackRslGraphLinks(
                project.collectOutgoingLinks(uri, text ?? source)
            ).map(link => [placeKey(link), link]));
            const linksBefore = text === undefined
                ? ({ place }: ISuspect) => [links.get(placeKey(place))]
                : previousLinks(text, source, places, links);

            for (const suspect of places) {
                const { items, now } = suspect;
                const place = { uri, line: suspect.place.line };
                const was = linksBefore(suspect);
                /* Прежний владелец неясен: сказать надо о каждом. */
                const owners = items.filter(item =>
                    was.some(link => link && leadsTo(link, item)));

                for (const item of owners) {
                    const { missing, moved, unknown } = result.get(item)!;

                    if (!now) {
                        (owners.length > 1 ? unknown : missing).push(place);
                    } else if (!leadsTo(now, item)) {
                        moveTo(moved, now, was.length > 1, place);
                    }
                }
            }
        }
    });

    return result;
}

type Link = IRslGraphTarget | undefined;

const placeKey = (place: { line: number; character: number }): string =>
    place.line + ":" + place.character;

function leadsTo({ uri, symbolId }: IRslGraphTarget, item: ILostName): boolean {
    const [, container, name] = METHOD.exec(symbolId) || [];

    return item.container === container && item.name === name &&
        sameUri(item.uri, uri);
}

/**
 * Куда обращение вело в прежнем тексте; несколько ответов — догадка.
 *
 * Строка и процедура те же — место то же. Строку правили — ищется тот же
 * объект в той же процедуре: `doc.Rate(1)` и `doc.Rate(2)` зовут одно. Объект
 * переименовали — остаются все места процедуры, которым не нашлось пары.
 */
function previousLinks(
    before: string,
    now: string,
    suspects: readonly ISuspect[],
    links: ReadonlyMap<string, IRslGraphTarget>
): (suspect: ISuspect) => Link[] {
    const wanted = new Map(suspects.map(({ place }) => [place.name, true]));
    const lines = matchLines(before, now);
    const free = new Map([...memberPlaces(before, wanted)].map(place =>
        [placeKey(place), { place, link: links.get(placeKey(place)) }]));
    const sameLine = new Map<string, Link>();

    for (const { line, character } of memberPlaces(now, wanted)) {
        const key = placeKey({ line: lines[line], character });
        const was = free.get(key);

        if (was) {
            sameLine.set(placeKey({ line, character }), was.link);
            free.delete(key);
        }
    }

    /*
     * Оставшиеся места — сразу по признакам, и у каждого набора признаков
     * только разные ответы: правок бывает столько же, сколько мест.
     */
    const groups = new Map<string, Map<string | undefined, Link>>();
    const groupOf = (name: string, from?: string, receiver?: string): string =>
        JSON.stringify([name, from, receiver]);

    for (const { place: { name, receiver }, link } of free.values()) {
        const target = link && uriKey(link.uri) + link.symbolId;

        for (const group of new Set([
            groupOf(name), groupOf(name, undefined, receiver),
            ...(link ? [
                groupOf(name, link.from), groupOf(name, link.from, receiver)
            ] : [])
        ])) {
            const targets = groups.get(group);

            if (targets) {
                targets.set(target, link);
            } else {
                groups.set(group, new Map([[target, link]]));
            }
        }
    }

    return ({ place, from }) => {
        const key = placeKey(place);

        if (sameLine.has(key)) {
            const was = sameLine.get(key);

            /* Строка та же, а процедура уже другая: другим бывает и объект. */
            return was && was.from !== from ? [was, undefined] : [was];
        }

        /* Своя процедура, а если там ничего нет — весь файл. */
        const within = groups.has(groupOf(place.name, from)) ? from : undefined;
        const same = groups.get(groupOf(place.name, within, place.receiver));

        if (same) {
            /* В другой процедуре так назван, может быть, и другой объект. */
            return within === undefined
                ? [...same.values(), undefined] : [...same.values()];
        }

        const others = groups.get(groupOf(place.name, within));

        /* Объект другой: даже единственный ответ — догадка. */
        return others ? [...others.values(), undefined] : [];
    };
}

/** Где в тексте названы методы: после точки, без неё и строкой в R2M. */
function* memberPlaces(
    source: string,
    wanted: ReadonlyMap<string, unknown>
): Generator<IMemberPlace> {
    const tokens = cachedSignificantTokens(lexRsl(source).tokens);
    const strings = new Map(collectRslCallSites(tokens)
        .filter(site => site.kind === "r2m" && site.staticallyResolvable)
        .map(site => [site.end, site]));

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind === "string") {
            /* Имя кончается перед кавычкой. */
            const site = strings.get(token.end - 1) || strings.get(token.end);
            const name = site && normalizeIdentifier(site.targetName);

            if (name && wanted.has(name)) {
                yield {
                    name,
                    line: token.line,
                    character: token.character + site!.start - token.start,
                    isBare: false,
                    receiver: textOf(
                        tokens, openingBefore(tokens, at) + 1, at - 1
                    )
                };
            }
        } else if (token.kind === "identifier") {
            const name = normalizeIdentifier(token.value);

            if (wanted.has(name)) {
                const isBare = !isAfterDot(tokens, at);

                yield {
                    name,
                    line: token.line,
                    character: token.character,
                    isBare,
                    receiver: isBare ? "" : textOf(
                        tokens, chainStart(tokens, at - 1), at - 1
                    )
                };
            }
        }
    }
}

/** Начало цепочки, которая кончается перед точкой: `a.b(1)` в `a.b(1).c`. */
function chainStart(tokens: readonly IRslToken[], dot: number): number {
    let at = dot;

    do {
        at--;

        if (isSymbolToken(tokens[at], ")")) {
            at = openingBefore(tokens, at);

            /* `F(x).c`: имя перед скобкой — часть цепочки, `(x).c` — нет. */
            if (tokens[at - 1]?.kind === "identifier") {
                at--;
            }
        }
    } while (isAfterDot(tokens, at) && --at > 0);

    return Math.max(at, 0);
}

/** Скобка, внутри которой стоит токен; -1 — её нет. */
function openingBefore(tokens: readonly IRslToken[], from: number): number {
    let depth = 0;

    for (let at = from - 1; at >= 0; at--) {
        if (isSymbolToken(tokens[at], ")")) {
            depth++;
        } else if (isSymbolToken(tokens[at], "(") && depth-- === 0) {
            return at;
        }
    }

    return -1;
}

const textOf = (
    tokens: readonly IRslToken[], from: number, to: number
): string => tokens.slice(from, to)
    .map(token => token.raw.toLowerCase()).join(" ");

/** Какие из имён встречаются в тексте: остальное разбирать незачем. */
function mentioned(
    source: string | undefined,
    items: readonly ILostName[]
): Map<string, ILostName[]> {
    const text = source?.toLowerCase() || "";

    return groupBy(
        items.filter(item => text.includes(item.name)), item => item.name
    );
}

function moveTo(
    moved: ILostCalls["moved"],
    { uri, symbolId }: { uri: string; symbolId?: string },
    isGuess: boolean,
    place: ICallPlace
): void {
    const known = moved.find(item => item.uri === uri &&
        item.symbolId === symbolId && item.isGuess === isGuess);

    if (known) {
        known.calls.push(place);
    } else {
        moved.push({ uri, symbolId, isGuess, calls: [place] });
    }
}

const noCalls = (): ILostCalls =>
    ({ missing: [], moved: [], unknown: [], isUnchecked: false });

function groupBy<T>(
    items: readonly T[], keyOf: (item: T) => string
): Map<string, T[]> {
    const result = new Map<string, T[]>();

    items.forEach(item => append(result, keyOf(item), item));

    return result;
}

function append<T>(map: Map<string, T[]>, key: string, ...items: T[]): void {
    const known = map.get(key);

    if (known) {
        known.push(...items);
    } else {
        map.set(key, items);
    }
}

/** undefined — файл исчез, пока шёл ответ. */
function readSource(uri: string): string | undefined {
    try {
        return decodeRslSourceText(fs.readFileSync(uriToPath(uri)));
    } catch (_error) {
        return undefined;
    }
}
