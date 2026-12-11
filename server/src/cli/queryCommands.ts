import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import type { IRslDeclarationDescriptor } from "../analysis/declarationExtractor";
import { decodeRslSourceText } from "../core/textDecoding";
import {
    readRslGitHead,
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable,
    writeRslIndexManifest,
    normalizeRslProjectRoot
} from "../core/indexDirectory";
import { readRslProjectSettings } from "../core/projectSettingsFile";
import { canonicalRslRoot } from "../core/rslFiles";
import { RslCatalogStore } from "../indexing/catalogStore";
import { readRslGitSnapshot } from "../indexing/gitSnapshot";
import { normalizeIdentifier } from "../lexer";
import { resolveExtensionFile } from "../paths";
import { RSL_CHECK_EXIT, type IRslCheckOutput } from "./cliOutput";

/*
 * Анализ, поиск ссылок и каталог платформы грузятся, только когда нужны.
 *
 * Вместе с движком диагностики они стоили каждому запуску около полусекунды
 * — больше, чем сам ответ на def по готовому индексу.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const lazy = {
    analysis: () => require("../analysis/projectAnalysis") as
        typeof import("../analysis/projectAnalysis"),
    referenceIndex: () => require("../analysis/referenceIndex") as
        typeof import("../analysis/referenceIndex"),
    referenceShards: () => require("../analysis/referenceShards") as
        typeof import("../analysis/referenceShards"),
    platform: () => require("../builtins/platformModuleCatalog") as
        typeof import("../builtins/platformModuleCatalog")
};
/* eslint-enable @typescript-eslint/no-require-imports */
import {
    readCatalogRecord,
    readFullDeclarations,
    RslCliCatalog
} from "./projectCatalog";

/**
 * Команды запросов: def, symbols, outline, imports, hierarchy, refs, index.
 *
 * Отвечают агенту и человеку по индексу, который строит сервер: одна
 * строка на результат, `путь:строка  сигнатура`, или JSON Lines. Ответ на
 * вопрос «где объявлен X» — несколько строк вместо вывода grep по всему
 * проекту.
 *
 * Индекс ищется там же, где его пишет сервер (core/indexDirectory). Нет
 * индекса — состав читается из файлов, и в stderr об этом предупреждение:
 * ответ тот же, но дольше. `rsl-plus index build` строит его заранее.
 */

export const RSL_QUERY_COMMANDS = [
    "def",
    "symbols",
    "outline",
    "imports",
    "hierarchy",
    "refs",
    "index"
] as const;

export const RSL_QUERY_USAGE = [
    "  rsl-plus def <имя> [--kind macro|class|var] [--in <файл>]",
    "  rsl-plus symbols <подстрока> [--limit N]",
    "  rsl-plus outline <файл.mac>",
    "  rsl-plus imports <файл.mac> [--closure] [--reverse]",
    "  rsl-plus hierarchy <Класс> [--up|--down]",
    "  rsl-plus refs <имя> [--in <файл>]",
    "  rsl-plus index status|build|clean",
    "",
    "  Общие параметры: --context <корень проекта> (по умолчанию — ближайший",
    "  каталог с rsl-plus.json, иначе корень git, иначе текущий);",
    "  --format text|jsonl; --library <каталог>; --index-dir <каталог>."
];

/** Сколько файлов без индекса читать молча: дальше — предупреждение. */
const SILENT_UNINDEXED = 50;

interface IQueryArguments {
    command: string;
    positional: string[];
    contextRoot: string;
    format: "text" | "jsonl";
    libraryPaths: string[];
    indexDirectory?: string;
    kind?: "macro" | "class" | "variable";
    inFile?: string;
    closure: boolean;
    reverse: boolean;
    up: boolean;
    down: boolean;
    limit: number;
}

/** Строка ответа: путь, строка (с 1), что там. */
interface IQueryLine {
    file: string;
    line: number;
    character?: number;
    kind?: string;
    name?: string;
    container?: string;
    text: string;
    depth?: number;
    note?: string;
}

class QueryError extends Error {
    constructor(message: string, readonly code: number = RSL_CHECK_EXIT.badArguments) {
        super(message);
    }
}

export async function runRslQuery(
    command: string,
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput
): Promise<number> {
    let args: IQueryArguments;

    if (argv.includes("--help") || argv.includes("-h")) {
        output.stderr(["rsl-plus — запросы к проекту RSL", "", ...RSL_QUERY_USAGE]
            .join("\n"));

        return RSL_CHECK_EXIT.ok;
    }

    try {
        args = parseArguments(command, argv, cwd);
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + messageOf(error));

        return RSL_CHECK_EXIT.badArguments;
    }

    const indexDirectory = resolveRslIndexDirectory(
        args.contextRoot,
        args.indexDirectory
    );

    try {
        if (command === "index") {
            return await runIndexCommand(args, indexDirectory, output);
        }

        const catalog = new RslCliCatalog({
            contextRoot: args.contextRoot,
            indexDirectory,
            libraryPaths: args.libraryPaths
        });
        /* Счёт грузит индекс: только там, где он и так нужен. */
        const unindexed = needsWholeProject(args) ? catalog.unindexedCount : 0;

        if (unindexed > SILENT_UNINDEXED) {
            output.stderr(
                catalog.indexed
                    ? "rsl-plus: в индексе нет " + unindexed +
                        " файлов, они читаются сейчас"
                    : "rsl-plus: индекса нет (" + indexDirectory + "), " +
                        "читается весь проект: " + unindexed + " файлов. " +
                        "Построить заранее: rsl-plus index build"
            );
        }

        const lines = await answer(args, catalog);

        for (const line of lines) {
            output.stdout(format(line, args.format));
        }

        /* Подсказка — в stderr: stdout остаётся чистым для разбора. */
        if (command === "def" && lines.length === 0 && !args.inFile) {
            output.stderr(
                "rsl-plus def: среди объявлений, видимых через Import, нет. " +
                "Private и local ищутся в файле вызова: def " +
                args.positional[0] + " --in <файл>"
            );
        }

        if (catalog.refreshed > 0) {
            output.stderr(
                "rsl-plus: устаревших записей индекса пересчитано: " +
                catalog.refreshed
            );
        }

        return RSL_CHECK_EXIT.ok;
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + messageOf(error));

        return error instanceof QueryError
            ? error.code
            : RSL_CHECK_EXIT.internalFailure;
    }
}

/** Команды, которым нужен состав всего проекта, а не одного файла. */
function needsWholeProject(args: IQueryArguments): boolean {
    if (args.command === "outline") {
        return false;
    }

    if (args.command === "imports") {
        return args.reverse;
    }

    return !(args.command === "def" && args.inFile);
}

async function answer(
    args: IQueryArguments,
    catalog: RslCliCatalog
): Promise<IQueryLine[]> {
    switch (args.command) {
        case "def":
            return definitions(args, catalog, requireName(args, "имя"));
        case "symbols":
            return symbols(args, catalog, requireName(args, "подстрока"));
        case "outline":
            return outline(catalog, requireFile(args, catalog));
        case "imports":
            return imports(args, catalog, requireFile(args, catalog));
        case "hierarchy":
            return hierarchy(args, catalog, requireName(args, "имя класса"));
        case "refs":
            return references(args, catalog, requireName(args, "имя"));
        default:
            throw new QueryError("неизвестная команда");
    }
}

/* ─────────────────────────────── def, symbols ─────────────────────────── */

interface IFoundDeclaration {
    file: string;
    declaration: IRslDeclarationDescriptor;
    container?: IRslDeclarationDescriptor;
}

/**
 * Объявления, видимые снаружи файла: верхний уровень и члены классов.
 *
 * Локальные переменные макросов агенту по имени не нужны: их не
 * импортируют, и `def` по ним дал бы шум из каждого второго файла.
 */
function* publicDeclarations(
    file: string,
    declarations: readonly IRslDeclarationDescriptor[]
): Iterable<IFoundDeclaration> {
    for (const declaration of declarations) {
        yield { file, declaration };

        if (declaration.kind !== "class") {
            continue;
        }

        for (const member of declaration.children) {
            if (!member.isParameter) {
                yield { file, declaration: member, container: declaration };
            }
        }
    }
}

function definitions(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IQueryLine[] {
    const wanted = normalizeIdentifier(name);
    const scope = args.inFile
        ? visibleFiles(catalog, resolveFile(args.inFile, args, catalog))
        : catalog.files;
    const found: IQueryLine[] = [];
    const matchesName = (declaration: IRslDeclarationDescriptor): boolean =>
        normalizeIdentifier(declaration.name) === wanted &&
        (!args.kind || declaration.kind === args.kind);

    /*
     * Private и local самого файла: в индексе их нет, а из этого файла они
     * видны первыми — раньше одноимённых из Import.
     */
    if (args.inFile) {
        const own = scope[0];
        const full = readFullDeclarations(own);

        for (const item of publicDeclarations(own, full?.declarations || [])) {
            if (item.declaration.visibility !== "public" && matchesName(item.declaration)) {
                found.push(declarationLine(catalog, item));
            }
        }
    }

    for (const file of scope) {
        /* Файлы по Import читаются свежими: индекс им не нужен. */
        const record = catalog.record(file, !!args.inFile);

        if (!record) {
            continue;
        }

        const matches = [...publicDeclarations(file, record.declarations)]
            .filter(item =>
                normalizeIdentifier(item.declaration.name) === wanted &&
                (!args.kind || item.declaration.kind === args.kind)
            );

        if (matches.length === 0) {
            continue;
        }

        /* Файл в ответе: запись сверяется с диском, строки обязаны быть верны. */
        const fresh = catalog.record(file, true);

        if (!fresh) {
            continue;
        }

        for (const item of publicDeclarations(file, fresh.declarations)) {
            if (
                normalizeIdentifier(item.declaration.name) === wanted &&
                (!args.kind || item.declaration.kind === args.kind)
            ) {
                found.push(declarationLine(catalog, item));
            }
        }
    }

    return found;
}

function symbols(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    query: string
): IQueryLine[] {
    const wanted = normalizeIdentifier(query);
    const matches: Array<{ rank: number; item: IFoundDeclaration }> = [];

    for (const { file, record } of catalog.allRecords()) {
        for (const item of publicDeclarations(file, record.declarations)) {
            const name = normalizeIdentifier(item.declaration.name);
            const at = name.indexOf(wanted);

            if (at < 0 || (args.kind && item.declaration.kind !== args.kind)) {
                continue;
            }

            matches.push({
                rank: name === wanted ? 0 : at === 0 ? 1 : 2,
                item
            });
        }
    }

    matches.sort((left, right) =>
        left.rank - right.rank ||
        left.item.declaration.name.localeCompare(right.item.declaration.name) ||
        left.item.file.localeCompare(right.item.file)
    );

    const lines: IQueryLine[] = [];
    const verified = new Map<string, IFoundDeclaration[]>();

    for (const { item } of matches) {
        if (lines.length >= args.limit) {
            break;
        }

        /* Строки в ответе — по сверенной записи: см. definitions. */
        let fresh = verified.get(item.file);

        if (!fresh) {
            const record = catalog.record(item.file, true);

            fresh = record
                ? [...publicDeclarations(item.file, record.declarations)]
                : [];
            verified.set(item.file, fresh);
        }

        const same = fresh.find(candidate =>
            candidate.declaration.name === item.declaration.name &&
            candidate.declaration.kind === item.declaration.kind &&
            candidate.container?.name === item.container?.name
        );

        if (same) {
            lines.push(declarationLine(catalog, same));
        }
    }

    if (matches.length > lines.length && lines.length >= args.limit) {
        lines.push({
            file: "",
            line: 0,
            text: "… ещё " + (matches.length - lines.length) +
                " (--limit N)",
            note: "truncated"
        });
    }

    return lines;
}

/* ─────────────────────────────────── outline ──────────────────────────── */

function outline(catalog: RslCliCatalog, file: string): IQueryLine[] {
    const full = readFullDeclarations(file);

    if (!full) {
        throw new QueryError("файл не прочитан: " + file, RSL_CHECK_EXIT.unreadableFile);
    }

    const lines: IQueryLine[] = [];
    const walk = (
        declarations: readonly IRslDeclarationDescriptor[],
        depth: number,
        container?: IRslDeclarationDescriptor
    ): void => {
        for (const declaration of declarations) {
            if (declaration.isParameter) {
                continue;
            }

            lines.push({
                ...declarationLine(catalog, { file, declaration, container }),
                depth
            });
            walk(declaration.children, depth + 1, declaration);
        }
    };

    walk(full.declarations, 0);

    return lines;
}

/* ─────────────────────────────────── imports ──────────────────────────── */

function imports(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryLine[] {
    return args.reverse
        ? importers(args, catalog, file)
        : importedBy(args, catalog, file);
}

/** Что импортирует файл; с --closure — всё, до чего доходит Import. */
function importedBy(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryLine[] {
    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        const record = catalog.record(current.file, true);

        for (const name of record?.imports || []) {
            const targets = catalog.resolveModule(name);
            const base = {
                line: 0,
                name,
                depth: current.depth,
                container: current.depth > 0
                    ? catalog.relative(current.file)
                    : undefined
            };

            if (targets.length === 0) {
                const platform = platformModules().knowsModule(name);

                lines.push({
                    ...base,
                    file: "",
                    text: name + (platform
                        ? "  (модуль платформы)"
                        : "  (не найден в проекте и библиотеках)"),
                    note: platform ? "platform" : "unresolved"
                });
                continue;
            }

            if (targets.length > 1) {
                lines.push({
                    ...base,
                    file: catalog.relative(targets[0]),
                    text: name + "  (неоднозначно: " +
                        targets.map(target => catalog.relative(target)).join(", ") +
                        ")",
                    note: "ambiguous"
                });
                continue;
            }

            const target = targets[0];
            const seen = visited.has(key(target));

            if (!args.closure || !seen) {
                lines.push({
                    ...base,
                    file: catalog.relative(target),
                    text: name
                });
            }

            if (args.closure && !seen) {
                visited.add(key(target));
                queue.push({ file: target, depth: current.depth + 1 });
            }
        }

        if (!args.closure) {
            break;
        }
    }

    return lines;
}

/** Кто импортирует файл; с --closure — и кто импортирует тех. */
function importers(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryLine[] {
    const byModule = new Map<string, string[]>();

    for (const { file: source, record } of catalog.allRecords()) {
        for (const name of record.imports) {
            const module = normalizeIdentifier(name.replace(/\.mac$/iu, ""));
            const list = byModule.get(module) || [];

            list.push(source);
            byModule.set(module, list);
        }
    }

    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        /*
         * Import идёт по имени, и у одноимённых файлов в разных каталогах
         * импортёры общие. Неоднозначное имя честно отдаёт всех.
         */
        const resolved = catalog.resolveModule(catalog.moduleName(current.file));

        if (!resolved.some(target => key(target) === key(current.file))) {
            continue;
        }

        for (const source of byModule.get(catalog.moduleName(current.file)) || []) {
            if (visited.has(key(source))) {
                continue;
            }

            visited.add(key(source));
            lines.push({
                file: catalog.relative(source),
                line: 0,
                depth: current.depth,
                text: "Import " + path.basename(current.file, path.extname(current.file))
            });

            if (args.closure) {
                queue.push({ file: source, depth: current.depth + 1 });
            }
        }

        if (!args.closure) {
            break;
        }
    }

    return lines.sort((left, right) =>
        (left.depth || 0) - (right.depth || 0) ||
        left.file.localeCompare(right.file)
    );
}

let platformCatalog: import("../builtins/platformModuleCatalog").PlatformModuleCatalog |
    undefined;

/** Каталог модулей платформы: только перечень, без состава модулей. */
function platformModules(): import("../builtins/platformModuleCatalog").PlatformModuleCatalog {
    if (!platformCatalog) {
        platformCatalog = new (lazy.platform().PlatformModuleCatalog)({
            log: () => undefined
        });
        platformCatalog.ensureModulesSync([]);
    }

    return platformCatalog;
}

/** Файл и всё, что он импортирует: где ищет имена код этого файла. */
function visibleFiles(catalog: RslCliCatalog, file: string): string[] {
    const result = [file];
    const visited = new Set<string>([key(file)]);

    for (let at = 0; at < result.length; at++) {
        const record = catalog.record(result[at], true);

        for (const name of record?.imports || []) {
            for (const target of catalog.resolveModule(name)) {
                if (!visited.has(key(target))) {
                    visited.add(key(target));
                    result.push(target);
                }
            }
        }
    }

    return result;
}

/* ────────────────────────────────── hierarchy ─────────────────────────── */

function hierarchy(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IQueryLine[] {
    const classes: IFoundDeclaration[] = [];

    for (const { file, record } of catalog.allRecords()) {
        for (const declaration of record.declarations) {
            if (declaration.kind === "class") {
                classes.push({ file, declaration });
            }
        }
    }

    const wanted = normalizeIdentifier(name);
    const roots = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === wanted
    );

    if (roots.length === 0) {
        throw new QueryError("класс не найден: " + name, 1);
    }

    const both = !args.up && !args.down;
    const lines: IQueryLine[] = [];

    for (const root of roots) {
        if (args.up || both) {
            /* Предки: от ближайшего к дальнему, со знаком глубины. */
            const chain: IFoundDeclaration[] = [];
            const seen = new Set<string>([wanted]);
            let current = root;

            while (current.declaration.baseClassName) {
                const base = normalizeIdentifier(current.declaration.baseClassName);

                if (seen.has(base)) {
                    break;
                }

                seen.add(base);
                const next = pickClass(catalog, classes, base, current.file);

                if (!next) {
                    chain.push({
                        file: "",
                        declaration: {
                            ...current.declaration,
                            name: current.declaration.baseClassName,
                            baseClassName: undefined
                        }
                    });
                    break;
                }

                chain.push(next);
                current = next;
            }

            chain.reverse().forEach((item, index) => lines.push({
                ...(item.file
                    ? declarationLine(catalog, item)
                    : {
                        file: "",
                        line: 0,
                        text: "class " + item.declaration.name +
                            "  (не найден в проекте)"
                    }),
                depth: index,
                note: "ancestor"
            }));
        }

        const rootDepth = lines.filter(line => line.note === "ancestor").length;

        lines.push({
            ...declarationLine(catalog, root),
            depth: rootDepth,
            note: "self"
        });

        if (args.down || both) {
            const descend = (parent: string, depth: number, seen: Set<string>): void => {
                for (const item of classes) {
                    const base = item.declaration.baseClassName;

                    if (!base || normalizeIdentifier(base) !== parent) {
                        continue;
                    }

                    const own = normalizeIdentifier(item.declaration.name);

                    if (seen.has(own)) {
                        continue;
                    }

                    lines.push({
                        ...declarationLine(catalog, item),
                        depth,
                        note: "descendant"
                    });
                    descend(own, depth + 1, new Set([...seen, own]));
                }
            };

            descend(wanted, rootDepth + 1, new Set([wanted]));
        }
    }

    return lines;
}

/** Класс по имени: сперва среди видимых из файла, затем любой. */
function pickClass(
    catalog: RslCliCatalog,
    classes: readonly IFoundDeclaration[],
    name: string,
    fromFile: string
): IFoundDeclaration | undefined {
    const candidates = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === name
    );

    if (candidates.length <= 1) {
        return candidates[0];
    }

    const visible = new Set(visibleFiles(catalog, fromFile).map(key));

    return candidates.find(item => visible.has(key(item.file))) ||
        candidates[0];
}

/* ──────────────────────────────────── refs ────────────────────────────── */

async function references(
    args: IQueryArguments,
    catalog: RslCliCatalog,
    name: string
): Promise<IQueryLine[]> {
    const targets = definitions(args, catalog, name)
        .filter(line => !!line.file);

    if (targets.length === 0) {
        throw new QueryError("объявление не найдено: " + name, 1);
    }

    if (targets.length > 1) {
        throw new QueryError(
            "имя объявлено в нескольких местах, уточните --in <файл>:\n" +
            targets.map(line => "  " + line.file + ":" + line.line + "  " + line.text)
                .join("\n")
        );
    }

    const target = targets[0];
    const absolute = path.resolve(catalog.contextRoot, target.file);
    const record = catalog.record(absolute, true);
    const declaration = record &&
        [...publicDeclarations(absolute, record.declarations)]
            .map(item => item.declaration)
            .find(item =>
                item.startLine + 1 === target.line &&
                normalizeIdentifier(item.name) === normalizeIdentifier(name)
            );

    if (!declaration) {
        throw new QueryError("объявление не найдено: " + name, 1);
    }

    const indexDirectory = resolveRslIndexDirectory(
        catalog.contextRoot,
        args.indexDirectory
    );
    const lock = new RslIndexWriterLock(indexDirectory);
    /*
     * Писать в индекс только если он свободен: работающий сервер — владелец.
     * Без блокировки найденное просто не запоминается.
     */
    const writable = fs.existsSync(indexDirectory) && lock.acquire();

    setRslIndexWritable(writable);

    try {
        const referenceIndex = new (lazy.referenceIndex().ReferenceIndex)();
        const shards = new (lazy.referenceShards().RslReferenceShardStore)();

        referenceIndex.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceIndex)
        );
        shards.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceShards)
        );

        const analysis = new (lazy.analysis().RslProjectAnalysis)({
            contextRoot: catalog.contextRoot,
            libraryPaths: args.libraryPaths
        });

        analysis.prepare();
        analysis.loadCatalog(
            [...catalog.allRecords()].map(item => item.record)
        );

        const locations = await analysis.findReferences(
            absolute,
            declaration.selectionStart,
            referenceIndex,
            shards
        );

        if (writable) {
            await Promise.allSettled([referenceIndex.flush(), shards.flush()]);
        }

        const texts = new Map<string, string[]>();

        return locations.map(location => {
            const file = fileURLToPath(location.uri);
            let lines = texts.get(file);

            if (!lines) {
                lines = decodeRslSourceText(fs.readFileSync(file)).split(/\r?\n/u);
                texts.set(file, lines);
            }

            return {
                file: catalog.relative(file),
                line: location.range.start.line + 1,
                character: location.range.start.character + 1,
                name: declaration.name,
                text: (lines[location.range.start.line] || "").trim()
            };
        });
    } finally {
        lock.release();
        setRslIndexWritable(true);
    }
}

/* ──────────────────────────────────── index ───────────────────────────── */

async function runIndexCommand(
    args: IQueryArguments,
    indexDirectory: string,
    output: IRslCheckOutput
): Promise<number> {
    const action = args.positional[0] || "status";

    if (action === "status") {
        const catalog = new RslCliCatalog({
            contextRoot: args.contextRoot,
            indexDirectory,
            libraryPaths: args.libraryPaths
        });
        const lock = new RslIndexWriterLock(indexDirectory);
        const owner = fs.existsSync(lock.path) ? lock.owner() : {};
        const status = {
            directory: indexDirectory,
            exists: fs.existsSync(indexDirectory),
            root: catalog.manifest?.root,
            pluginVersion: catalog.manifest?.pluginVersion,
            gitHead: catalog.manifest?.gitHead,
            currentGitHead: readRslGitHead(args.contextRoot),
            verifiedAt: catalog.manifest?.verifiedAt,
            projectFiles: catalog.files.length,
            indexedFiles: catalog.fromIndex,
            writerPid: owner.pid,
            sizeMB: Math.round(directorySize(indexDirectory) / 104857.6) / 10
        };

        if (args.format === "jsonl") {
            output.stdout(JSON.stringify(status));
        } else {
            for (const [name, value] of Object.entries(status)) {
                if (value !== undefined) {
                    output.stdout(name + ": " + value);
                }
            }
        }

        return RSL_CHECK_EXIT.ok;
    }

    const lock = new RslIndexWriterLock(indexDirectory);

    if (!lock.acquire()) {
        output.stderr(
            "rsl-plus index " + action + ": индекс занят процессом " +
            lock.owner().pid + " (сервер редактора?). Закройте его или " +
            "подождите"
        );

        return 1;
    }

    try {
        if (action === "clean") {
            lock.release();
            fs.rmSync(indexDirectory, { recursive: true, force: true });
            output.stderr("rsl-plus: индекс удалён: " + indexDirectory);

            return RSL_CHECK_EXIT.ok;
        }

        if (action !== "build") {
            throw new QueryError("ожидается status, build или clean");
        }

        return await buildIndex(args, indexDirectory, output);
    } catch (error) {
        output.stderr("rsl-plus index " + action + ": " + messageOf(error));

        return error instanceof QueryError ? error.code : RSL_CHECK_EXIT.internalFailure;
    } finally {
        lock.release();
    }
}

/**
 * Построить или освежить индекс: тот же каталог, что пишет сервер.
 *
 * Неизменные файлы (та же дата и размер, что в индексе, или тот же хэш
 * git) не читаются.
 */
async function buildIndex(
    args: IQueryArguments,
    indexDirectory: string,
    output: IRslCheckOutput
): Promise<number> {
    const started = Date.now();
    const store = new RslCatalogStore({ saveDebounceMs: 3_600_000 });
    const files = new RslCliCatalog({
        contextRoot: args.contextRoot,
        indexDirectory,
        libraryPaths: args.libraryPaths
    }).files;
    const uris = files.map(file => pathToFileURL(file).toString());

    setRslIndexWritable(true);
    store.configurePersistence(
        path.join(indexDirectory, RSL_INDEX_FILES.catalogStore)
    );
    store.useGitSnapshot(readRslGitSnapshot(args.contextRoot));
    await store.load(uris);
    await store.confirmByGit();

    let read = 0;

    for (const uri of uris) {
        if (store.isConfirmed(uri) || await store.isUnchanged(uri)) {
            continue;
        }

        const record = readCatalogRecord(fileURLToPath(uri));

        if (record) {
            read++;
            void store.record(
                uri,
                record.declarations,
                record.imports,
                record.fileReferences
            );
        }
    }

    store.retainWorkspaceFiles(uris);
    await store.flush();
    writeRslIndexManifest(indexDirectory, {
        root: normalizeRslProjectRoot(args.contextRoot),
        pluginVersion: readPluginVersion(),
        gitHead: readRslGitHead(args.contextRoot),
        verifiedAt: new Date().toISOString()
    });
    output.stderr(
        "rsl-plus: индекс готов: файлов " + files.length + ", прочитано " +
        read + ", за " + ((Date.now() - started) / 1000).toFixed(1) + " с; " +
        indexDirectory
    );

    return RSL_CHECK_EXIT.ok;
}

/* ─────────────────────────────── аргументы, вывод ─────────────────────── */

function parseArguments(
    command: string,
    argv: readonly string[],
    cwd: string
): IQueryArguments {
    const result: IQueryArguments = {
        command,
        positional: [],
        contextRoot: "",
        format: "text",
        libraryPaths: [],
        closure: false,
        reverse: false,
        up: false,
        down: false,
        limit: 50
    };
    let context: string | undefined;

    for (let at = 0; at < argv.length; at++) {
        const item = argv[at];
        const value = (): string => {
            const next = argv[++at];

            if (next === undefined) {
                throw new QueryError("после " + item + " нужно значение");
            }

            return next;
        };

        switch (item) {
            case "--context": context = value(); break;
            case "--format": {
                const format = value();

                if (format !== "text" && format !== "jsonl") {
                    throw new QueryError("--format: text или jsonl");
                }

                result.format = format;
                break;
            }
            case "--library": result.libraryPaths.push(path.resolve(cwd, value())); break;
            case "--index-dir": result.indexDirectory = path.resolve(cwd, value()); break;
            case "--kind": {
                const kind = value().toLowerCase();
                const map: Record<string, IQueryArguments["kind"]> = {
                    macro: "macro",
                    class: "class",
                    var: "variable",
                    variable: "variable"
                };

                if (!map[kind]) {
                    throw new QueryError("--kind: macro, class или var");
                }

                result.kind = map[kind];
                break;
            }
            case "--in": result.inFile = value(); break;
            case "--closure": result.closure = true; break;
            case "--reverse": result.reverse = true; break;
            case "--up": result.up = true; break;
            case "--down": result.down = true; break;
            case "--limit": {
                const limit = Number(value());

                if (!Number.isInteger(limit) || limit <= 0) {
                    throw new QueryError("--limit: целое больше нуля");
                }

                result.limit = limit;
                break;
            }
            default:
                if (item.startsWith("--")) {
                    throw new QueryError("неизвестный параметр " + item);
                }

                result.positional.push(item);
        }
    }

    result.contextRoot = canonicalRslRoot(
        context ? path.resolve(cwd, context) : findContextRoot(cwd)
    );

    if (!fs.existsSync(result.contextRoot)) {
        throw new QueryError("каталог проекта не найден: " + result.contextRoot);
    }

    /* Библиотеки из rsl-plus.json — раньше заданных параметром. */
    const settings = readRslProjectSettings(
        path.join(result.contextRoot, "rsl-plus.json"),
        result.contextRoot
    );

    result.libraryPaths = [
        ...(settings?.libraryPaths || []),
        ...result.libraryPaths
    ];

    return result;
}

/** Ближайший каталог с rsl-plus.json, иначе корень git, иначе cwd. */
function findContextRoot(cwd: string): string {
    let git: string | undefined;
    let current = path.resolve(cwd);

    for (;;) {
        if (fs.existsSync(path.join(current, "rsl-plus.json"))) {
            return current;
        }

        if (!git && fs.existsSync(path.join(current, ".git"))) {
            git = current;
        }

        const parent = path.dirname(current);

        if (parent === current) {
            return git || path.resolve(cwd);
        }

        current = parent;
    }
}

function requireName(args: IQueryArguments, what: string): string {
    const name = args.positional[0];

    if (!name) {
        throw new QueryError("не задано " + what);
    }

    return name;
}

function requireFile(args: IQueryArguments, catalog: RslCliCatalog): string {
    const name = args.positional[0];

    if (!name) {
        throw new QueryError("не задан файл");
    }

    return resolveFile(name, args, catalog);
}

/** Файл по пути (от cwd или корня) или по имени модуля. */
function resolveFile(
    name: string,
    args: IQueryArguments,
    catalog: RslCliCatalog
): string {
    for (const candidate of [
        path.resolve(name),
        path.resolve(args.contextRoot, name)
    ]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }

    const modules = catalog.resolveModule(path.basename(name));

    if (modules.length === 1) {
        return modules[0];
    }

    if (modules.length > 1) {
        throw new QueryError(
            "имя файла неоднозначно, укажите путь: " +
            modules.map(file => catalog.relative(file)).join(", ")
        );
    }

    throw new QueryError("файл не найден: " + name, RSL_CHECK_EXIT.unreadableFile);
}

function declarationLine(
    catalog: RslCliCatalog,
    item: IFoundDeclaration
): IQueryLine {
    const { declaration, container } = item;

    return {
        file: catalog.relative(item.file),
        line: declaration.startLine + 1,
        character: declaration.startCharacter + 1,
        kind: declaration.isMethod
            ? "method"
            : declaration.isProperty
                ? "property"
                : declaration.isConstant
                    ? "const"
                    : declaration.kind,
        name: declaration.name,
        container: container?.name,
        text: signature(declaration, container)
    };
}

/** Сигнатура в виде, близком к RSL: по ней агенту понятен вызов. */
function signature(
    declaration: IRslDeclarationDescriptor,
    container?: IRslDeclarationDescriptor
): string {
    const owner = container ? container.name + "." : "";
    /*
     * Одна строка на результат: параметры, разнесённые по строкам и с
     * комментариями, сводятся в одну строку без комментариев.
     */
    const parameters = declaration.parameterText !== undefined
        ? "(" + declaration.parameterText
            .replace(/\/\*[\s\S]*?\*\//gu, " ")
            .replace(/\/\/[^\r\n]*/gu, " ")
            .replace(/\s+/gu, " ")
            .trim()
            .replace(/^\(\s*|\s*\)$/gu, "")
            .replace(/\s*,\s*/gu, ", ") + ")"
        : "";

    const hidden = declaration.visibility === "private" ||
        declaration.visibility === "local"
        ? declaration.visibility + " "
        : "";

    if (declaration.kind === "macro") {
        /* Variant — тип по умолчанию: писать его значит шуметь. */
        const returnType = declaration.returnType &&
            declaration.returnType.toLowerCase() !== "variant"
            ? ": " + declaration.returnType
            : "";

        return hidden + "macro " + owner + declaration.name + parameters + returnType;
    }

    if (declaration.kind === "class") {
        return hidden + "class " +
            (declaration.baseClassName ? "(" + declaration.baseClassName + ") " : "") +
            declaration.name + parameters;
    }

    const value = declaration.value && declaration.value.length <= 60
        ? " = " + declaration.value
        : "";

    return hidden + (declaration.isConstant ? "const " : "var ") + owner +
        declaration.name +
        /* Выведенный из значения тип виден по самому значению. */
        (declaration.typeName && declaration.typeIsDeclared
            ? ": " + declaration.typeName
            : "") + value;
}

function format(line: IQueryLine, kind: "text" | "jsonl"): string {
    if (kind === "jsonl") {
        const value: Record<string, unknown> = {};

        for (const [name, item] of Object.entries(line)) {
            if (item !== undefined && item !== "") {
                value[name] = item;
            }
        }

        return JSON.stringify(value);
    }

    const indent = "  ".repeat(line.depth || 0);

    if (!line.file) {
        return indent + line.text;
    }

    const where = line.line > 0 ? line.file + ":" + line.line : line.file;

    return indent + where + "  " + line.text;
}

function key(file: string): string {
    const resolved = path.resolve(file);

    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function directorySize(directory: string): number {
    let total = 0;

    try {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name);

            total += entry.isDirectory()
                ? directorySize(full)
                : fs.statSync(full).size;
        }
    } catch (_error) {
        /* Каталога нет: размер ноль. */
    }

    return total;
}

function readPluginVersion(): string {
    try {
        return String(JSON.parse(fs.readFileSync(
            resolveExtensionFile("package.json"),
            "utf8"
        )).version || "");
    } catch (_error) {
        return "";
    }
}
