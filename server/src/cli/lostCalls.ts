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
import { uriKey, type UriKey } from "../core/identity/uriKey";
import { matchLines } from "../core/matchLines";
import { decodeRslSourceText } from "../core/textDecoding";
import { collectRslCallSites } from "../analysis/callSiteFacts";
import {
    findMissingMacroTargets,
    isOwnMacroFileCall
} from "../analysis/macroFileTargets";
import {
    RSL_UNSEEN,
    rslGraphModuleName,
    unpackRslGraphLinks,
    type IRslGraphTarget
} from "../analysis/referenceGraph";
import { GetMacroFileCallsFromTokens } from "../execMacroDefinition";
import {
    cachedSignificantTokens,
    isAfterDot,
    lexRsl,
    normalizeIdentifier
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

/** Что стало с вызовами. */
export interface ILostCalls {
    /** Никуда не ведут. */
    missing: ICallPlace[];
    /** Достались другому объявлению; без symbolId — просто файлу. */
    moved: Array<{ uri: string; symbolId?: string; calls: ICallPlace[] }>;
    /** Куда ведут, по коду не узнать. */
    unknown: ICallPlace[];
}

/** Файлов с именем больше — имя слишком общее, чтобы читать все файлы. */
const FILES_READ = 200;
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

                for (const item of wanted.get(name)!) {
                    const isHere = item.isFileGone
                        ? rslGraphModuleName(call.file) ===
                            rslGraphModuleName(uriKey(item.uri))
                        : found && uriKey(found) === uriKey(item.uri);

                    if (!isHere) {
                        continue;
                    }

                    const { missing, moved, unknown } = result.get(item)!;

                    if (isOwnMacroFileCall(module, project.resolver, call.name)) {
                        unknown.push(place);
                    } else if (
                        target.kind === "missing" ||
                        broken.has(call.macro.token)
                    ) {
                        missing.push(place);
                    } else {
                        /* Имя, известное только подключившему, не в счёт. */
                        const owner = found && names.leadsFrom(found, name)
                            .find(uri => names.sees(found, uri));

                        if (owner) {
                            moveTo(moved, { uri: owner }, place);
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

/** Обращение, которое до правки могло вести к утраченному методу. */
interface ISuspect {
    items: readonly ILostName[];
    line: number;
    character: number;
    /** Куда ведёт теперь. */
    now?: IRslGraphTarget;
}

/**
 * Обращения к утраченным методам: `x.имя`, `имя` внутри класса, `R2M(x, "имя")`.
 *
 * Тип объекта по коду виден не всегда: такие места — unknown. А ведущие к
 * методу базового класса звали и его, и утраченный, и отличить их может
 * только прежний текст. Нет в ответе — имя слишком общее.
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

        if (files.length <= FILES_READ) {
            result.set(item, noCalls());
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

        for (const { name, line, character, isBare } of
            memberPlaces(source, wanted)) {
            const link = links.get(line + ":" + character);
            const now = link?.uri === RSL_UNSEEN ? undefined : link;
            const items = wanted.get(name)!;

            if (isBare) {
                /* Имя без точки ведёт к методу только внутри класса. */
                if (link?.from.includes("/7:")) {
                    places.push({ items, line, character, now });
                }
            } else if (!now) {
                items.forEach(item =>
                    result.get(item)!.unknown.push({ uri, line }));
            } else {
                const owner = METHOD.exec(now.symbolId)?.[1];
                const heirs = items.filter(item =>
                    owner !== undefined && item.bases.has(owner));

                if (heirs.length > 0) {
                    places.push({ items: heirs, line, character, now });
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
            const lines = text === undefined
                ? undefined : matchLines(text, source);
            const links = new Map(unpackRslGraphLinks(
                project.collectOutgoingLinks(uri, text ?? source)
            ).map(link => [link.line + ":" + link.character, link]));

            for (const { items, line, character, now } of places) {
                const was = links.get(
                    (lines ? lines[line] : line) + ":" + character
                );
                const [, container, name] = METHOD.exec(was?.symbolId || "") || [];
                const item = was && items.find(lostItem =>
                    lostItem.container === container && lostItem.name === name &&
                    uriKey(lostItem.uri) === uriKey(was.uri));

                if (!item) {
                    continue;
                }

                const { missing, moved } = result.get(item)!;

                if (!now) {
                    missing.push({ uri, line });
                } else if (now.symbolId !== was.symbolId ||
                    uriKey(now.uri) !== uriKey(was.uri)) {
                    moveTo(moved, now, { uri, line });
                }
            }
        }
    });

    return result;
}

/** Где в тексте названы методы: после точки, без неё и строкой в R2M. */
function* memberPlaces(
    source: string,
    wanted: ReadonlyMap<string, unknown>
): Generator<{ name: string; line: number; character: number; isBare: boolean }> {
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
                    isBare: false
                };
            }
        } else if (token.kind === "identifier") {
            const name = normalizeIdentifier(token.value);

            if (wanted.has(name)) {
                yield {
                    name,
                    line: token.line,
                    character: token.character,
                    isBare: !isAfterDot(tokens, at)
                };
            }
        }
    }
}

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
    place: ICallPlace
): void {
    const known = moved.find(item =>
        item.uri === uri && item.symbolId === symbolId);

    if (known) {
        known.calls.push(place);
    } else {
        moved.push({ uri, symbolId, calls: [place] });
    }
}

const noCalls = (): ILostCalls => ({ missing: [], moved: [], unknown: [] });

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
