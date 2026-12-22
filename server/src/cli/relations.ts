import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import { collectRslCallSites } from "../analysis/callSiteFacts";
import { resolveRslStringCallSite } from "../analysis/callSiteResolution";
import { contentFingerprint } from "../analysis/contentFingerprint";
import type {
    IRslDeclarationDescriptor
} from "../analysis/declarationExtractor";
import type { RslProjectAnalysis } from "../analysis/projectAnalysis";
import type { RslReferenceGraph } from "../analysis/referenceGraph";
import { describeRslGraphFile } from "../analysis/referenceGraphBuilder";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import { rangeInModule } from "../core/documentPosition";
import { newProblems } from "./changeProblems";
import { uriKey } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { cachedSignificantTokens, normalizeIdentifier } from "../lexer";

import type { RslSymbol } from "../symbols/rslSymbol";
import {
    readDeclarationsOf,
    readFullDeclarations,
    type RslCliCatalog
} from "./projectCatalog";

/**
 * Связи процедур: кого зовёт, кто зовёт, что заденет правка.
 *
 * Отвечает граф ссылок. Файлы, за которые он не отвечает (их только что
 * правили или задела чужая правка), разбираются здесь же и кладутся в него.
 */
export interface IRslRelationContext {
    catalog: RslCliCatalog;
    project: RslProjectAnalysis;
    graph: RslReferenceGraph;
    referenceIndex: ReferenceIndex;
    /** Объявление одной строкой, как у def. */
    signature(
        declaration: IRslDeclarationDescriptor,
        container?: { name: string }
    ): string;
}

/** Процедура, класс или код модуля вне процедур. */
interface IPlace {
    uri: string;
    id: string;
    parameters?: number;
}

interface IRemoved {
    file: string;
    name: string;
    was: string;
    isMethod: boolean;
    isPrivate: boolean;
}

interface ICall {
    uri: string;
    from: string;
    line: number;
    args: number;
}

/** Больше файлов заново не разбираются: быстрее построить граф. */
const COMPLETE_LIMIT = 1500;
/** Дальше цепочка вызовов не раскручивается: правка заденет «почти всё». */
const IMPACT_LIMIT = 3000;
const READ_BATCH = 64;
const CALLEES_SHOWN = 12;
/** Строк дерева вызовов: больше — уже не обзор, а выписка проекта. */
const TREE_SHOWN = 80;
const CALLERS_SHOWN = 8;
const CHANGED_CALLERS_SHOWN = 4;
const NOT_VISIBLE =
    "вызовы из ядра RS-Bank и по имени, собранному на ходу, не видны";

export class RslRelations {
    private readonly declarations = new Map<
        string, ReturnType<typeof readFullDeclarations>
    >();

    constructor(private readonly context: IRslRelationContext) {}

    /** Досчитать недостающие файлы; false — их слишком много. */
    complete(): boolean {
        const { catalog, graph, project } = this.context;
        const records = new Map(
            [...catalog.allRecords()].map(item => [item.record.uri, item])
        );
        const missing = graph.missing([...records.keys()]);

        if (missing.length > COMPLETE_LIMIT) {
            return false;
        }

        for (const uri of missing) {
            const { file, record } = records.get(uri)!;
            let source: string;

            try {
                source = decodeRslSourceText(fs.readFileSync(file));
            } catch (_error) {
                continue;
            }

            graph.put({
                ...describeRslGraphFile(uri, record),
                ...record.stamp,
                fingerprint: contentFingerprint(source),
                links: project.collectOutgoingLinks(uri, source)
            });
        }

        return true;
    }

    /** Кого зовёт и кто зовёт: добавка к тексту процедуры. */
    around(file: string, offset: number): string[] {
        const place = this.placeAt(file, offset);

        if (!place) {
            return [];
        }

        const { graph } = this.context;
        const called = new Map<string, string>();
        let known = 0;

        for (const link of graph.linksFrom(place.uri)) {
            const target = { uri: link.uri, id: link.symbolId };
            const key = keyOf(target);

            if (
                !isInside(link.from, place.id) || !isCallable(link.symbolId) ||
                key === keyOf(place) || called.has(key)
            ) {
                continue;
            }

            known++;

            if (called.size < CALLEES_SHOWN) {
                called.set(key, this.describe(target));
            }
        }

        const calls = this.callsOf([place]);
        const result: string[] = [];

        if (called.size > 0) {
            result.push(
                "зовёт процедуры проекта: " + known,
                ...[...called.values()].map(line => "  " + line)
            );

            if (known > called.size) {
                result.push("  … ещё " + (known - called.size));
            }
        }

        result.push(...this.callers(calls));

        return result;
    }

    /**
     * Дерево вызовов вниз на depth уровней: «что делает макрос X».
     *
     * Агент иначе читает процедуру, потом по одной каждую вызванную, и так
     * на каждом уровне. Здесь — подписи всех вызываемых процедур проекта
     * одним ответом; повтор не раскрывается второй раз.
     */
    tree(file: string, offset: number, depth: number): string[] {
        const root = this.placeAt(file, offset);

        if (!root) {
            return [];
        }

        const { graph } = this.context;
        const seen = new Set<string>([keyOf(root)]);
        const lines: string[] = [];
        let shown = 0;
        let cut = 0;
        const walk = (place: IPlace, level: number): void => {
            const called = new Map<string, IPlace>();

            for (const link of graph.linksFrom(place.uri)) {
                const target = { uri: link.uri, id: link.symbolId };
                const key = keyOf(target);

                if (
                    isInside(link.from, place.id) && isCallable(link.symbolId) &&
                    key !== keyOf(place)
                ) {
                    called.set(key, target);
                }
            }

            for (const [key, target] of called) {
                if (shown >= TREE_SHOWN) {
                    cut++;
                    continue;
                }

                const again = seen.has(key);

                shown++;
                seen.add(key);
                lines.push("  ".repeat(level) + this.describe(target) +
                    (again ? "  // см. выше" : ""));

                if (!again && level < depth) {
                    walk(target, level + 1);
                }
            }
        };

        walk(root, 1);

        return [
            "дерево вызовов, уровней " + depth + ": процедур проекта " +
                (seen.size - 1) + (cut > 0 ? ", не показано " + cut : ""),
            ...lines,
            ...(cut > 0 ? ["  … уменьшите tree или спросите ветку отдельно"] : [])
        ];
    }

    /** Кто зовёт: счёт, папки и первые места. */
    private callers(calls: readonly ICall[], limit = CALLERS_SHOWN): string[] {
        if (calls.length === 0) {
            return ["из проекта не зовут; " + NOT_VISIBLE];
        }

        const files = new Set(calls.map(call => uriKey(call.uri)));
        const shown = calls.slice(0, limit);

        return [
            "зовут: мест " + calls.length + " в файлах " + files.size +
                " (" + this.folders(calls) + ")",
            ...shown.map(call => "  " + this.placeText(call)),
            ...(calls.length > shown.length
                ? ["  … ещё " + (calls.length - shown.length) +
                    " — refs или rsl_usages"]
                : [])
        ];
    }

    /** Что заденет правка: вызовы напрямую и через другие процедуры. */
    impact(
        file: string,
        declaration: IRslDeclarationDescriptor,
        limit: number,
        folder?: string
    ): { summary: string[]; lines: string[] } {
        const place = this.placeAt(file, declaration.selectionStart);

        if (!place) {
            return { summary: ["объявление не найдено в файле"], lines: [] };
        }

        const prefix = folder && folder.replace(/\\/gu, "/")
            .replace(/^\.?\/+|\/+$/gu, "").toLowerCase() + "/";
        const seen = new Set([keyOf(place)]);
        const levels: Array<Array<{ call: ICall; via: IPlace }>> = [];
        let front: IPlace[] = [place];
        let capped = false;

        while (front.length > 0 && !capped) {
            const next: IPlace[] = [];
            const level: Array<{ call: ICall; via: IPlace }> = [];

            for (const target of front) {
                for (const call of this.callsOf([target])) {
                    const caller = { uri: call.uri, id: call.from };
                    const known = seen.has(keyOf(caller));

                    if (levels.length === 0 || !known) {
                        level.push({ call, via: target });
                    }

                    if (known) {
                        continue;
                    }

                    seen.add(keyOf(caller));

                    /* Код модуля сам никто по имени не зовёт. */
                    if (isCallable(caller.id)) {
                        next.push(caller);
                    }
                }
            }

            if (level.length > 0) {
                levels.push(level);
            }

            front = next;
            capped = seen.size > IMPACT_LIMIT;
        }

        const direct = (levels[0] || []).map(item => item.call);
        const indirect = levels.slice(1).flat().map(item => item.call);
        const all = [...direct, ...indirect];
        const declared = place.parameters || 0;
        const summary = [
            "напрямую: мест " + direct.length + ", процедур " +
                countPlaces(direct) + ", файлов " + countFiles(direct) +
                "; через них ещё процедур " + countPlaces(indirect) +
                ", файлов " + countFiles(indirect) +
                (levels.length > 1 ? " (цепочка до " + levels.length + ")" : "") +
                (capped ? "; цепочка прервана: задето почти всё" : "")
        ];

        if (all.length > 0) {
            summary.push("по папкам: " + this.folders(all));
        }

        if (isMacro(place.id) && direct.length > 0) {
            summary.push(
                "параметров объявлено " + declared + ", передают: " +
                countArguments(direct)
            );
        }

        summary.push(NOT_VISIBLE);

        const lines: string[] = [];
        let hidden = 0;

        levels.forEach((level, depth) => {
            const byFile = new Map<string, Array<{ call: ICall; via: IPlace }>>();

            for (const item of level) {
                const name = this.relative(item.call.uri);

                if (prefix && !name.toLowerCase().startsWith(prefix)) {
                    continue;
                }

                byFile.set(name, [...(byFile.get(name) || []), item]);
            }

            for (const [name, items] of byFile) {
                if (lines.length >= limit) {
                    hidden++;
                    continue;
                }

                lines.push("[" + (depth + 1) + "] " + name + ": " +
                    items.map(({ call, via }) => (call.line + 1) + " " +
                        this.nameOf({ uri: call.uri, id: call.from }) +
                        (depth > 0 ? " → " + this.nameOf(via) : "") +
                        (depth === 0 && isMacro(place.id) &&
                            call.args >= 0 && call.args !== declared
                            ? " (аргументов " + call.args + ")"
                            : "")
                    ).join(", "));
            }
        });

        if (hidden > 0) {
            lines.push("… ещё строк " + hidden + ": каталог или --limit");
        }

        return { summary, lines };
    }

    /* ─────────────────────────── изменённое по git ────────────────────── */

    /** Процедуры, изменённые относительно ревизии, и кто их зовёт. */
    async changes(
        revision: string
    ): Promise<{ summary: string[]; lines: string[] }> {
        const { catalog } = this.context;
        const changed = await changedFiles(catalog, revision);
        const lines: string[] = [];
        const removed: IRemoved[] = [];
        let count = 0;

        for (const { file, before } of changed) {
            const name = catalog.relative(file);
            const now = fs.existsSync(file)
                ? readFullDeclarations(file)
                : undefined;
            const old = procedures(before === undefined
                ? undefined
                : readDeclarationsOf(before));
            const current = procedures(now);

            const added: string[] = [];

            for (const [key, item] of current) {
                const was = old.get(key);

                if (was && was.text === item.text) {
                    continue;
                }

                count++;

                const title = this.context.signature(
                    item.declaration, item.container
                );
                const place = this.placeAt(file, item.declaration.selectionStart);
                const calls = place ? this.callsOf([place]) : [];
                const line = item.declaration.startLine + 1;

                /* Новую зовут лишь из своего же файла: задеть ей некого. */
                if (!was && calls.every(call =>
                    uriKey(call.uri) === uriKey(pathToFileURL(file).toString())
                )) {
                    added.push(line + " " + item.declaration.name);
                    continue;
                }

                const before = was && this.context.signature(
                    was.declaration, was.container
                );

                lines.push(
                    name + ":" + line + "  " + title + (was
                        ? before === title ? "" : "  // было: " + before
                        : "  // новая"),
                    ...this.callers(calls, CHANGED_CALLERS_SHOWN).map(text =>
                        "  " + text.replace("; " + NOT_VISIBLE, ""))
                );
            }

            if (added.length > 0) {
                lines.push(name + "  // новые, из других файлов не зовут: " +
                    added.join(", "));
            }

            for (const [key, item] of old) {
                if (!current.has(key)) {
                    count++;
                    removed.push({
                        file,
                        name: item.declaration.name,
                        isMethod: !!item.container,
                        isPrivate: ["private", "local"].includes(
                            item.declaration.visibility || ""
                        ),
                        was: this.context.signature(
                            item.declaration, item.container
                        )
                    });
                }
            }

            if (before !== undefined && now && outside(old, before) !==
                outside(current, now.source)) {
                lines.push(name + "  // изменён код вне процедур и классов");
            }
        }

        const unresolved = await this.unresolved(
            /* Кто зовёт метод, видно по типу объекта, а не по имени. */
            removed.filter(item => !item.isMethod)
        );

        const clean = new Map<string, string[]>();

        for (const item of removed) {
            const left = unresolved.get(item) || [];
            const name = catalog.relative(item.file);

            if (left.length === 0) {
                clean.set(name, [
                    ...(clean.get(name) || []),
                    item.was.replace(/\(.*/u, "") +
                        (item.isMethod ? " (метод: вызовы не проверены)" : "")
                ]);
                continue;
            }

            lines.push(
                name + "  // удалена: " + item.was,
                "  остались вызовы без объявления: " + left.length + ": " +
                    left.slice(0, CALLERS_SHOWN).join(", ") +
                    (left.length > CALLERS_SHOWN ? ", …" : "")
            );
        }

        for (const [name, items] of clean) {
            lines.push(name + "  // удалены, вызовов не осталось: " +
                items.join(", "));
        }

        const problems = newProblems(
            catalog.contextRoot,
            catalog.libraryPaths,
            changed,
            file => catalog.relative(file),
            catalog.files
        );

        return {
            summary: [
                "относительно " + revision + " изменено файлов .mac: " +
                    changed.length + ", процедур: " + count,
                ...(problems.summary ? [problems.summary] : []),
                NOT_VISIBLE
            ],
            lines: [...problems.lines, ...lines]
        };
    }

    /** Вызовы удалённых процедур, которые теперь никуда не ведут. */
    private async unresolved(
        removed: readonly IRemoved[]
    ): Promise<Map<IRemoved, string[]>> {
        const { catalog, graph, project, referenceIndex } = this.context;
        const result = new Map<IRemoved, string[]>();
        const files = new Map<string, {
            source: string;
            names: Map<string, IRemoved>;
        }>();

        for (const item of removed) {
            const uri = pathToFileURL(item.file).toString();
            const visible = item.isPrivate
                ? new Set<string>()
                : new Set<string>(graph.dependentsOf(uri));
            const name = normalizeIdentifier(item.name);

            visible.add(uriKey(uri));
            result.set(item, []);

            for (const { uri: found, source } of await referenceIndex
                .findCandidates(name, [...catalog.allRecords()]
                    .map(entry => entry.record.uri)
                    .filter(entry => visible.has(uriKey(entry))))) {
                const file = files.get(found) || { source, names: new Map() };

                file.names.set(name, item);
                files.set(found, file);
            }
        }

        for (const [uri, { source, names }] of files) {
            project.index.withTransientOpenModule(uri, source, module => {
                const tokens = cachedSignificantTokens(module.syntax.tokens);
                const add = (item: IRemoved, line: number): void => {
                    result.get(item)!.push(this.relative(uri) + ":" + (line + 1));
                };

                tokens.forEach((token, at) => {
                    const item = token.kind === "identifier" &&
                        tokens[at + 1]?.raw === "(" && tokens[at - 1]?.raw !== "."
                        ? names.get(normalizeIdentifier(token.value))
                        : undefined;

                    if (item && !project.resolver.resolveAt(
                        uri, module.symbolTree, token.start
                    )) {
                        add(item, token.line);
                    }
                });

                for (const site of collectRslCallSites(module.syntax.tokens)) {
                    const item = site.kind !== "call" && site.kind !== "method"
                        ? names.get(normalizeIdentifier(site.targetName))
                        : undefined;

                    if (item && !resolveRslStringCallSite(
                        project.index, module, site
                    )) {
                        add(item, rangeInModule(module, site.start, site.end)
                            .start.line);
                    }
                }
            });
        }

        return result;
    }

    /* ───────────────────────────────── общее ──────────────────────────── */

    private callsOf(places: readonly IPlace[]): ICall[] {
        return places.flatMap(place =>
            this.context.graph.linksTo(place.uri, place.id)
        ).sort((left, right) =>
            left.uri < right.uri ? -1 : left.uri > right.uri ? 1
                : left.line - right.line);
    }

    /** Символ по месту его имени: так же его видит и граф. */
    private placeAt(file: string, offset: number): IPlace | undefined {
        const uri = pathToFileURL(file).toString();
        const source = decodeRslSourceText(fs.readFileSync(file));
        let place: IPlace | undefined;

        this.context.project.index.withTransientOpenModule(uri, source, module => {
            const visit = (symbol: RslSymbol): void => {
                for (const child of symbol.children) {
                    if (child.selectionRange.start === offset) {
                        place = {
                            uri,
                            id: child.id,
                            parameters: child.children
                                .filter(item => item.isParameter).length
                        };
                    }

                    visit(child);
                }
            };

            visit(module.symbolTree);
        });

        return place;
    }

    private placeText(call: ICall): string {
        return this.relative(call.uri) + ":" + (call.line + 1) + "  " +
            this.nameOf({ uri: call.uri, id: call.from }) +
            (call.args >= 0 ? " (аргументов " + call.args + ")" : "");
    }

    /** Объявление строкой с параметрами; не нашлось — хотя бы имя. */
    private describe(place: IPlace): string {
        const found = this.declarationOf(place);

        return this.relative(place.uri) + (found
            ? ":" + (found.declaration.startLine + 1) + "  " +
                this.context.signature(found.declaration, found.container)
            : "  " + this.nameOf(place));
    }

    private nameOf(place: IPlace): string {
        const names = namesOf(place.id);

        if (names.length === 0) {
            return "(код модуля)";
        }

        const found = this.declarationOf(place);

        return found
            ? (found.container ? found.container.name + "." : "") +
                found.declaration.name
            : names.join(".");
    }

    private declarationOf(place: IPlace): {
        declaration: IRslDeclarationDescriptor;
        container?: { name: string };
    } | undefined {
        const file = fileURLToPath(place.uri);

        if (!this.declarations.has(file)) {
            this.declarations.set(file, readFullDeclarations(file));
        }

        const record = this.declarations.get(file);
        const names = namesOf(place.id);
        let items = record?.declarations || [];
        let container: IRslDeclarationDescriptor | undefined;

        for (let at = 0; at < names.length; at++) {
            const found = items.find(item =>
                normalizeIdentifier(item.name) === names[at]);

            if (!found) {
                return undefined;
            }

            if (at === names.length - 1) {
                return { declaration: found, container };
            }

            container = found;
            items = found.children;
        }

        return undefined;
    }

    private folders(calls: readonly ICall[]): string {
        const counts = new Map<string, number>();

        for (const call of calls) {
            const name = this.relative(call.uri);
            const folder = name.includes("/") ? name.split("/")[0] : ".";

            counts.set(folder, (counts.get(folder) || 0) + 1);
        }

        return [...counts].sort((left, right) => right[1] - left[1])
            .map(([folder, count]) => folder + " " + count).join(", ");
    }

    private relative(uri: string): string {
        return this.context.catalog.relative(fileURLToPath(uri));
    }
}

/* ────────────────────────────── идентификаторы ────────────────────────── */

const keyOf = (place: IPlace): string => uriKey(place.uri) + "\n" + place.id;

/** Макрос, метод или класс: см. виды в rslSymbol (3, 2, 7). */
const isCallable = (id: string): boolean => /\/[237]:[^/]*$/u.test(id);
const isMacro = (id: string): boolean => /\/[23]:[^/]*$/u.test(id);
const isInside = (id: string, owner: string): boolean =>
    id === owner || id.startsWith(owner + "/");

/** Имена из id символа: module/7:класс/2:метод. */
function namesOf(id: string): string[] {
    return id.split("/").slice(1).map(part => part
        .slice(part.indexOf(":") + 1)
        .replace(/#\d+$/u, ""));
}

const countFiles = (calls: readonly ICall[]): number =>
    new Set(calls.map(call => uriKey(call.uri))).size;
const countPlaces = (calls: readonly ICall[]): number =>
    new Set(calls.map(call => keyOf({ uri: call.uri, id: call.from }))).size;

function countArguments(calls: readonly ICall[]): string {
    const counts = new Map<number, number>();

    for (const call of calls) {
        counts.set(call.args, (counts.get(call.args) || 0) + 1);
    }

    return [...counts].sort((left, right) => right[1] - left[1])
        .map(([args, count]) => (args < 0 ? "имя без скобок" : args) +
            " — мест " + count)
        .join(", ");
}

/* ──────────────────────────── прежнее содержимое ──────────────────────── */

interface IProcedure {
    declaration: IRslDeclarationDescriptor;
    container?: { name: string };
    text: string;
}

/** Процедуры файла по имени, с текстом: по нему видно, изменилась ли. */
function procedures(
    full: ReturnType<typeof readDeclarationsOf>
): Map<string, IProcedure> {
    const result = new Map<string, IProcedure>();
    const add = (
        declaration: IRslDeclarationDescriptor,
        container?: IRslDeclarationDescriptor
    ): void => {
        const name = (container ? container.name + "." : "") + declaration.name;
        let key = name.toLowerCase();

        while (result.has(key)) {
            key += "'";
        }

        result.set(key, {
            declaration,
            container,
            text: full!.source.slice(declaration.start, declaration.end)
                .replace(/\r\n/gu, "\n")
        });
    };

    for (const item of full?.declarations || []) {
        if (item.kind === "macro") {
            add(item);
        } else if (item.kind === "class") {
            for (const member of item.children) {
                if (member.kind === "macro") {
                    add(member, item);
                }
            }
        }
    }

    return result;
}

/** Текст файла без процедур и пустых мест. */
function outside(
    items: ReadonlyMap<string, IProcedure>,
    source: string
): string {
    let result = "";
    let at = 0;

    for (const { declaration } of [...items.values()].sort((left, right) =>
        left.declaration.start - right.declaration.start)) {
        result += source.slice(at, Math.max(at, declaration.start));
        at = Math.max(at, declaration.end);
    }

    return (result + source.slice(at)).replace(/\s+/gu, "");
}

interface IChangedFile {
    file: string;
    /** Содержимое в ревизии; undefined — файла там не было. */
    before?: string;
}

/**
 * Чем файлы проекта отличаются от ревизии.
 *
 * Не `git diff`: он обходит весь рабочий каталог, и на рабочем проекте это
 * от 7 до 30 секунд. Хэши ревизии git отдаёт сразу, хэши неизменённых файлов
 * помнит индекс, а остальные сравниваются по тексту — концы строк не
 * считаются, как и у git с autocrlf.
 */
async function changedFiles(
    catalog: RslCliCatalog,
    revision: string
): Promise<IChangedFile[]> {
    /* Ревизия приходит снаружи: параметром git она стать не должна. */
    if (!/^[\w./@{}~^-]+$/u.test(revision) || revision.startsWith("-")) {
        throw new Error("неверная ревизия git: " + revision);
    }

    const root = catalog.contextRoot;
    const git = new GitObjects(root);

    try {
        return await compareWith(catalog, await macFilesOf(git, root, revision), git);
    } finally {
        git.close();
    }
}

async function compareWith(
    catalog: RslCliCatalog,
    tree: Map<string, { name: string; blob: string }>,
    git: GitObjects
): Promise<IChangedFile[]> {
    const result: IChangedFile[] = [];
    const unknown: Array<{ file: string; blob: string }> = [];
    const doubtful: Array<{ file: string; blob: string }> = [];

    for (const { file, record } of catalog.allRecords()) {
        const name = catalog.relative(file).toLowerCase();
        const old = tree.get(name);

        tree.delete(name);

        if (!old) {
            result.push({ file });
        } else if (old.blob !== record.blob) {
            unknown.push({ file, blob: old.blob });
        }
    }

    /*
     * Хэша git в индексе нет, если git не успел ответить при его построении.
     * Посчитать его самим дешевле, чем просить у git прежнее содержимое.
     */
    for (let at = 0; at < unknown.length; at += READ_BATCH) {
        await Promise.all(unknown.slice(at, at + READ_BATCH).map(async item => {
            const bytes = await fs.promises.readFile(item.file)
                .catch(() => undefined);

            if (!bytes || !gitHashes(bytes).includes(item.blob)) {
                doubtful.push(item);
            }
        }));
    }

    for (const { name, blob } of tree.values()) {
        doubtful.push({ file: path.join(catalog.contextRoot, name), blob });
    }

    const before = (await git.read(doubtful.map(item => item.blob)))
        .map(item => item && decodeRslSourceText(item.content));
    const unified = (text: string): string => text.replace(/\r\n/gu, "\n");

    doubtful.forEach(({ file }, at) => {
        const old = before[at];
        const now = fs.existsSync(file)
            ? decodeRslSourceText(fs.readFileSync(file))
            : undefined;

        if (old !== undefined &&
            (now === undefined || unified(now) !== unified(old))) {
            result.push({ file, before: old });
        }
    });

    return result.sort((left, right) => left.file < right.file ? -1 : 1);
}

/** Хэш содержимого как его считает git: как есть и с LF (autocrlf). */
function gitHashes(bytes: Buffer): string[] {
    const hash = (content: Buffer): string => createHash("sha1")
        .update("blob " + content.length + "\0").update(content).digest("hex");
    const unified = bytes.includes("\r\n")
        ? Buffer.from(bytes.toString("latin1").replace(/\r\n/gu, "\n"), "latin1")
        : undefined;

    return unified ? [hash(bytes), hash(unified)] : [hash(bytes)];
}

/** Файлы .mac ревизии под корнем проекта: путь от него и хэш. */
async function macFilesOf(
    git: GitObjects,
    root: string,
    revision: string
): Promise<Map<string, { name: string; blob: string }>> {
    const result = new Map<string, { name: string; blob: string }>();
    let folders = [{
        name: "", hash: revision + "^{tree}:" + prefixInRepository(root)
    }];

    while (folders.length > 0) {
        const trees = await git.read(folders.map(item => item.hash));
        const inner: typeof folders = [];

        for (let at = 0; at < folders.length; at++) {
            const tree = trees[at];

            if (!tree || tree.type !== "tree") {
                throw new Error("git: нет ревизии " + revision);
            }

            for (const entry of treeEntries(tree.content)) {
                const name = folders[at].name + entry.name;

                if (entry.folder) {
                    inner.push({ name: name + "/", hash: entry.hash });
                } else if (/\.mac$/iu.test(name)) {
                    result.set(name.toLowerCase(), { name, blob: entry.hash });
                }
            }
        }

        folders = inner;
    }

    return result;
}

/** Путь проекта внутри репозитория: он бывает и его подкаталогом. */
function prefixInRepository(root: string): string {
    for (let at = root; ; at = path.dirname(at)) {
        if (fs.existsSync(path.join(at, ".git"))) {
            return path.relative(at, root).replace(/\\/gu, "/");
        }

        if (path.dirname(at) === at) {
            throw new Error("проект не в репозитории git");
        }
    }
}

/** Записи дерева git: «режим имя», ноль, 20 байт хэша. */
function* treeEntries(
    content: Buffer
): Iterable<{ name: string; hash: string; folder: boolean }> {
    for (let at = 0; at < content.length;) {
        const end = content.indexOf(0, at);
        const [mode] = content.toString("latin1", at, end).split(" ", 1);

        yield {
            name: content.toString("utf8", at + mode.length + 1, end),
            hash: content.toString("hex", end + 1, end + 21),
            folder: mode === "40000"
        };
        at = end + 21;
    }
}

interface IGitObject {
    type: string;
    content: Buffer;
}

/**
 * Объекты git одним процессом на весь запрос.
 *
 * Запуск любой команды git под антивирусом занимает на рабочей машине от
 * полутора до восьми секунд, поэтому и дерево ревизии, и прежнее содержимое
 * файлов читает один `git cat-file --batch`.
 */
class GitObjects {
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly waiting: Array<{
        resolve(value: IGitObject | undefined): void;
        reject(error: Error): void;
    }> = [];
    private chunks: Buffer[] = [];
    private size = 0;
    private wanted = 0;
    private errors = "";

    constructor(root: string) {
        this.child = spawn("git", ["cat-file", "--batch"], {
            cwd: root, windowsHide: true
        });
        this.child.on("error", (error: NodeJS.ErrnoException) => this.fail(
            error.code === "ENOENT"
                ? "git не найден: что изменено, узнать не из чего — нужен git " +
                    "в PATH. Остальные запросы работают без него"
                : "git: " + error.message
        ));
        this.child.on("close", () => this.fail("git: " + (this.errors.trim() ||
            "ответ оборван")));
        this.child.stderr.on("data", (chunk: Buffer) => {
            this.errors += chunk.toString("utf8");
        });
        this.child.stdin.on("error", () => undefined);
        this.child.stdout.on("data", (chunk: Buffer) => {
            this.chunks.push(chunk);
            this.size += chunk.length;

            if (this.size >= this.wanted) {
                this.receive();
            }
        });
    }

    read(names: readonly string[]): Promise<Array<IGitObject | undefined>> {
        const answers = names.map(() =>
            new Promise<IGitObject | undefined>((resolve, reject) =>
                this.waiting.push({ resolve, reject })));

        if (names.length > 0) {
            this.child.stdin.write(names.join("\n") + "\n");
        }

        return Promise.all(answers);
    }

    close(): void {
        this.child.stdin.end();
    }

    private receive(): void {
        const data = this.chunks.length === 1
            ? this.chunks[0]
            : Buffer.concat(this.chunks);
        let at = 0;

        this.wanted = 0;

        while (this.waiting.length > 0) {
            const end = data.indexOf(10, at);

            if (end < 0) {
                break;
            }

            const found = /^[0-9a-f]+ (\w+) (\d+)$/u.exec(
                data.toString("utf8", at, end)
            );
            const last = end + 1 + Number(found?.[2] || 0);

            if (found && data.length <= last) {
                this.wanted = last - at + 1;
                break;
            }

            this.waiting.shift()!.resolve(found ? {
                type: found[1], content: data.subarray(end + 1, last)
            } : undefined);
            at = found ? last + 1 : end + 1;
        }

        this.chunks = [data.subarray(at)];
        this.size = data.length - at;
    }

    private fail(message: string): void {
        this.waiting.splice(0)
            .forEach(item => item.reject(new Error(message)));
    }
}
