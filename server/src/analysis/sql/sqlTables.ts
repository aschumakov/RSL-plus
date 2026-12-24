import {
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { UNKNOWN_SQL } from "./sqlBinding";
import { concatenation, targetOf } from "./sqlText";

/**
 * Что код делает с таблицей: меняет, читает или только называет.
 *
 * Таблица стоит в тексте запроса, и действие видно по словам перед ней:
 * `insert into`, `update`, `from`. Запрос склеивают из кусков, поэтому
 * смотрят на весь текст слева, а не на одну строку. Вторая дорога — файл
 * RSL: `file acc (accblnc) write` или `TBFile("accblnc.dbt")` открывает ту
 * же таблицу без SQL.
 */
export type RslTableAction =
    "insert" | "update" | "delete" | "merge" | "truncate" | "read" |
    "file" | "file write" | "mention";

export interface IRslTableUse {
    action: RslTableAction;
    /** С нуля. */
    line: number;
}

export interface IRslTableNames {
    /** Имена в тексте запроса. */
    sql: readonly string[];
    /** Имя файла RSL: `accblnc` у таблицы daccblnc_dbt. */
    file?: string;
}

/** Действия, которые меняют таблицу. */
export const RSL_TABLE_WRITES: ReadonlySet<RslTableAction> = new Set([
    "insert", "update", "delete", "merge", "truncate", "file write"
] as const);

/** `daccblnc_dbt`, `accblnc` и `accblnc.dbt` — одна таблица. */
export function rslTableNames(written: string): IRslTableNames {
    const name = written.trim().toLowerCase().replace(/^.*[\\/]/u, "")
        .replace(/\.dbt$/u, "");
    const file = /^d(.+)_dbt$/u.exec(name)?.[1];

    return file
        ? { sql: [name], file }
        : { sql: [name, "d" + name + "_dbt"], file: name };
}

const LETTER = "[\\p{L}\\p{N}_$#]";
/** Действие — последние слова перед таблицей, возможно со схемой. */
const ACTION = new RegExp(
    "(?<!" + LETTER + ")(insert\\s+into|merge\\s+into|update|" +
    "delete(?:\\s+from)?|truncate\\s+table|into)\\s+(?:[\\w$#]+\\.)?\"?$",
    "iu"
);
/** Слова, с которых начинается часть запроса. */
const CLAUSE = new RegExp(
    "(?<!" + LETTER + ")(select|from|join|using|where|set|values|into|on|" +
    "order|group|having|update|delete|begin|then|loop)(?!" + LETTER + ")",
    "giu"
);
const SOURCES = new Set(["from", "join", "using"]);
/** Комментарий и подсказка оптимизатору стоят между словами запроса. */
const COMMENT = /\/\*[\s\S]*?\*\//gu;
/** Перенос строки в литерале: `\` в конце строки и `\n`. */
const BREAK = /\\(?:\r?\n|[nrt])/gu;
/** Столько текста перед таблицей хватает, чтобы узнать действие. */
const NEAR = 4000;

export function findRslTableUses(
    /** Без пробелов и комментариев. */
    tokens: readonly IRslToken[],
    names: IRslTableNames
): IRslTableUse[] {
    const table = new RegExp(
        "(?<!" + LETTER + ")(?:" + names.sql.map(escaped).join("|") + ")" +
        "(?!" + LETTER + "|\\.\\w)",
        "giu"
    );
    const uses: IRslTableUse[] = [];
    /** Чем кончается текст, который собирают в переменной. */
    const tails = new Map<string, string>();
    let next = 0;

    tokens.forEach((token, at) => {
        if (names.file && token.kind === "identifier") {
            const opened = openedFile(tokens, at, names.file);

            if (opened) {
                uses.push({ action: opened, line: token.line });
            }
        }

        if (at < next || !isText(token)) {
            return;
        }

        const parts = concatenation(tokens, at);
        const target = targetOf(tokens, parts[0][0]);
        /* `sql = sql + "…"`: первым слагаемым — то, что уже собрали. */
        const continued = target !== "" &&
            wordOf(tokens[parts[0][0]]) === target;
        let before = continued ? tails.get(target) || UNKNOWN_SQL : "";

        next = parts[parts.length - 1][1];

        for (const [from, to] of continued ? parts.slice(1) : parts) {
            if (to !== from + 1 || !isText(tokens[from])) {
                before += UNKNOWN_SQL;
                continue;
            }

            const text = tokens[from].raw.slice(1, -1);

            for (const found of text.matchAll(table)) {
                uses.push({
                    action: actionOf(before + text.slice(0, found.index)),
                    line: tokens[from].line +
                        (text.slice(0, found.index).match(/\n/gu)?.length || 0)
                });
            }

            before = (before + text).slice(-NEAR);
        }

        if (target) {
            tails.set(target, before);
        }
    });

    return uses;
}

function isText(token: IRslToken): boolean {
    return token.kind === "string" || token.kind === "square";
}

function actionOf(before: string): RslTableAction {
    const text = before.slice(-NEAR).replace(BREAK, " ").replace(COMMENT, " ");
    const written = ACTION.exec(text)?.[1].toLowerCase().split(/\s/u)[0];

    /* `insert all into a into b`: у второй таблицы слово insert — раньше. */
    if (written === "into") {
        return /(?:^|\W)insert\s+(?:all|first)\s/iu.test(text)
            ? "insert"
            : "mention";
    }

    if (written) {
        return written as RslTableAction;
    }

    const clause = [...text.matchAll(CLAUSE)].pop()?.[1].toLowerCase();

    return clause && SOURCES.has(clause) ? "read" : "mention";
}

/** `file acc ("accblnc.dbt") key 0 write` и `TBFile("accblnc.dbt", "W")`. */
function openedFile(
    tokens: readonly IRslToken[],
    at: number,
    file: string
): RslTableAction | undefined {
    const word = wordOf(tokens[at]);
    const open = word === "file" ? at + 2 : word === "tbfile" ? at + 1 : -1;

    if (
        open < 0 || !isSymbolToken(tokens[open], "(") || !tokens[open + 1] ||
        rslTableNames(normalizeIdentifier(
            tokens[open + 1].value.replace(/^"|"$/gu, "")
        )).file !== file
    ) {
        return undefined;
    }

    if (word === "tbfile") {
        const mode = isSymbolToken(tokens[open + 2], ",")
            ? tokens[open + 3]?.value.replace(/"/gu, "").toLowerCase()
            : "";

        return mode && /w/u.test(mode) ? "file write" : "file";
    }

    let next = open;

    while (next < tokens.length && !isSymbolToken(tokens[next], ")")) {
        next++;
    }

    for (next++; next < tokens.length; next++) {
        const mode = wordOf(tokens[next]);

        if (mode === "write") {
            return "file write";
        }

        if (!FILE_MODES.has(mode) && tokens[next].kind !== "number") {
            break;
        }
    }

    return "file";
}

const FILE_MODES = new Set(["key", "mem", "normal", "sort", "txt", "append"]);

const escaped = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
