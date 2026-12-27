import * as fs from "fs";

import {
    findRslTableUses,
    RSL_TABLE_WRITES,
    rslTableNames,
    type IRslTableNames,
    type RslTableAction
} from "../../analysis/sql/sqlTables";
import { clip } from "../../core/accountNumbers";
import { decodeRslSourceText } from "../../core/textDecoding";
import type { RslCliCatalog } from "../../indexing/projectCatalog";
import { lexRsl, syntaxTokens } from "../../parsing/lexer";
import { searched } from "../declarations";
import {
    folderScope, type IRslQueryArguments, QueryError, scopeFiles, skippedBefore
} from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";
import { searchRslText } from "../textSearch";
import { enclosingMacro } from "./text";

/**
 * Команда table: кто меняет таблицу базы и кто её читает.
 */

const TITLES: Partial<Record<RslTableAction, string>> = {
    file: "файл RSL",
    "file write": "файл RSL, на запись",
    mention: "только имя"
};
/** Имя, под которым таблицу открывают файлом, бывает и простым словом. */
const OPENS_FILE = /(?<![\p{L}\p{N}_])(?:tb)?file(?![\p{L}\p{N}_])/giu;

interface IFoundUse {
    file: string;
    action: RslTableAction;
    line: number;
    code: string;
}

export function tableUses(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    table: string
): IQueryAnswer {
    const names = rslTableNames(table);

    if ((names.file || "").length < 3) {
        throw new QueryError("имя таблицы — не короче трёх знаков");
    }

    const column = args.column ? columnPattern(args.column) : undefined;
    const inside = folderScope(args.folder, catalog);
    const files = scopeFiles(inside, catalog);
    const parsed: Parameters<typeof enclosingMacro>[0] = new Map();
    const found: IFoundUse[] = [];

    for (const file of searchRslText(
        files, [...names.sql, names.file || ""], 0, true
    ).perFile.keys()) {
        const source = decodeRslSourceText(fs.readFileSync(file));

        if (!mayUse(source, names)) {
            continue;
        }

        const lines = source.split(/\r\n|\r|\n/u);

        for (const { action, line, sql } of findRslTableUses(
            /* SQL в `[ ... ]` — тоже запрос: значимые токены его отбрасывают. */
            syntaxTokens(lexRsl(source).tokens), names
        )) {
            if (!column || sql && column.test(sql)) {
                found.push({ file, action, line, code: lines[line].trim() });
            }
        }
    }

    const isRead = ({ action }: { action: RslTableAction }): boolean =>
        action === "read" || action === "file";
    const writes = found.filter(item => RSL_TABLE_WRITES.has(item.action));
    const reads = found.filter(isRead);
    const rest = found.filter(item => item.action === "mention");
    const count = (items: typeof found): string => items.length +
        (items.length > 0
            ? " в файлах: " + new Set(items.map(item => item.file)).size
            : "");
    const byFile = (left: IFoundUse, right: IFoundUse): number =>
        left.file < right.file ? -1 : left.file > right.file ? 1 : 0;

    /* Кто меняет — показать всех; читают иную таблицу в тысяче мест. */
    const all = [
        ...writes.sort(byFile), ...reads.sort(byFile), ...rest.sort(byFile)
    ];
    const skip = skippedBefore(args, all.length);
    const last = Math.min(all.length, skip +
        (args.page ? args.limit : writes.length + args.limit));
    const shown = all.slice(skip, last);

    return {
        summary: [
            names.sql.join(" или ") +
            (args.column ? ", в запросе есть " + args.column : "") + (inside ? " " + inside.title : "") +
            ": меняют мест " + count(writes) + "; читают " + count(reads) +
            (rest.length > 0 ? "; просто названа " + count(rest) : "") + "; " +
            (inside ? "просмотрено файлов: " + files.length : searched(catalog)),
            "процедуры базы и имя таблицы, собранное на ходу, не видны",
            ...(shown.length < found.length
                ? ["показаны " + (skip + 1) + "–" + last +
                    ", сначала те, кто меняет; читающие по каталогам: " +
                    byFolder([...reads, ...rest]
                        .map(item => catalog.relative(item.file)))]
                : [])
        ],
        lines: shown.map(({ file, action, line, code }): IQueryLine => ({
            file: catalog.relative(file),
            line: line + 1,
            text: (TITLES[action] || action) + "  " +
                clip(code, 140),
            caller: enclosingMacro(parsed, file, line)
        })),
        next: args.page && last < all.length ? args.page + 1 : undefined
    };
}

/** Колонка целым словом: `t_name` без `t_nameaccount`. */
function columnPattern(column: string): RegExp {
    return new RegExp("(?<![\\p{L}\\p{N}_$#])" +
        column.trim().replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") +
        "(?![\\p{L}\\p{N}_$#])", "iu");
}

/** Стоит ли разбирать файл: простое слово `party` есть почти везде. */
function mayUse(source: string, names: IRslTableNames): boolean {
    const text = source.toLowerCase();

    return names.sql.some(name => text.includes(name)) ||
        [...source.matchAll(OPENS_FILE)].some(({ index }) =>
            text.slice(index, index + 200).includes(names.file || ""));
}

function byFolder(files: readonly string[]): string {
    const counts = new Map<string, number>();

    for (const file of files) {
        const folder = file.split("/").slice(0, -1).join("/") || ".";

        counts.set(folder, (counts.get(folder) || 0) + 1);
    }

    return [...counts].sort((left, right) => right[1] - left[1]).slice(0, 15)
        .map(([folder, count]) => folder + " " + count).join(", ");
}
