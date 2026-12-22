import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";

import type {
    IRslDeclarationDescriptor,
    IRslHiddenDeclaration
} from "../analysis/declarationExtractor";
import {
    readRslGitHead,
    readRslIndexManifest,
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable,
    writeRslIndexManifest,
    normalizeRslProjectRoot
} from "../core/indexDirectory";
import { readRslProjectConfig } from "../config/projectConfig";
import {
    readRslProjectSettings,
    type IRslProjectSettings
} from "../core/projectSettingsFile";
import { readEditorLibraryPaths } from "../core/editorSettingsFile";
import { canonicalRslRoot } from "../core/rslFiles";
import { RslCatalogStore } from "../indexing/catalogStore";
import type { IRslAnalyzedFile } from "../analysis/projectAnalysis";
import type { IIndexedModule } from "../workspaceIndex";
import { readRslGitSnapshot } from "../indexing/gitSnapshot";
import { contentFingerprint } from "../analysis/contentFingerprint";
import type {
    IRslGraphFile,
    RslReferenceGraph
} from "../analysis/referenceGraph";
import { uriKey } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { normalizeIdentifier } from "../lexer";
import { readPluginVersion, resolveExtensionFile } from "../paths";
import { RSL_CHECK_EXIT, type IRslCheckOutput } from "./cliOutput";
import {
    platformChildren,
    platformClass,
    platformReference,
    type IPlatformClass
} from "./platformReference";
import { searchRslText } from "./textSearch";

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
    referenceGraph: () => require("../analysis/referenceGraph") as
        typeof import("../analysis/referenceGraph"),
    relations: () => require("./relations") as typeof import("./relations"),
    graphBuilder: () => require("../analysis/referenceGraphBuilder") as
        typeof import("../analysis/referenceGraphBuilder"),
    referenceShards: () => require("../analysis/referenceShards") as
        typeof import("../analysis/referenceShards"),
    platform: () => require("../builtins/platformModuleCatalog") as
        typeof import("../builtins/platformModuleCatalog"),
    projectCheck: () => require("./projectCheck") as
        typeof import("./projectCheck"),
    qualityReport: () => require("../quality/qualityReport") as
        typeof import("../quality/qualityReport"),
    codeUnits: () => require("../analysis/codeUnits") as
        typeof import("../analysis/codeUnits"),
    qualityTypes: () => require("../quality/qualityTypes") as
        typeof import("../quality/qualityTypes"),
    fingerprint: () => require("../quality/fingerprint") as
        typeof import("../quality/fingerprint"),
    qualityText: () => require("../quality/qualityText") as
        typeof import("../quality/qualityText")
};
/* eslint-enable @typescript-eslint/no-require-imports */
import {
    readCatalogRecord,
    readFullDeclarations,
    RslCliCatalog
} from "./projectCatalog";
import { rangeInModule } from "../core/documentPosition";
import { errorMessage } from "../core/errorText";

/**
 * Команды запросов: def, symbols, outline, imports, hierarchy, refs, quality,
 * index.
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
    "changes",
    "text",
    "quality",
    "index"
] as const;

export const RSL_QUERY_USAGE = [
    "  rsl-plus def <имя> [--kind macro|class|var] [--in <файл>] [--body] [--links] [--tree N]",
    "  rsl-plus symbols <подстрока> [--limit N]",
    "  rsl-plus outline <файл.mac>",
    "  rsl-plus imports <файл.mac> [--closure] [--reverse]",
    "  rsl-plus hierarchy <Класс> [--up|--down]",
    "  rsl-plus refs <имя> [--in <файл>] [--count] [--impact]",
    "  rsl-plus changes [<ревизия git>]",
    "  rsl-plus text <текст> [--word] [--folder <каталог>] [--limit N]",
    "  rsl-plus quality <файл.mac> [ещё файлы] [--macro <Имя или Класс.Метод>] [--count] [--hide-strings]",
    "  rsl-plus index status|build|clean",
    "",
    "  Первая строка ответа, с «#», — итог: сколько найдено и где искали",
    "  (при --format jsonl она идёт в stderr).",
    "",
    "  Общие параметры: --context <корень проекта> (по умолчанию — ближайший",
    "  каталог с rsl-plus.json, иначе корень git, иначе текущий);",
    "  --format text|jsonl; --library <каталог>; --index-dir <каталог>."
];

/** Сколько файлов без индекса читать молча: дальше — предупреждение. */
const SILENT_UNINDEXED = 50;
/** Столько одинаковых строк refs сводится в одну со списком мест. */
const GROUP_FROM = 5;
/** Сколько строк тела печатает def --body на одно объявление. */
const BODY_LIMIT = 80;
/**
 * Скольким одноимённым объявлениям def показывает текст и связи: у
 * CheckBackout рабочего проекта 17 private-копий, и их тексты заняли бы 34 КБ.
 */
const DETAILED_DECLARATIONS = 3;
/** Длина строки кода в ответе refs. */
const CODE_WIDTH = 160;

export interface IRslQueryArguments {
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
    body: boolean;
    count: boolean;
    /**
     * Больше стольких мест — только счёт с разбивкой по каталогам.
     *
     * Для агента: ответ MCP всё равно обрезается на 16 000 символов, а
     * список из тысяч мест требует прочитать каждый файл.
     */
    listLimit?: number;
    /** Показать ссылки только из этого каталога. */
    folder?: string;
    /** text: только целым словом. */
    word?: boolean;
    /** def --links: дерево вызовов вниз на столько уровней. */
    tree?: number;
    /** def: что объявление зовёт и кто зовёт его. */
    links?: boolean;
    /** refs: кого заденет правка, с вызовами через другие процедуры. */
    impact?: boolean;
    /** quality: без значений строк и комментариев. */
    hideStrings?: boolean;
    /** quality: только этот макрос или класс. */
    macro?: string;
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
    /** Где стоит Import: файл и строка. */
    importedIn?: string;
    importLine?: number;
    /** Макрос, в теле которого стоит ссылка. */
    caller?: string;
    /** Текст объявления: def --body. */
    body?: string[];
    /** quality: правило, насколько важно, строка кода и поясняющие места. */
    rule?: string;
    level?: string;
    /** quality: постоянный номер замечания. */
    fingerprint?: string;
    endLine?: number;
    source?: string;
    details?: Array<{ line: number; text: string }>;
    fix?: Array<{ line: number; text: string }>;
    /** quality: показатели макроса. */
    complexity?: number;
    nesting?: number;
    codeLines?: number;
    parameters?: number;
    /** Место имени в файле: по нему находят связи. */
    offset?: number;
}

/** Ответ: итог и строки. Итог первым — его видно и в обрезанном выводе. */
interface IQueryAnswer {
    summary: string[];
    lines: IQueryLine[];
}

/** Что поиск ссылок держит между запросами одного процесса. */
class ReferenceSession {
    readonly referenceIndex = new (lazy.referenceIndex().ReferenceIndex)();
    readonly shards = new (lazy.referenceShards().RslReferenceShardStore)();
    private analysis: import("../analysis/projectAnalysis").RslProjectAnalysis |
        undefined;
    private graph: Promise<RslReferenceGraph> | undefined;

    constructor(
        private readonly catalog: RslCliCatalog,
        private readonly libraryPaths: readonly string[],
        private readonly indexDirectory: string
    ) {
        this.referenceIndex.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceIndex)
        );
        this.shards.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceShards)
        );
    }

    /** Модель проекта: после правки файлов собирается заново из каталога. */
    project(): import("../analysis/projectAnalysis").RslProjectAnalysis {
        if (!this.analysis) {
            this.analysis = new (lazy.analysis().RslProjectAnalysis)({
                contextRoot: this.catalog.contextRoot,
                libraryPaths: this.libraryPaths
            });
            this.analysis.prepare();
            this.analysis.loadCatalog(
                [...this.catalog.allRecords()].map(item => item.record)
            );
        }

        return this.analysis;
    }

    /**
     * Граф ссылок, сверенный с каталогом; нет на диске — пустой.
     *
     * Изменённые файлы граф узнаёт из каталога: их ссылки и ссылки тех, на
     * кого они повлияли, поиск разберёт сам.
     */
    openGraph(): Promise<RslReferenceGraph> {
        this.graph ??= this.loadGraph();

        return this.graph;
    }

    /** На диске появился новый граф: прочитать его при следующем запросе. */
    reopenGraph(): void {
        this.graph = undefined;
    }

    private async loadGraph(): Promise<RslReferenceGraph> {
        const graph = new (lazy.referenceGraph().RslReferenceGraph)({
            mayContain: (uri, fingerprint, names) =>
                this.referenceIndex.mayContain(uri, fingerprint, names),
            onAffected: uri => this.shards.invalidate(uri)
        });
        const records = [...this.catalog.allRecords()];

        graph.configurePersistence(
            path.join(this.indexDirectory, RSL_INDEX_FILES.referenceGraph)
        );
        graph.libraries = this.libraryPaths;

        this.shards.graph = graph;

        if (!await graph.load(new Set(
            records.map(item => uriKey(item.record.uri))
        ))) {
            return graph;
        }

        const stale = records.filter(({ record }) =>
            !graph.confirm(record.uri, { ...record.stamp, blob: record.blob })
        );

        await this.readIntoGraph(graph, stale.map(item => item.file));

        return graph;
    }

    private async readIntoGraph(
        graph: RslReferenceGraph,
        files: readonly string[]
    ): Promise<void> {
        if (files.length === 0) {
            return;
        }

        /* По нему граф решает, чьи ссылки задело изменение. */
        await this.referenceIndex.whenLoaded();

        for (const file of files) {
            const uri = pathToFileURL(file).toString();
            const record = this.catalog.record(file);
            let source: string;

            try {
                source = decodeRslSourceText(fs.readFileSync(file));
            } catch (_error) {
                graph.remove(uri);
                continue;
            }

            if (record) {
                graph.read({
                    ...lazy.graphBuilder().describeRslGraphFile(uri, record),
                    ...record.stamp,
                    fingerprint: contentFingerprint(source)
                });
            }
        }
    }

    async invalidate(files: readonly string[]): Promise<void> {
        if (files.length === 0) {
            return;
        }

        this.analysis = undefined;

        const graph = await this.graph;

        if (graph) {
            await this.readIntoGraph(graph, files);
        }

        for (const file of files) {
            const uri = pathToFileURL(file).toString();

            this.referenceIndex.invalidate(uri);
            this.shards.invalidate(uri);
        }
    }
}

/**
 * Запросы одного процесса к одному проекту: каталог остаётся в памяти.
 *
 * Командная строка каждый раз читает индекс с диска и выходит. Процесс,
 * который отвечает агенту всю сессию (MCP), читает его один раз и перед
 * ответом лишь сверяет файлы.
 */
export class RslQuerySession {
    readonly contextRoot: string;
    readonly indexDirectory: string;
    readonly libraryPaths: string[];
    private catalog: RslCliCatalog | undefined;
    private references: ReferenceSession | undefined;
    private building = false;
    /** Внутри reading: файлы уже сверены этим вызовом. */
    private verified: boolean | undefined;

    constructor(root: string) {
        /* Индекс ключуется URI: буква диска обязана быть в одном виде. */
        this.contextRoot = canonicalRslRoot(root);
        this.indexDirectory = resolveRslIndexDirectory(this.contextRoot, undefined);
        this.libraryPaths = projectLibraryPaths(this.contextRoot);
    }

    /**
     * Несколько запросов одного ответа, без записи файлов: сверка с диском —
     * одна на всех. Она стоит 0,15 с на 5800 файлов, а rsl_find делает два
     * запроса подряд.
     */
    async reading<T>(action: () => Promise<T>): Promise<T> {
        if (this.verified !== undefined) {
            return action();
        }

        this.verified = false;

        try {
            return await action();
        } finally {
            this.verified = undefined;
        }
    }

    /**
     * Загрузить заранее то, что нужно первому запросу: каталог, граф
     * ссылок и модель проекта.
     *
     * Сервер MCP зовёт это сразу после initialize: агент до первого вызова
     * ещё подключает инструменты, и эти секунды уходят на загрузку, а не на
     * ожидание в ответе. Только если индекс уже есть: без него это проект,
     * с которым здесь не работали, и тратить на него время незачем.
     */
    async warm(stage: "catalog" | "references"): Promise<void> {
        if (!readRslIndexManifest(this.indexDirectory)) {
            return;
        }

        await this.reading(async () => {
            await this.freshCatalog();

            if (stage === "references") {
                await this.references?.openGraph();
                this.references?.project();
            }
        });
    }

    /** Файл .mac по пути от корня или по имени модуля. */
    async resolveFile(name: string): Promise<string> {
        const direct = path.resolve(this.contextRoot, name);
        const file = fs.existsSync(direct) && fs.statSync(direct).isFile()
            ? direct
            : moduleFile(name, await this.freshCatalog());

        if (!/\.mac$/iu.test(file)) {
            throw new QueryError("это не файл .mac: " + name);
        }

        return file;
    }

    /** Ответ теми же строками, что печатает командная строка. */
    async query(
        command: string,
        name: string,
        options: Partial<IRslQueryArguments> = {}
    ): Promise<string[]> {
        const args: IRslQueryArguments = {
            command,
            positional: [name],
            contextRoot: this.contextRoot,
            format: "text",
            libraryPaths: this.libraryPaths,
            closure: false,
            reverse: false,
            up: false,
            down: false,
            limit: 50,
            body: false,
            count: false,
            ...options
        };

        const catalog = await this.freshCatalog();

        try {
            return renderText(args, await answer(args, catalog, this.references));
        } catch (error) {
            if (!(error instanceof GraphMissingError)) {
                throw error;
            }

            this.buildGraph();

            const note = "# граф ссылок строится, около минуты: " +
                "кто зовёт и что заденет — повторите позже";

            /* Само объявление и список использований графа не ждут. */
            return command === "changes"
                ? [note]
                : [...renderText(args, await answer(
                    { ...args, links: false, impact: false },
                    catalog,
                    this.references
                )), note];
        }
    }

    /**
     * Построить граф ссылок отдельным процессом.
     *
     * Минуту агент ждать не станет, а без графа нет ответа «кто зовёт».
     * Индекс пишет один процесс: если им занят редактор, граф строит он, и
     * здешняя попытка сразу закончится.
     */
    private buildGraph(): void {
        if (this.building) {
            return;
        }

        this.building = true;

        const child = spawn(process.execPath, [
            resolveExtensionFile("bin/rsl-plus.js"),
            "index", "build", "--context", this.contextRoot
        ], { stdio: "ignore", windowsHide: true });
        const finish = (): void => {
            this.building = false;
            this.references?.reopenGraph();
        };

        child.on("error", finish);
        child.on("exit", finish);
        child.unref();
    }

    private async freshCatalog(): Promise<RslCliCatalog> {
        if (this.catalog && this.references) {
            if (!this.verified) {
                await this.references.invalidate(await this.catalog.refresh());
                this.verified = this.verified === false ? true : undefined;
            }

            return this.catalog;
        }

        let catalog = this.openCatalog();

        if (catalog.unindexedCount > SILENT_UNINDEXED) {
            /* Индекса нет или он старого формата: построить раз на всех. */
            const silent = { stdout: (): void => undefined, stderr: (): void => undefined };

            await runRslQuery(
                "index",
                ["catalog", "--context", this.contextRoot],
                this.contextRoot,
                silent
            );
            catalog = this.openCatalog();
        }

        await catalog.verifyAll(Number.POSITIVE_INFINITY);
        this.catalog = catalog;
        this.references = new ReferenceSession(
            catalog, this.libraryPaths, this.indexDirectory
        );
        this.verified = this.verified === false ? true : undefined;

        return catalog;
    }

    private openCatalog(): RslCliCatalog {
        return new RslCliCatalog({
            contextRoot: this.contextRoot,
            indexDirectory: this.indexDirectory,
            libraryPaths: this.libraryPaths
        });
    }
}

function renderText(
    args: IRslQueryArguments,
    { summary, lines }: IQueryAnswer
): string[] {
    const shown = args.count ? [] : lines;

    return [
        ...summary.map(line => "# " + line),
        ...(args.command === "refs" && !args.impact ? groupedReferences(shown) : shown.flatMap(
            line => [format(line, "text"), ...(line.body || [])]
        ))
    ];
}

class QueryError extends Error {
    constructor(message: string, readonly code: number = RSL_CHECK_EXIT.badArguments) {
        super(message);
    }
}

/** Связи процедур отвечает граф, а его нет: см. withRelations. */
class GraphMissingError extends QueryError {}

export async function runRslQuery(
    command: string,
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput
): Promise<number> {
    let args: IRslQueryArguments;

    if (argv.includes("--help") || argv.includes("-h")) {
        output.stderr(["rsl-plus — запросы к проекту RSL", "", ...RSL_QUERY_USAGE]
            .join("\n"));

        return RSL_CHECK_EXIT.ok;
    }

    try {
        args = parseArguments(command, argv, cwd);
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + errorMessage(error));

        return RSL_CHECK_EXIT.badArguments;
    }

    const indexDirectory = resolveRslIndexDirectory(
        args.contextRoot,
        args.indexDirectory
    );

    const composition = readRslProjectConfig([args.contextRoot]);

    for (const problem of composition.problems) {
        output.stderr("rsl-plus: " + composition.filePath + ": " + problem);
    }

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

        const left = needsWholeProject(args) ? await catalog.verifyAll() : 0;
        const result = await answer(args, catalog);
        const { summary } = result;

        if (left > 0) {
            summary.push(
                "ВНИМАНИЕ: после построения индекса изменилось файлов: " + left +
                "; ответ может быть неполным, выполните index build"
            );
        }

        if (args.format === "jsonl") {
            /* Итог — в stderr: stdout остаётся чистым для разбора. */
            summary.forEach(line => output.stderr("# " + line));
            (args.count ? [] : result.lines)
                .forEach(line => output.stdout(format(line, "jsonl")));
        } else {
            renderText(args, result).forEach(line => output.stdout(line));
        }

        if (catalog.refreshed > 0) {
            output.stderr(
                "rsl-plus: устаревших записей индекса пересчитано: " +
                catalog.refreshed
            );
        }

        return RSL_CHECK_EXIT.ok;
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + errorMessage(error));

        return error instanceof QueryError
            ? error.code
            : RSL_CHECK_EXIT.internalFailure;
    }
}

/** Команды, которым нужен состав всего проекта, а не одного файла. */
function needsWholeProject(args: IRslQueryArguments): boolean {
    /* text читает файлы сам, а сверяет только те, где нашлось. */
    if (["outline", "text", "quality"].includes(args.command)) {
        return false;
    }

    if (args.command === "imports") {
        return args.reverse;
    }

    return !(args.command === "def" && args.inFile);
}

async function answer(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    switch (args.command) {
        case "def": {
            const name = requireName(args, "имя");
            const found = definitions(args, catalog, name);
            const result = args.links
                ? await withLinks(args, catalog, found, session)
                : found;
            /*
             * Справка по платформе — только если в проекте имени нет:
             * объявленное в проекте заслоняет встроенное (свой Open).
             */
            const platform = result.lines.length > 0 ? [] : platformReference(name);

            return platform.length === 0
                ? result
                : {
                    summary: result.summary.map((line, at) => at > 0
                        ? line
                        : line.replace(": не найдено;", ": в проекте не объявлено — имя платформы, справка ниже;")),
                    lines: [
                        ...result.lines,
                        ...platform.map(text => ({ file: "", line: 0, text }))
                    ]
                };
        }
        case "symbols":
            return symbols(args, catalog, requireName(args, "подстрока"));
        case "outline":
            return outline(catalog, requireFile(args, catalog));
        case "quality":
            return quality(args, catalog);
        case "imports":
            return imports(args, catalog, requireFile(args, catalog));
        case "hierarchy":
            return hierarchy(args, catalog, requireName(args, "имя класса"));
        case "refs":
            return references(args, catalog, requireName(args, "имя"), session);
        case "text":
            return textMatches(args, catalog, requireName(args, "текст"));
        case "changes":
            return withRelations(args, catalog, session, async relations => {
                const { summary, lines } = await relations.changes(
                    args.positional[0] || "HEAD"
                );

                return { summary, lines: lines.map(textLine) };
            });
        default:
            throw new QueryError("неизвестная команда");
    }
}

/* ─────────────────────────────── text ─────────────────────────────────── */

/**
 * Текст в файлах проекта: сообщения, SQL, комментарии — в кодировке файла.
 *
 * У каждой строки — макрос, в теле которого она стоит: агенту это и нужно
 * («где выводится сообщение» — это вопрос про процедуру, а не про строку).
 */
function textMatches(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    query: string
): IQueryAnswer {
    if (query.trim().length < 3) {
        throw new QueryError("текст для поиска — не короче трёх знаков");
    }

    const folder = args.folder && args.folder.replace(/\\/gu, "/")
        .replace(/^\.?\/+|\/+$/gu, "") + "/";
    const inside = folder && folder.toLowerCase();
    const files = inside
        ? catalog.files.filter(file =>
            catalog.relative(file).toLowerCase().startsWith(inside))
        : catalog.files;
    const found = searchRslText(files, query, args.limit, args.word);
    const parsed = new Map<string, Array<{ start: number; end: number; path: string }>>();
    const lines: IQueryLine[] = found.hits.map(hit => ({
        file: catalog.relative(hit.file),
        line: hit.line,
        text: hit.text.length > 160 ? hit.text.slice(0, 157) + "…" : hit.text,
        caller: enclosingMacro(parsed, hit.file, hit.line - 1)
    }));
    const where = (folder ? " в каталоге " + folder : "") +
        (args.word ? ", целым словом" : "");
    const summary = [
        "«" + query + "»" + where + ": совпадений " + found.total +
        " в файлах: " + found.perFile.size +
        (found.total > lines.length
            ? ", показано " + lines.length + " (--limit N)"
            : "") +
        "; " + (inside ? "просмотрено файлов: " + files.length : searched(catalog)) +
        ", без учёта регистра, в кодировке каждого файла"
    ];

    if (found.total > lines.length) {
        const shown = new Set(found.hits.map(hit => hit.file));
        const rest = [...found.perFile]
            .filter(([file]) => !shown.has(file))
            .sort((left, right) => right[1] - left[1]);

        if (rest.length > 0) {
            summary.push("ещё в файлах: " + rest.slice(0, 30)
                .map(([file, count]) => catalog.relative(file) + " (" + count + ")")
                .join(", ") + (rest.length > 30 ? " и ещё " + (rest.length - 30) : ""));
        }
    }

    return { summary, lines };
}

/**
 * Макрос, в теле которого стоит строка (с нуля): как у refs, по полному
 * разбору файла. У записи индекса конец объявления не хранится.
 */
function enclosingMacro(
    cache: Map<string, Array<{ start: number; end: number; path: string }>>,
    file: string,
    line: number
): string | undefined {
    let macros = cache.get(file);

    if (!macros) {
        const full = readFullDeclarations(file);
        const source = full?.source || "";
        /* Смещение -> строка: у компактных объявлений надёжны только смещения. */
        const starts = [0];

        for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) {
            starts.push(at + 1);
        }

        const lineOf = (offset: number): number => {
            let low = 0;
            let high = starts.length - 1;

            while (low < high) {
                const middle = (low + high + 1) >> 1;

                if (starts[middle] <= offset) {
                    low = middle;
                } else {
                    high = middle - 1;
                }
            }

            return low;
        };

        macros = flatten(full?.declarations || [])
            .filter(item => item.declaration.kind === "macro")
            .map(item => ({
                start: lineOf(item.declaration.start),
                end: lineOf(Math.max(item.declaration.start, item.declaration.end - 1)),
                path: item.path
            }));
        cache.set(file, macros);
    }

    /* Последний объемлющий в порядке обхода — самый вложенный. */
    return macros.filter(item => item.start <= line && line <= item.end).pop()?.path;
}

/* ─────────────────────────────── def, symbols ─────────────────────────── */

interface IFoundDeclaration {
    file: string;
    declaration: IRslDeclarationDescriptor;
    container?: { name: string };
    /** Снаружи файла не видно: private, local или внутри Macro. */
    hidden?: boolean;
    /** Macro, внутри которого стоит объявление. */
    inside?: string;
}

/** Объявления файла, не видимые снаружи: см. IRslHiddenDeclaration. */
function* hiddenDeclarations(
    file: string,
    hidden: readonly IRslHiddenDeclaration[] | undefined
): Iterable<IFoundDeclaration> {
    for (const item of hidden || []) {
        const end = item.selectionStart + item.name.length;

        yield {
            file,
            hidden: true,
            inside: item.inside,
            container: item.container ? { name: item.container } : undefined,
            declaration: {
                ...item,
                isProperty: item.kind === "variable" && !!item.container,
                start: item.selectionStart,
                end,
                selectionEnd: end,
                endLine: item.startLine,
                endCharacter: item.startCharacter + item.name.length,
                children: []
            }
        };
    }
}

/** Сколько файлов просмотрено: довод, что ответ полон. */
function searched(catalog: RslCliCatalog): string {
    return "проверено файлов: " + catalog.files.length;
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
                yield {
                    file,
                    declaration: member,
                    container: declaration,
                    /* Приватный член виден только наследникам класса. */
                    hidden: member.visibility !== "public" || undefined
                };
            }
        }
    }
}

function definitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IQueryAnswer {
    const found = findDefinitions(args, catalog, name);
    const hidden = found.filter(item => item.hidden).length;
    const where = args.inFile
        ? "видно из " + catalog.relative(resolveFile(args.inFile, args, catalog)) +
            " (сам файл и его Import)"
        : searched(catalog) + ", включая private и вложенные";
    /* Скрипту, который разбирает jsonl, нужны все. */
    const detailed = args.format === "jsonl"
        ? found.length
        : DETAILED_DECLARATIONS;

    return {
        summary: [
            name + ": " + (found.length === 0
                ? "не найдено"
                : "объявлений " + found.length +
                    (hidden > 0 ? ", из них не видны через Import: " + hidden : "")) +
            "; " + where +
            (args.body && found.length > detailed
                ? "; тексты — у первых " + detailed
                : "")
        ],
        lines: found.map((item, at) => ({
            ...declarationLine(catalog, item),
            body: args.body && at < detailed ? bodyOf(item) : undefined
        }))
    };
}

/**
 * Объявления по имени: сперва видимые через Import, затем скрытые.
 *
 * С --in порядок обратный: private самого файла заслоняет одноимённое из
 * Import, а чужие private из него не видны вовсе.
 */
function findDefinitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IFoundDeclaration[] {
    const wanted = normalizeIdentifier(name);
    const own = args.inFile ? resolveFile(args.inFile, args, catalog) : undefined;
    const scope = own ? visibleFiles(catalog, own) : catalog.files;
    const matches = (item: IFoundDeclaration): boolean =>
        normalizeIdentifier(item.declaration.name) === wanted &&
        (!args.kind || item.declaration.kind === args.kind);
    const visible: IFoundDeclaration[] = [];
    const hidden: IFoundDeclaration[] = [];
    /* Приватные члены классов из Import: нужны, только если другого нет. */
    const inherited: IFoundDeclaration[] = [];

    for (const file of scope) {
        /* Файлы по Import читаются свежими: индекс им не нужен. */
        let record = catalog.record(file, !!own);

        if (!record) {
            continue;
        }

        const withHidden = !own || file === own;
        const collect = (): IFoundDeclaration[] => [
            ...publicDeclarations(file, record!.declarations),
            ...(withHidden ? hiddenDeclarations(file, record!.details?.hidden) : [])
        ].filter(matches);

        if (collect().length === 0) {
            continue;
        }

        /* Файл в ответе: запись сверяется с диском, строки обязаны быть верны. */
        record = catalog.record(file, true);

        if (record) {
            for (const item of collect()) {
                (!item.hidden ? visible : withHidden ? hidden : inherited)
                    .push(item);
            }
        }
    }

    if (!own) {
        return [...visible, ...hidden];
    }

    return hidden.length + visible.length > 0
        ? [...hidden, ...visible]
        : inherited;
}

/** Текст объявления с номерами строк: чтобы не читать файл вторым шагом. */
function bodyOf(item: IFoundDeclaration): string[] {
    const full = readFullDeclarations(item.file);

    if (!full) {
        return [];
    }

    const all = flatten(full.declarations);
    const own = all.find(entry =>
        entry.declaration.selectionStart === item.declaration.selectionStart
    )?.declaration;
    const lines = full.source.split(/\r?\n/u);
    const first = item.declaration.startLine;
    const last = own
        ? full.source.slice(0, own.end).split(/\r?\n/u).length - 1
        : first;
    const shown = Math.min(last, first + BODY_LIMIT - 1);
    const result: string[] = [];

    for (let at = first; at <= shown; at++) {
        result.push((at + 1) + "\t" + lines[at]);
    }

    if (shown < last) {
        result.push("… ещё строк: " + (last - shown) + ", до " + (last + 1));
    }

    return result;
}

interface INestedDeclaration {
    declaration: IRslDeclarationDescriptor;
    path: string;
}

/** Дерево объявлений списком; путь — `Класс.Метод`. */
function flatten(
    declarations: readonly IRslDeclarationDescriptor[],
    prefix = ""
): INestedDeclaration[] {
    return declarations.flatMap(declaration => [
        { declaration, path: prefix + declaration.name },
        ...flatten(declaration.children, prefix + declaration.name + ".")
    ]);
}

function symbols(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    query: string
): IQueryAnswer {
    const wanted = normalizeIdentifier(query);
    const matches: Array<{ rank: number; item: IFoundDeclaration }> = [];

    for (const { file, record } of catalog.allRecords()) {
        for (const item of [
            ...publicDeclarations(file, record.declarations),
            ...hiddenDeclarations(file, record.details?.hidden)
        ]) {
            const name = normalizeIdentifier(item.declaration.name);
            const at = name.indexOf(wanted);

            if (at < 0 || (args.kind && item.declaration.kind !== args.kind)) {
                continue;
            }

            matches.push({
                rank: (name === wanted ? 0 : at === 0 ? 1 : 2) +
                    /* Скрытые — после видимых той же точности. */
                    (item.hidden ? 0.5 : 0),
                item
            });
        }
    }

    matches.sort((left, right) =>
        left.rank - right.rank ||
        left.item.declaration.name.localeCompare(right.item.declaration.name) ||
        left.item.file.localeCompare(right.item.file)
    );

    const shown = matches.slice(0, args.limit);

    return {
        summary: [
            "«" + query + "»: найдено " + matches.length +
            (shown.length < matches.length
                ? ", показано " + shown.length + " (--limit N)"
                : "") +
            "; " + searched(catalog) + ", включая private"
        ],
        lines: shown.map(({ item }) => declarationLine(catalog, item))
    };
}

/* ─────────────────────────────────── outline ──────────────────────────── */

function outline(catalog: RslCliCatalog, file: string): IQueryAnswer {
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
            lines.push({
                ...declarationLine(catalog, {
                    file,
                    declaration,
                    /* Владелец — только класс: у вложенного в Macro своего имени мало. */
                    container: container?.kind === "class" ? container : undefined
                }),
                depth
            });
            walk(declaration.children, depth + 1, declaration);
        }
    };

    walk(full.declarations, 0);

    return {
        summary: [
            catalog.relative(file) + ": строк " +
            full.source.split(/\r?\n/u).length + ", объявлений " + lines.length
        ],
        lines
    };
}

/* ─────────────────────────────────── quality ──────────────────────────── */

/** Отчёт о качестве кода: тот же, что показывает редактор. */
async function quality(
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): Promise<IQueryAnswer> {
    const files = [...new Set(requireFiles(args, catalog))];

    if (args.macro && files.length > 1) {
        throw new QueryError("--macro: только с одним файлом");
    }

    /* Та же проверка, что у check: её сообщения входят в отчёт. */
    const { analysis, settings } = lazy.projectCheck()
        .openProjectCheck(args.contextRoot, args.libraryPaths, catalog.files);
    const answers: IQueryAnswer[] = [];

    /* По одному: разобранные файлы большого списка не держатся в памяти. */
    for (const file of files) {
        let checked: IRslAnalyzedFile;

        try {
            [checked] = analysis.analyze([file]);
        } catch (error) {
            throw new QueryError(
                errorMessage(error), RSL_CHECK_EXIT.unreadableFile
            );
        }

        answers.push(await qualityOfFile(
            args,
            catalog.relative(file),
            analysis.module(file),
            settings,
            checked
        ));
    }

    const problems = settings?.problems || [];

    if (answers.length === 1) {
        const [{ summary, lines }] = answers;

        return { summary: [...summary, ...problems], lines };
    }

    return {
        summary: ["файлов " + files.length, ...problems],
        lines: answers.flatMap(({ summary, lines }) => args.format === "text"
            ? [
                { file: "", line: 0, text: "" },
                ...summary.map(line => ({ file: "", line: 0, text: "# " + line })),
                ...lines
            ]
            : lines)
    };
}

function placeOf(
    { range, text }: { range: { start: { line: number } }; text: string }
): { line: number; text: string } {
    return { line: range.start.line + 1, text };
}

async function qualityOfFile(
    args: IRslQueryArguments,
    relative: string,
    module: IIndexedModule | undefined,
    settings: IRslProjectSettings | undefined,
    checked: IRslAnalyzedFile
): Promise<IQueryAnswer> {
    const same = module && args.macro
        ? lazy.codeUnits().unitsNamed(module.syntax.root, args.macro)
        : [];

    if (module && same.length > 1) {
        const lineOf = (offset: number): number =>
            rangeInModule(module, offset, offset).start.line + 1;

        throw new QueryError(
            `в ${relative} несколько «${args.macro}»: ` +
            same.map(({ name, node }) =>
                `${name} (строка ${lineOf(node.start)})`).join(", ") +
            ". Укажите полное имя"
        );
    }

    const report = module && await lazy.qualityReport().buildRslQualityReport(
        module,
        {
            unitName: args.macro,
            settings: args.hideStrings
                ? {
                    ...lazy.qualityTypes().DEFAULT_QUALITY_SETTINGS,
                    ...settings?.quality,
                    hideStrings: true
                }
                : settings?.quality,
            problems: checked.diagnostics
        }
    );

    if (!report) {
        throw new QueryError("в " + relative + " нет макроса или класса " + args.macro);
    }

    const { units, findings } = report;
    const {
        codeOfFinding, describeRslQuality, describeRslQualityUnit,
        reportSource, ruleOf, sentence
    } = lazy.qualityText();
    const count = (level: string): number =>
        findings.filter(item => item.level === level).length;
    const [only] = units;
    const source = reportSource(module, report);
    const fingerprints = args.format === "text"
        ? []
        : lazy.fingerprint().fingerprintFindings(
            relative,
            module,
            findings.map(item => ({ rule: ruleOf(item), range: item.range })),
            report.limits.hideStrings
        );

    return {
        summary: [
            relative + (args.macro ? ", " + report.title : "") + ": " +
            (report.scope === "macro" && only
                ? describeRslQualityUnit(only)
                : "макросов " + units.filter(unit => unit.kind === "macro").length) +
            "; замечаний " + findings.length + (findings.length > 0
                ? ": важных " + count("high") + ", стоит поправить " +
                    count("medium") + ", на заметку " + count("low")
                : "")
        ],
        lines: args.format === "text"
            ? describeRslQuality(report, source)
                .map(text => ({ file: "", line: 0, text }))
            : [
                ...units.map(unit => ({
                    file: relative,
                    line: unit.range.start.line + 1,
                    endLine: unit.range.end.line + 1,
                    kind: "unit",
                    name: unit.name,
                    text: describeRslQualityUnit(unit),
                    complexity: unit.complexity,
                    nesting: unit.nesting,
                    codeLines: unit.codeLines,
                    parameters: unit.parameters
                })),
                ...findings.map((item, at) => ({
                    file: relative,
                    line: item.range.start.line + 1,
                    character: item.range.start.character + 1,
                    endLine: item.range.end.line + 1,
                    kind: "finding",
                    rule: ruleOf(item),
                    level: item.level,
                    fingerprint: fingerprints[at],
                    name: item.unit === undefined
                        ? undefined
                        : units[item.unit].name,
                    text: sentence(item),
                    source: codeOfFinding(item, source),
                    details: item.details?.map(placeOf),
                    fix: item.fix?.map(placeOf)
                }))
            ]
    };
}

/* ─────────────────────────────────── imports ──────────────────────────── */

function imports(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
    return args.reverse
        ? importers(args, catalog, file)
        : importedBy(args, catalog, file);
}

/** Что импортирует файл; с --closure — всё, до чего доходит Import. */
function importedBy(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        const record = catalog.record(current.file, true);

        for (const [index, name] of (record?.imports || []).entries()) {
            const targets = catalog.resolveModule(name);
            const base = {
                line: 0,
                name,
                importedIn: catalog.relative(current.file),
                importLine: (record!.details?.importLines[index] ?? -1) + 1,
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
                /* Вне проекта — значит из библиотеки поставки: так и сказать. */
                const library = outsideRoot(args.contextRoot, target);

                lines.push({
                    ...base,
                    file: catalog.relative(target),
                    text: name + (library ? "  (библиотека)" : ""),
                    note: library ? "library" : undefined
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

    return {
        summary: importSummary(catalog.relative(file), lines, args.closure),
        lines
    };
}

/** Файл вне корня проекта: библиотека поставки. */
function outsideRoot(root: string, file: string): boolean {
    const relative = path.relative(root, file);

    return relative.startsWith("..") || path.isAbsolute(relative);
}

/** Итог Import: сколько модулей каждого рода и кто зовёт ненайденные. */
function importSummary(
    file: string,
    lines: readonly IQueryLine[],
    closure: boolean
): string[] {
    const names = (note: string | undefined): string[] => [...new Set(lines
        .filter(line => line.note === note)
        .map(line => normalizeIdentifier(line.name || "")))];
    const unresolved = names("unresolved");
    const ambiguous = names("ambiguous");
    const summary = [
        file + ": " + (closure ? "всего дерева Import" : "прямых Import") +
        " — в проекте " + names(undefined).length +
        (names("library").length > 0
            ? ", библиотек " + names("library").length
            : "") +
        ", платформы " + names("platform").length +
        ", не найдено " + unresolved.length +
        (ambiguous.length > 0 ? ", неоднозначно " + ambiguous.length : "")
    ];

    if (unresolved.length > 0) {
        summary.push("не найдены: " + unresolved.map(name => {
            const from = lines.filter(line =>
                line.note === "unresolved" &&
                normalizeIdentifier(line.name || "") === name
            );

            return from[0].name + " (" + from.map(line =>
                line.importedIn + ":" + line.importLine).join(", ") + ")";
        }).join("; "));
    }

    return summary;
}

/** Кто импортирует файл; с --closure — и кто импортирует тех. */
function importers(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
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

            /* Строка Import — по сверенной записи. */
            const record = catalog.record(source, true);
            const at = (record?.imports || []).findIndex(name =>
                normalizeIdentifier(name.replace(/\.mac$/iu, "")) ===
                    catalog.moduleName(current.file)
            );

            lines.push({
                file: catalog.relative(source),
                line: (record?.details?.importLines[at] ?? -1) + 1,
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

    lines.sort((left, right) =>
        (left.depth || 0) - (right.depth || 0) ||
        left.file.localeCompare(right.file)
    );

    const direct = lines.filter(line => !line.depth).length;

    return {
        summary: [
            catalog.relative(file) + ": импортируют файлов " + direct +
            (args.closure ? ", с учётом цепочек " + lines.length : "") +
            "; закомментированные Import не считаются; " + searched(catalog)
        ],
        lines
    };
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
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IQueryAnswer {
    const classes: IFoundDeclaration[] = [];

    for (const { file, record } of catalog.allRecords()) {
        for (const declaration of record.declarations) {
            if (declaration.kind === "class") {
                classes.push({ file, declaration });
            }
        }

        /* Private-классы и классы внутри Macro — такие же наследники. */
        for (const item of hiddenDeclarations(file, record.details?.hidden)) {
            if (item.declaration.kind === "class") {
                classes.push(item);
            }
        }
    }

    const wanted = normalizeIdentifier(name);
    const roots = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === wanted
    );

    if (roots.length === 0) {
        const platform = platformClass(name);

        if (platform) {
            return platformHierarchy(args, catalog, classes, platform);
        }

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
                    const platform = platformClass(current.declaration.baseClassName);

                    if (platform) {
                        platformAncestors(platform).forEach(item => chain.push({
                            file: "",
                            declaration: {
                                ...current.declaration,
                                name: platformClassText(item),
                                baseClassName: undefined
                            }
                        }));
                        break;
                    }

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
                        text: item.declaration.name.startsWith("class ")
                            ? item.declaration.name
                            : "class " + item.declaration.name +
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

    const place = (line: IQueryLine): string => line.file + ":" + line.line;
    const own = lines.find(line => line.note === "self");
    const descendants = lines.filter(line => line.note === "descendant");
    const parts = [roots[0].declaration.name + ": объявлений " + roots.length];

    if (args.up || both) {
        parts.push("предков " + lines.filter(line => line.note === "ancestor").length);
    }

    if (args.down || both) {
        const direct = descendants.filter(line =>
            line.depth === (own?.depth || 0) + 1
        );

        parts.push(
            "прямых наследников " + new Set(direct.map(place)).size,
            "всего " + new Set(descendants.map(place)).size
        );
    }

    return {
        summary: [parts.join(", ") + "; " + searched(catalog)],
        lines
    };
}

/** Строка класса платформы в иерархии. */
function platformClassText(item: IPlatformClass): string {
    return "class " + item.name +
        (item.bases.length ? " (" + item.bases.join(", ") + ")" : "") +
        "  — платформа, Import " + item.module +
        (item.summary ? "; " + item.summary : "");
}

/** Класс платформы и его предки по справке, от него к дальнему. */
function platformAncestors(start: IPlatformClass): IPlatformClass[] {
    const chain = [start];
    const seen = new Set([normalizeIdentifier(start.name)]);

    for (let current = start; current.bases.length > 0;) {
        const next = platformClass(current.bases[0]);

        if (!next || seen.has(normalizeIdentifier(next.name))) {
            break;
        }

        seen.add(normalizeIdentifier(next.name));
        chain.push(next);
        current = next;
    }

    return chain;
}

/**
 * Иерархия класса платформы: предки по справке, наследники — и в
 * платформе, и в проекте.
 *
 * Раньше на RsbBBPayment ответом было «класс не найден»: иерархия знала
 * только классы проекта, а агент спрашивает и про платформу.
 */
function platformHierarchy(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    classes: readonly IFoundDeclaration[],
    root: IPlatformClass
): IQueryAnswer {
    const both = !args.up && !args.down;
    const lines: IQueryLine[] = [];
    const ancestors = args.up || both ? platformAncestors(root).slice(1).reverse() : [];

    ancestors.forEach((item, depth) => lines.push({
        file: "",
        line: 0,
        text: platformClassText(item),
        depth,
        note: "ancestor"
    }));
    lines.push({
        file: "",
        line: 0,
        text: platformClassText(root),
        depth: ancestors.length,
        note: "self"
    });

    let platformCount = 0;
    let projectCount = 0;

    if (args.down || both) {
        const descend = (parent: string, depth: number, seen: Set<string>): void => {
            for (const item of platformChildren(parent)) {
                const own = normalizeIdentifier(item.name);

                if (!seen.has(own)) {
                    platformCount++;
                    lines.push({
                        file: "",
                        line: 0,
                        text: platformClassText(item),
                        depth,
                        note: "descendant"
                    });
                    descend(item.name, depth + 1, new Set([...seen, own]));
                }
            }

            for (const item of classes) {
                const base = item.declaration.baseClassName;
                const own = normalizeIdentifier(item.declaration.name);

                if (
                    base &&
                    normalizeIdentifier(base) === normalizeIdentifier(parent) &&
                    !seen.has(own)
                ) {
                    projectCount++;
                    lines.push({
                        ...declarationLine(catalog, item),
                        depth,
                        note: "descendant"
                    });
                    descend(item.declaration.name, depth + 1, new Set([...seen, own]));
                }
            }
        };

        descend(root.name, ancestors.length + 1, new Set([normalizeIdentifier(root.name)]));
    }

    const parts = [root.name + ": класс платформы, Import " + root.module];

    if (args.up || both) {
        parts.push("предков " + ancestors.length);
    }

    if (args.down || both) {
        parts.push("наследников в платформе " + platformCount + ", в проекте " + projectCount);
    }

    return {
        summary: [parts.join(", ") + "; " + searched(catalog)],
        lines
    };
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
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    const found = findDefinitions(args, catalog, name);
    const describe = (item: IFoundDeclaration): string => {
        const line = declarationLine(catalog, item);

        return line.file + ":" + line.line + "  " + line.text;
    };

    if (found.length === 0) {
        throw new QueryError("объявление не найдено: " + name, 1);
    }

    /*
     * Какое из одноимённых: с --in — первое видимое (своё заслоняет
     * импортированное), без него — единственное видимое через Import.
     */
    const own = args.inFile && resolveFile(args.inFile, args, catalog);
    const inOwn = found.filter(item => item.file === own);
    const visible = found.filter(item => !item.hidden);
    const targets = inOwn.length > 0
        ? inOwn
        : visible.length > 0 ? visible : found;

    if (targets.length > 1) {
        throw new QueryError(
            "имя объявлено в нескольких местах, уточните --in <файл>:\n" +
            targets.map(item => "  " + describe(item)).join("\n")
        );
    }

    const { declaration, file: absolute } = targets[0];
    const others = found.filter(item => item !== targets[0]);

    if (args.impact) {
        return withRelations(args, catalog, session, async relations => {
            const { summary, lines } = relations.impact(
                absolute, declaration, args.limit, args.folder
            );

            return {
                summary: [describe(targets[0]), ...summary],
                lines: lines.map(textLine)
            };
        });
    }

    return withReferences(args, catalog, session, async search =>
        referenceAnswer(
            catalog,
            targets[0],
            describe(targets[0]),
            others,
            await search.project().findReferences(
                absolute,
                declaration.selectionStart,
                search.referenceIndex,
                search.shards
            ),
            args.folder,
            args.count,
            args.listLimit
        ));
}

/** Готовая строка ответа. */
const textLine = (text: string): IQueryLine => ({ file: "", line: 0, text });

/** def --links: к каждому объявлению — его связи; первым трём, чтобы не шуметь. */
async function withLinks(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    found: IQueryAnswer,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    if (!found.lines.some(line => line.kind !== "variable")) {
        return found;
    }

    return withRelations(args, catalog, session, async relations => {
        for (const line of found.lines.slice(0, DETAILED_DECLARATIONS)) {
            if (line.offset !== undefined && line.kind !== "variable") {
                const file = path.join(catalog.contextRoot, line.file);

                line.body = [
                    ...(line.body || []),
                    ...(args.tree
                        ? relations.tree(file, line.offset, args.tree)
                        : relations.around(file, line.offset))
                ];
            }
        }

        return found;
    });
}

function withRelations(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (
        relations: import("./relations").RslRelations
    ) => Promise<IQueryAnswer>
): Promise<IQueryAnswer> {
    return withReferences(args, catalog, session, async search => {
        const graph = await search.openGraph();
        const relations = new (lazy.relations().RslRelations)({
            catalog,
            graph,
            project: search.project(),
            referenceIndex: search.referenceIndex,
            signature
        });

        if (!relations.complete()) {
            throw new GraphMissingError(
                "граф ссылок не построен или устарел: rsl-plus index build " +
                "(около минуты), в редакторе он строится сам", 1
            );
        }

        return action(relations);
    });
}

async function withReferences(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (search: ReferenceSession) => Promise<IQueryAnswer>
): Promise<IQueryAnswer> {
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
        const search = session ||
            new ReferenceSession(catalog, args.libraryPaths, indexDirectory);

        await search.openGraph();

        const result = await action(search);

        if (writable) {
            await Promise.allSettled([
                search.referenceIndex.flush(),
                search.shards.flush(),
                search.shards.graph?.flush()
            ]);
        }

        return result;
    } finally {
        lock.release();
        setRslIndexWritable(true);
    }
}

/** Найденные места строками, без самого объявления и повторов. */
function referenceAnswer(
    catalog: RslCliCatalog,
    target: IFoundDeclaration,
    title: string,
    others: readonly IFoundDeclaration[],
    locations: readonly import("vscode-languageserver").Location[],
    folder?: string,
    /*
     * Нужен только счёт: файлы не читаются. Текст строки и вызывающий
     * макрос требуют разобрать каждый файл — у execSQLselect это 3057
     * файлов и 8 секунд ради одного числа.
     */
    countOnly = false,
    listLimit?: number
): IQueryAnswer {
    const tooMany = !countOnly && listLimit !== undefined &&
        locations.length > listLimit;

    countOnly = countOnly || tooMany;

    const inside = folder && folder.replace(/\\/gu, "/")
        .replace(/^\.?\/+|\/+$/gu, "").toLowerCase() + "/";
    const files = new Map<string, {
        lines: string[];
        starts: number[];
        callers: INestedDeclaration[];
    }>();
    const seen = new Set<string>();
    const counted = new Set<string>();
    const lines: IQueryLine[] = [];

    for (const location of locations) {
        const file = fileURLToPath(location.uri);
        const { line, character } = location.range.start;
        const place = key(file) + ":" + line + ":" + character;

        if (inside && !catalog.relative(file).toLowerCase().startsWith(inside)) {
            continue;
        }

        if (
            seen.has(place) ||
            (key(file) === key(target.file) &&
                line === target.declaration.startLine &&
                character === target.declaration.startCharacter)
        ) {
            continue;
        }

        seen.add(place);

        if (countOnly) {
            counted.add(key(file));
            lines.push({
                file: catalog.relative(file),
                line: line + 1,
                text: ""
            });
            continue;
        }

        let facts = files.get(file);

        if (!facts) {
            const full = readFullDeclarations(file);
            const text = full?.source || "";
            const starts = [0];

            for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
                starts.push(at + 1);
            }

            facts = {
                lines: text.split(/\r?\n/u),
                starts,
                callers: flatten(full?.declarations || [])
                    .filter(item => item.declaration.kind === "macro")
            };
            files.set(file, facts);
        }

        const offset = (facts.starts[line] || 0) + character;
        const text = (facts.lines[line] || "").trim().replace(/\s+/gu, " ");

        lines.push({
            file: catalog.relative(file),
            line: line + 1,
            character: character + 1,
            name: target.declaration.name,
            /* Последний объемлющий в порядке обхода — самый вложенный. */
            caller: facts.callers.filter(({ declaration }) =>
                declaration.start <= offset && offset < declaration.end
            ).pop()?.path,
            text: text.length > CODE_WIDTH ? text.slice(0, CODE_WIDTH) + "…" : text
        });
    }

    const folders = new Map<string, number>();

    for (const line of lines) {
        const folder = line.file.includes("/") ? line.file.split("/")[0] : ".";

        folders.set(folder, (folders.get(folder) || 0) + 1);
    }

    const summary = [
        title,
        (inside ? "в каталоге " + inside + " " : "") +
        "использований " + lines.length + " в файлах: " +
        (countOnly ? counted.size : files.size) +
        (folders.size > 1
            ? " (" + [...folders].sort((left, right) => right[1] - left[1])
                .map(([folder, count]) => folder + " " + count).join(", ") + ")"
            : "") +
        "; объявление, комментарии и строки не считаются, вызовы через " +
        "ExecMacroFile считаются; " + searched(catalog)
    ];

    if (tooMany) {
        summary.push(
            "мест больше " + listLimit + ": список не печатается — сузьте " +
            "folder по разбивке выше"
        );
    }

    if (others.length > 0) {
        summary.push(
            "другие объявления с этим именем, их вызовы не учтены: " +
            others.map(item => catalog.relative(item.file) + ":" +
                (item.declaration.startLine + 1)).join(", ")
        );
    }

    return { summary, lines };
}

/**
 * Ссылки текстом: одинаковые строки кода — одна строка и список мест.
 *
 * Вызов журнала, вставленный в 339 файлов, иначе даёт 35 КБ повторов, и
 * вывод у агента обрезается.
 */
function groupedReferences(lines: readonly IQueryLine[]): string[] {
    /* Регистр и пробелы в RSL не значимы. */
    const groupKey = (line: IQueryLine): string =>
        line.text.toLowerCase().replace(/\s+/gu, "");
    const groups = new Map<string, IQueryLine[]>();

    for (const line of lines) {
        const group = groups.get(groupKey(line)) || [];

        group.push(line);
        groups.set(groupKey(line), group);
    }

    const result: string[] = [];
    const place = (line: IQueryLine): string => line.file + ":" + line.line +
        (line.caller ? " (" + line.caller + ")" : "");

    for (const group of groups.values()) {
        if (group.length < GROUP_FROM) {
            continue;
        }

        result.push("[" + group.length + "] " + group[0].text);

        const folders = new Map<string, string[]>();

        for (const line of group) {
            const folder = path.posix.dirname(line.file);

            folders.set(folder, [...(folders.get(folder) || []), place(line)]);
        }

        for (const places of folders.values()) {
            result.push("  " + places.join(", "));
        }
    }

    for (const line of lines) {
        if ((groups.get(groupKey(line)) || []).length < GROUP_FROM) {
            result.push(format(line, "text"));
        }
    }

    return result;
}

/* ──────────────────────────────────── index ───────────────────────────── */

async function runIndexCommand(
    args: IRslQueryArguments,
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
            linkedFiles: await linkedFiles(indexDirectory),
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

        /* catalog — без графа ссылок: когда ответа ждут сейчас. */
        if (action !== "build" && action !== "catalog") {
            throw new QueryError("ожидается status, build или clean");
        }

        return await buildIndex(
            args, indexDirectory, output, action === "build"
        );
    } catch (error) {
        output.stderr("rsl-plus index " + action + ": " + errorMessage(error));

        return error instanceof QueryError ? error.code : RSL_CHECK_EXIT.internalFailure;
    } finally {
        lock.release();
    }
}

/** Сколько файлов в сохранённом графе ссылок. */
async function linkedFiles(indexDirectory: string): Promise<number> {
    const graph = new (lazy.referenceGraph().RslReferenceGraph)();

    graph.configurePersistence(
        path.join(indexDirectory, RSL_INDEX_FILES.referenceGraph)
    );

    return graph.savedFiles();
}

/**
 * Построить или освежить индекс: тот же каталог, что пишет сервер.
 *
 * Неизменные файлы (та же дата и размер, что в индексе, или тот же хэш
 * git) не читаются.
 */
async function buildIndex(
    args: IRslQueryArguments,
    indexDirectory: string,
    output: IRslCheckOutput,
    withGraph: boolean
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
                record.fileReferences,
                record.details
            );
        }
    }

    store.retainWorkspaceFiles(uris);
    await store.flush();

    const linked = withGraph ? await buildGraph(args, indexDirectory) : 0;

    writeRslIndexManifest(indexDirectory, {
        root: normalizeRslProjectRoot(args.contextRoot),
        pluginVersion: readPluginVersion(),
        gitHead: readRslGitHead(args.contextRoot),
        verifiedAt: new Date().toISOString()
    });
    output.stderr(
        "rsl-plus: индекс готов: файлов " + files.length + ", прочитано " +
        read + (withGraph ? ", ссылки посчитаны у " + linked : "") + ", за " + ((Date.now() - started) / 1000).toFixed(1) + " с; " +
        indexDirectory
    );

    return RSL_CHECK_EXIT.ok;
}

/**
 * Досчитать граф ссылок: только у новых, изменённых и задетых ими файлов.
 *
 * Возвращает, сколько файлов пришлось посчитать.
 */
async function buildGraph(
    args: IRslQueryArguments,
    indexDirectory: string
): Promise<number> {
    const catalog = new RslCliCatalog({
        contextRoot: args.contextRoot,
        indexDirectory,
        libraryPaths: args.libraryPaths
    });

    await catalog.verifyAll(Number.POSITIVE_INFINITY);

    const session = new ReferenceSession(
        catalog, args.libraryPaths, indexDirectory
    );
    const uris = [...catalog.allRecords()].map(item => item.record.uri);
    const graph = await session.openGraph();

    await session.referenceIndex.whenLoaded();
    graph.forgetUnnamed();

    const missing = graph.missing(uris);

    if (missing.length > 0) {
        const built: IRslGraphFile[] = [];

        for await (const { file, hashes, importNames } of lazy.graphBuilder()
            .buildRslReferenceGraph({
                contextRoot: args.contextRoot,
                indexDirectory,
                libraryPaths: args.libraryPaths,
                uris: missing,
                catalog
            })) {
            built.push(file);
            session.referenceIndex.acceptScannedFacts(
                file.uri, file.fingerprint, hashes, importNames
            );
        }

        await graph.accept(built);
        await Promise.all([graph.flush(), session.referenceIndex.flush()]);
    }

    return missing.length;
}

/* ─────────────────────────────── аргументы, вывод ─────────────────────── */

function parseArguments(
    command: string,
    argv: readonly string[],
    cwd: string
): IRslQueryArguments {
    const result: IRslQueryArguments = {
        command,
        positional: [],
        contextRoot: "",
        format: "text",
        libraryPaths: [],
        closure: false,
        reverse: false,
        up: false,
        down: false,
        limit: 50,
        body: false,
        count: false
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
                const map: Record<string, IRslQueryArguments["kind"]> = {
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
            case "--body": result.body = true; break;
            case "--count": result.count = true; break;
            case "--hide-strings": result.hideStrings = true; break;
            case "--links": result.links = true; break;
            case "--impact": result.impact = true; break;
            case "--word": result.word = true; break;
            case "--tree": {
                const depth = Number(value());

                if (!Number.isInteger(depth) || depth < 1 || depth > 5) {
                    throw new QueryError("--tree: уровней от 1 до 5");
                }

                result.tree = depth;
                result.links = true;
                break;
            }
            case "--folder": result.folder = value(); break;
            case "--macro": result.macro = value(); break;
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

    /* Библиотеки проекта — раньше заданных параметром. */
    result.libraryPaths = [
        ...projectLibraryPaths(result.contextRoot),
        ...result.libraryPaths
    ];

    return result;
}

/**
 * Библиотеки проекта: из rsl-plus.json, а нет там — из настроек VS Code.
 *
 * Так агент и команды видят ту же поставку, что и редактор, и задавать её
 * второй раз не нужно. Явный rsl-plus.json сильнее: им проект фиксирует
 * библиотеки для всех, независимо от чьих-то личных настроек.
 */
export function projectLibraryPaths(root: string): string[] {
    const settings = readRslProjectSettings(
        path.join(root, "rsl-plus.json"),
        root
    );

    return settings?.libraryPaths ?? readEditorLibraryPaths(root) ?? [];
}

/** Ближайший каталог с rsl-plus.json, иначе корень git, иначе cwd. */
export function findContextRoot(cwd: string): string {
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

function requireName(args: IRslQueryArguments, what: string): string {
    const name = args.positional[0];

    if (!name) {
        throw new QueryError("не задано " + what);
    }

    return name;
}

function requireFile(args: IRslQueryArguments, catalog: RslCliCatalog): string {
    return requireFiles(args, catalog)[0];
}

function requireFiles(
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): string[] {
    if (args.positional.length === 0) {
        throw new QueryError("не задан файл");
    }

    return args.positional.map(name => resolveFile(name, args, catalog));
}

/** Файл по пути (от cwd или корня) или по имени модуля. */
function resolveFile(
    name: string,
    args: IRslQueryArguments,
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

    return moduleFile(name, catalog);
}

function moduleFile(name: string, catalog: RslCliCatalog): string {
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
        offset: declaration.selectionStart,
        kind: declaration.isMethod
            ? "method"
            : declaration.isProperty
                ? "property"
                : declaration.isConstant
                    ? "const"
                    : declaration.kind,
        name: declaration.name,
        container: container?.name,
        text: signature(declaration, container) +
            (item.inside ? "  (внутри macro " + item.inside + ")" : "")
    };
}

/** Сигнатура в виде, близком к RSL: по ней агенту понятен вызов. */
function signature(
    declaration: IRslDeclarationDescriptor,
    container?: { name: string }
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
            if (name !== "offset" && item !== undefined && item !== "") {
                value[name] = item;
            }
        }

        return JSON.stringify(value);
    }

    const indent = "  ".repeat(line.depth || 0);
    const tail = (line.importedIn
        ? "  ← " + line.importedIn + ":" + line.importLine
        : "") + (line.caller ? "  // в " + line.caller : "");

    if (!line.file) {
        return indent + line.text + tail;
    }

    const where = line.line > 0 ? line.file + ":" + line.line : line.file;

    return indent + where + "  " + line.text + tail;
}

function key(file: string): string {
    const resolved = path.resolve(file);

    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
