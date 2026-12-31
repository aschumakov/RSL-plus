import * as path from "path";

import type { IRslQueryArguments } from "./queryArguments";
import { addToGroup } from "../core/groups";

/**
 * Ответ команды: строки и их печать.
 */

/** Столько одинаковых строк refs сводится в одну со списком мест. */
const GROUP_FROM = 5;

/** Строка ответа: путь, строка (с 1), что там. */
export interface IQueryLine {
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
export interface IQueryAnswer {
    summary: string[];
    lines: IQueryLine[];
    /** Номер следующей страницы, если показано не всё. */
    next?: number;
}

export function renderText(
    args: IRslQueryArguments,
    { summary, lines, next }: IQueryAnswer
): string[] {
    const shown = args.count ? [] : lines;

    return [
        ...summary.map(line => "# " + line),
        ...(args.command === "refs" && !args.impact ? groupedReferences(shown) : shown.flatMap(
            line => [format(line, "text"), ...(line.body || [])]
        )),
        ...next && !args.count
            ? ["… дальше — page: " + next + "; или сузьте folder"]
            : []
    ];
}

/** Готовая строка ответа. */
export const textLine = (text: string): IQueryLine => ({ file: "", line: 0, text });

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

            addToGroup(folders, folder, place(line));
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

export function format(line: IQueryLine, kind: "text" | "jsonl"): string {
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
