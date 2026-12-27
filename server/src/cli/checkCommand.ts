/*
 * Команда rsl-plus check: аргументы, проверка файлов, вывод.
 *
 * Настройки берутся из rsl-plus.json и параметров, а не из профиля VS Code:
 * результат не должен зависеть от машины. Файлы проверяет
 * application/projectAnalysis.
 */

import * as fs from "fs";
import * as path from "path";

import type { Diagnostic } from "vscode-languageserver";

import { canonicalPath } from "../core/identity/filePath";
import { isInsideRslRoot } from "../core/rslFiles";
import {
    RslProjectAnalysis,
    RslUnreadableFileError,
    type IRslAnalyzedFile
} from "../application/projectAnalysis";
import { readRslProjectConfig } from "../config/projectConfig";
import { readRslProjectSettings } from "../config/projectSettingsFile";
import { resolveRslIndexDirectory } from "../core/indexDirectory";
import type { IRslDiagnosticSettings } from "../interfaces";
import type { IIndexedModule } from "../workspaceIndex";
import { fingerprintFindings } from "../quality/fingerprint";
import { withoutStringValues } from "../quality/hiddenStrings";

/**
 * Команда `rsl-plus check`: анализ выбранных файлов вне редактора.
 *
 * Отвечает только за анализ и вывод. Ни Git, ни история, ни сравнение ревизий,
 * ни решение о судьбе merge request сюда не входят: этим занимается тот, кто
 * вызывает команду, и ему нужен разбираемый ответ, а не готовый вердикт.
 *
 * Поэтому и коды возврата не зависят от находок: ошибка в проверяемом файле —
 * это результат работы, а не сбой. Ненулевым завершается только то, что
 * помешало работе: неверные аргументы, нечитаемый файл, внутренний сбой.
 */

/** Код завершения: см. заголовок. */
import { RSL_CHECK_EXIT, type IRslCheckOutput } from "./cliOutput";
import { outputFor } from "./hiddenNumbers";
import { importSourceOf, RslCliCatalog } from "../indexing/projectCatalog";

export { RSL_CHECK_EXIT, type IRslCheckOutput };

export interface IRslCheckArguments {
    contextRoot: string;
    files: string[];
    format: "text" | "jsonl";
    summary: boolean;
    configPath?: string;
    /** Сообщения без значений строк из кода. */
    hideStrings: boolean;
    /** --library: абсолютные пути, в порядке параметров. */
    libraryPaths: string[];
}

/** Разбор аргументов; строка вместо результата — это отказ с причиной. */
export function parseRslCheckArguments(
    argv: readonly string[],
    cwd: string
): IRslCheckArguments | string {
    let contextRoot: string | undefined;
    let format: "text" | "jsonl" = "text";
    let summary = false;
    let hideStrings = false;
    let configPath: string | undefined;
    const files: string[] = [];
    const libraryPaths: string[] = [];

    for (let at = 0; at < argv.length; at++) {
        const argument = argv[at];

        switch (argument) {
            case "--context":
                contextRoot = argv[++at];

                if (!contextRoot) {
                    return "у --context нет значения";
                }

                break;
            case "--format": {
                const value = argv[++at];

                if (value !== "text" && value !== "jsonl") {
                    return "неизвестный формат: " + String(value);
                }

                format = value;
                break;
            }
            case "--summary":
                summary = true;
                break;
            case "--hide-strings":
                hideStrings = true;
                break;
            case "--config":
                configPath = argv[++at];

                if (!configPath) {
                    return "у --config нет значения";
                }

                break;
            case "--library": {
                const value = argv[++at];

                if (!value) {
                    return "у --library нет значения";
                }

                libraryPaths.push(path.resolve(cwd, value));
                break;
            }
            default:
                if (argument.startsWith("--")) {
                    return "неизвестный параметр: " + argument;
                }

                files.push(argument);
        }
    }

    if (!contextRoot) {
        return "нужен --context <корень проекта>";
    }

    if (files.length === 0) {
        /*
         * Пустой список — это не «проверить весь проект». Проверка всего
         * проекта стоит минуты, и запускать её по недосмотру нельзя.
         */
        return "нужен хотя бы один проверяемый файл";
    }

    if (summary && format === "jsonl") {
        /*
         * У машинного протокола не может быть двух разных смыслов: либо
         * записи о диагностиках, либо их отсутствие.
         */
        return "--summary несовместим с --format jsonl";
    }

    const root = canonicalPath(cwd, contextRoot);

    if (!isDirectory(root)) {
        return "каталог контекста не найден: " + contextRoot;
    }

    for (const file of files) {
        const resolved = path.resolve(root, file);

        if (!isInsideRslRoot(root, resolved)) {
            return "файл вне контекста: " + file;
        }
    }

    for (const library of libraryPaths) {
        if (!isDirectory(library)) {
            return "каталог библиотеки не найден: " + library;
        }
    }

    return {
        contextRoot: root, files, format, summary, hideStrings, configPath,
        libraryPaths
    };
}

/**
 * Итог чтения настроек.
 *
 * Настройки редактора из профиля пользователя не читаются намеренно: результат
 * команды не должен зависеть от того, кто и как настроил свой VS Code.
 *
 * Отдельный признак неудачи нужен потому, что «настроек нет» и «настройки
 * задали, а прочитать их не вышло» — разные события. Первое нормально:
 * проверки идут со значениями по умолчанию. Второе обязано останавливать
 * работу: молча пойти с умолчаниями значит незаметно включить или выключить
 * правила в CI, и увидеть это будет негде.
 */
export type RslCheckSettingsResult =
    | {
        ok: true;
        settings?: IRslDiagnosticSettings;
        /** imports.libraryPaths, относительно корня контекста. */
        libraryPaths?: string[];
        /** quality.hideStrings: то же, что --hide-strings. */
        hideStrings?: boolean;
    }
    | { ok: false };

export function loadRslCheckSettings(
    args: IRslCheckArguments,
    output: IRslCheckOutput
): RslCheckSettingsResult {
    const explicit = !!args.configPath;
    const candidate = explicit
        ? path.resolve(args.contextRoot, args.configPath as string)
        : path.join(args.contextRoot, "rsl-plus.json");

    /* Состав проекта с опечаткой в настройке был бы молча не тем. */
    const composition = readRslProjectConfig([args.contextRoot]);

    for (const problem of composition.problems) {
        output.stderr(composition.filePath + ": " + problem);
    }

    if (composition.problems.length > 0) {
        return { ok: false };
    }

    /* Разбор общий с сервером: см. config/projectSettingsFile. */
    const read = readRslProjectSettings(candidate, args.contextRoot);

    if (!read) {
        if (explicit) {
            output.stderr("Файл настроек не найден: " + candidate);

            return { ok: false };
        }

        return { ok: true };
    }

    for (const problem of read.problems) {
        output.stderr(problem);
    }

    return read.problems.length > 0
        ? { ok: false }
        : {
            ok: true,
            settings: read.diagnostics,
            libraryPaths: read.libraryPaths,
            hideStrings: read.quality?.hideStrings
        };
}

export function runRslCheck(
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput,
    /**
     * Каталог проекта, только что сверенный с диском; нет — откроется и
     * сверится, если понадобится.
     */
    catalog?: RslCliCatalog
): number {
    if (argv.includes("--help") || argv.includes("-h")) {
        output.stderr(USAGE);

        return RSL_CHECK_EXIT.ok;
    }

    const args = parseRslCheckArguments(argv, cwd);

    if (typeof args === "string") {
        output.stderr("rsl-plus check: " + args);
        output.stderr(USAGE);

        return RSL_CHECK_EXIT.badArguments;
    }

    const loaded = loadRslCheckSettings(args, output);

    if (!loaded.ok) {
        output.stderr("rsl-plus check: настройки непригодны, анализ не начат");

        return RSL_CHECK_EXIT.badArguments;
    }

    output = outputFor(args.contextRoot, output);

    const settings = loaded.settings;
    const hideStrings = args.hideStrings || loaded.hideStrings;
    const analyzed: ICheckedFile[] = [];
    /* Сначала библиотеки проекта из настроек, затем из параметров. */
    const libraryPaths = [
        ...(loaded.libraryPaths || []),
        ...(args.libraryPaths || [])
    ];
    let analysis: RslProjectAnalysis;
    /* Один на совет про Import и состав зависимостей. */
    const catalogOf = (files?: readonly string[]): RslCliCatalog =>
        catalog ??= new RslCliCatalog({
            contextRoot: args.contextRoot,
            indexDirectory: resolveRslIndexDirectory(args.contextRoot),
            files
        });
    const verified = catalog !== undefined;

    try {
        analysis = new RslProjectAnalysis({
            contextRoot: args.contextRoot,
            settings,
            libraryPaths,
            scannedLibraries: catalog?.libraries,
            files: catalog?.files,
            log: message => output.stderr(message),
            importSource: importSourceOf(
                catalogOf, message => output.stderr(message), verified
            ),
            /* Индекс ради зависимостей одного файла не открывают. */
            recordOf: file => catalog?.loadedRecord(file)
        });
        analysis.prepare();
        output.stderr(
            "Контекст: " + args.contextRoot + ", файлов проекта " +
            analysis.projectFileCount
        );

        for (const file of analysis.each(args.files)) {
            analyzed.push(checkedFile(
                file,
                analysis.module(file.file),
                args.format === "jsonl",
                hideStrings
            ));
        }
    } catch (error) {
        if (error instanceof RslUnreadableFileError) {
            output.stderr("rsl-plus check: " + error.message);

            return RSL_CHECK_EXIT.unreadableFile;
        }

        output.stderr(
            "rsl-plus check: внутренний сбой анализатора: " +
            (error instanceof Error ? error.stack || error.message : String(error))
        );

        return RSL_CHECK_EXIT.internalFailure;
    }

    output.stderr(
        "Загружено зависимостей: " + analysis.loadedDependencies
    );

    if (args.format === "jsonl") {
        writeJsonl(analyzed, output);
    } else {
        writeText(args, analyzed, output);
    }

    return RSL_CHECK_EXIT.ok;
}

interface ICheckedFile extends IRslAnalyzedFile {
    /** Номера сообщений, в том же порядке; нужны только в jsonl. */
    fingerprints: string[];
}

/** Всё, для чего нужна модель файла: дальше её в памяти уже нет. */
function checkedFile(
    file: IRslAnalyzedFile,
    module: IIndexedModule | undefined,
    numbered: boolean,
    hideStrings = false
): ICheckedFile {
    const diagnostics = hideStrings && module
        ? withoutStringValues(module, file.diagnostics)
        : file.diagnostics;

    return {
        ...file,
        diagnostics,
        fingerprints: numbered
            ? fingerprintFindings(
                file.file,
                module,
                diagnostics.map(({ code, range }) =>
                    ({ rule: String(code ?? ""), range })),
                hideStrings
            )
            : []
    };
}

const USAGE = [
    "Использование:",
    "  rsl-plus check --context <корень проекта> <файл.mac> [ещё файлы]",
    "",
    "Параметры:",
    "  --context <путь>     корень проекта: по нему разрешаются Import",
    "  --format text|jsonl  формат вывода, по умолчанию text",
    "  --summary            только счётчики по файлам (несовместим с jsonl)",
    "  --hide-strings       скрыть в сообщениях значения строк из кода",
    "  --config <путь>      файл настроек диагностик",
    "  --library <путь>     библиотека модулей вне проекта; можно несколько"
].join("\n");

const SEVERITY_LETTER = ["E", "W", "I", "H"];
const SEVERITY_NAME = ["error", "warning", "information", "hint"];

function severityIndex(diagnostic: Diagnostic): number {
    const value = diagnostic.severity ?? 1;

    return Math.min(3, Math.max(0, value - 1));
}

/** Счётчики по важности: E, W, I, H. */
function countBySeverity(diagnostics: readonly Diagnostic[]): number[] {
    const counts = [0, 0, 0, 0];

    for (const diagnostic of diagnostics) {
        counts[severityIndex(diagnostic)]++;
    }

    return counts;
}

function formatCounts(counts: readonly number[]): string {
    return SEVERITY_LETTER
        .map((letter, at) => letter + ":" + counts[at])
        .join(" ");
}

/** Сообщение в одну строку: переводы строк заменяются пробелами. */
function oneLine(message: string): string {
    return message.replace(/\s*[\r\n]+\s*/gu, " ").trim();
}

function writeText(
    args: IRslCheckArguments,
    analyzed: readonly IRslAnalyzedFile[],
    output: IRslCheckOutput
): void {
    const total = [0, 0, 0, 0];
    let incomplete = 0;
    let messages = 0;
    let omitted = 0;

    for (const file of analyzed) {
        const counts = countBySeverity(file.diagnostics);

        for (let at = 0; at < total.length; at++) {
            total[at] += counts[at];
        }

        messages += file.diagnostics.length;
        omitted += file.omitted;

        if (file.status === "incomplete") {
            incomplete++;
        }

        if (args.summary) {
            output.stdout(
                file.file + " — " + formatCounts(counts) + describeOmitted(file)
            );

            continue;
        }

        if (file.diagnostics.length === 0 && file.status === "complete") {
            /* Чистый файл с полным контекстом сказать нечего. */
            continue;
        }

        output.stdout(
            file.status === "incomplete"
                ? file.file + " (" + file.diagnostics.length + ", " +
                    describeIssues(file) + ")" + describeOmitted(file)
                : file.file + " (" + file.diagnostics.length + ")" +
                    describeOmitted(file)
        );

        for (const diagnostic of file.diagnostics) {
            output.stdout(
                "  " + (diagnostic.range.start.line + 1) + ":" +
                (diagnostic.range.start.character + 1) + "-" +
                (diagnostic.range.end.line + 1) + ":" +
                (diagnostic.range.end.character + 1) + " " +
                SEVERITY_LETTER[severityIndex(diagnostic)] + " " +
                String(diagnostic.code ?? "") + " — " +
                oneLine(diagnostic.message)
            );
        }
    }

    output.stdout(
        "Итого: файлов " + analyzed.length + ", сообщений " + messages +
        " — " + formatCounts(total) + ", неполный контекст: " + incomplete +
        (omitted > 0 ? ", не показано из-за maxProblems: " + omitted : "")
    );
}

function describeOmitted({ omitted }: IRslAnalyzedFile): string {
    return omitted > 0 ? ", не показано из-за maxProblems: " + omitted : "";
}

function describeIssues(file: IRslAnalyzedFile): string {
    const missing = file.issues
        .filter(issue => issue.code === "unresolved-import")
        .map(issue => issue.module);
    const ambiguous = file.issues
        .filter(issue => issue.code === "ambiguous-import")
        .map(issue => issue.module);
    const parts: string[] = [];

    if (missing.length > 0) {
        parts.push("не найден " + missing.join(", "));
    }

    if (ambiguous.length > 0) {
        parts.push("неоднозначен " + ambiguous.join(", "));
    }

    return "контекст неполный: " +
        (parts.length > 0 ? parts.join("; ") : "причина не установлена");
}

/** 2 — строки и столбцы с единицы, как в тексте и в `quality`. */
const SCHEMA_VERSION = 2;

function writeJsonl(
    analyzed: readonly ICheckedFile[],
    output: IRslCheckOutput
): void {
    /*
     * Корня контекста в записи нет намеренно.
     *
     * Это абсолютный путь, и один и тот же проект, проверенный в двух рабочих
     * каталогах, давал разный вывод — то есть построчное сравнение ответов
     * внешним инструментом показывало различие там, где его нет. Человеку
     * корень по-прежнему называется, но в stderr: это сведения о запуске, а не
     * о находках.
     */
    output.stdout(JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        record: "run",
        requestedFiles: analyzed.length
    }));

    let errors = 0;
    let warnings = 0;
    let information = 0;
    let hints = 0;
    let completeFiles = 0;
    let incompleteFiles = 0;
    let omitted = 0;

    for (const file of analyzed) {
        omitted += file.omitted;

        if (file.status === "complete") {
            completeFiles++;
            output.stdout(JSON.stringify({
                schemaVersion: SCHEMA_VERSION,
                record: "file",
                file: file.file,
                status: "complete",
                omitted: file.omitted
            }));
        } else {
            incompleteFiles++;
            output.stdout(JSON.stringify({
                schemaVersion: SCHEMA_VERSION,
                record: "file",
                file: file.file,
                status: "incomplete",
                omitted: file.omitted,
                issues: file.issues
            }));
        }

        for (const [index, diagnostic] of file.diagnostics.entries()) {
            const at = severityIndex(diagnostic);

            if (at === 0) {
                errors++;
            } else if (at === 1) {
                warnings++;
            } else if (at === 2) {
                information++;
            } else {
                hints++;
            }

            output.stdout(JSON.stringify({
                schemaVersion: SCHEMA_VERSION,
                record: "diagnostic",
                file: file.file,
                severity: SEVERITY_NAME[at],
                code: String(diagnostic.code ?? ""),
                fingerprint: file.fingerprints[index],
                start: {
                    line: diagnostic.range.start.line + 1,
                    column: diagnostic.range.start.character + 1
                },
                end: {
                    line: diagnostic.range.end.line + 1,
                    column: diagnostic.range.end.character + 1
                },
                message: diagnostic.message
            }));
        }
    }

    output.stdout(JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        record: "summary",
        files: analyzed.length,
        completeFiles,
        incompleteFiles,
        errors,
        warnings,
        information,
        hints,
        omitted
    }));
}

function isDirectory(target: string): boolean {
    try {
        return fs.statSync(target).isDirectory();
    } catch {
        return false;
    }
}
