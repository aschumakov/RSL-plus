/*
 * Ошибки, которые видны по самому тексту запроса, без базы.
 *
 * Запрос собирают из строк, и редактор не подсвечивает потерянный пробел,
 * лишнюю запятую или лишнее значение в INSERT. Oracle отвергает такой запрос
 * всегда, а узнают об этом при запуске.
 */

import type { IRslToken } from "../../parsing/lexer";
import { UNKNOWN_SQL } from "./sqlBinding";
import { rslSqlCode, SQL_TABLE_NAME, sqlWord } from "./sqlLexer";

export type SqlMistake =
    /** `t_sum = 1, where`: запятая, за которой ничего не идёт. */
    | { kind: "comma"; before: string }
    /** `and and`, `where order by`: между словами нет условия. */
    | { kind: "condition"; words: string }
    /** Колонок и значений в INSERT не поровну. */
    | { kind: "insert"; columns: number; values: number };

const NEXT_PART = "where|from|(?:order|group)\\s+by|union|having";
const COMMA = new RegExp(",\\s*(\\)|" + sqlWord("(?:" + NEXT_PART + ")") + ")", "giu");
const NO_CONDITION = new RegExp(
    sqlWord("(?:where|and|or)") + "\\s+(?:" +
        sqlWord("(?:where|and|or|(?:order|group)\\s+by|union)") + "|\\))",
    "giu"
);
const INSERT = new RegExp(
    sqlWord("insert") + "\\s+into\\s+" + SQL_TABLE_NAME + "\\s*(?=\\()", "giu"
);
const VALUES = /^\s*values\s*(?=\()/iu;

/** Первая ошибка текста; undefined — её нет или о ней нельзя судить. */
export function findSqlMistake(sql: string): SqlMistake | undefined {
    const { code, open } = rslSqlCode(sql);

    if (open) {
        return undefined;
    }

    /* Строки и комментарии в коде — пробелы: `, 'X')` ошибкой не считается. */
    const find = (pattern: RegExp): RegExpExecArray | undefined =>
        [...code.matchAll(pattern)].find(match => match[0] ===
            sql.slice(match.index, match.index + match[0].length));
    const comma = find(COMMA);

    if (comma) {
        return { kind: "comma", before: comma[1].replace(/\s+/gu, " ").toUpperCase() };
    }

    const condition = find(NO_CONDITION);

    if (condition) {
        return {
            kind: "condition",
            words: condition[0].replace(/\s+/gu, " ").toUpperCase()
        };
    }

    for (const match of code.matchAll(INSERT)) {
        const columns = listAt(code, match.index + match[0].length);
        const values = columns && VALUES.exec(code.slice(columns.end));
        const given = values &&
            listAt(code, columns.end + values[0].length);

        if (given && given.count !== columns.count) {
            return { kind: "insert", columns: columns.count, values: given.count };
        }
    }

    return undefined;
}

/** Сколько частей в скобках; undefined — не закрыты или известны не все. */
function listAt(
    code: string,
    open: number
): { count: number; end: number } | undefined {
    let depth = 0;
    let count = 1;

    for (let at = open; at < code.length; at++) {
        const char = code[at];

        if (char === UNKNOWN_SQL) {
            return undefined;
        } else if (char === "(") {
            depth++;
        } else if (char === ")") {
            depth--;

            if (depth === 0) {
                return { count, end: at + 1 };
            }
        } else if (char === "," && depth === 1) {
            count++;
        }
    }

    return undefined;
}

export interface IGluedSql {
    /** Строка, перед которой потерян пробел. */
    token: IRslToken;
    /** Что получилось: `t_legalformfrom`. */
    word: string;
}

const LETTER = /[\p{L}\p{N}_$#]/u;
const FIRST_WORD = /^[\p{L}\p{N}_$#]+/u;
/** Слова, с которых начинают следующую строку запроса. */
const STARTS = /^(?:from|where|and|order|group|union|having|values|inner|left)(?=[\s(]|$)/iu;
/** Слова, после которых строку обрывают. */
const ENDS = /^(?:select|from|where|and|by|values|join)$/iu;
const SQL_WORDS = /(?:^|\s)(?:select|from|where|update|insert|delete|merge)\s/iu;

/**
 * Слово запроса слиплось с соседней строкой: `"… p.t_id" + "from …"`.
 *
 * После числа молчит: `= 1and` Oracle разбирает верно.
 */
export function findGluedSql(tokens: readonly IRslToken[]): IGluedSql[] {
    const result: IGluedSql[] = [];

    for (let at = 0; at < tokens.length - 1; at++) {
        if (tokens[at].kind !== "string") {
            continue;
        }

        const next = isSymbol(tokens[at + 1], "+") ? at + 2 : at + 1;

        if (tokens[next]?.kind !== "string") {
            continue;
        }

        const left = lastWord(tokens[at].value);
        const right = left && FIRST_WORD.exec(tokens[next].value)?.[0];

        if (
            left && right &&
            (STARTS.test(tokens[next].value) || ENDS.test(left)) &&
            isSqlCode(tokens, at, next)
        ) {
            result.push({ token: tokens[next], word: left + right });
        }
    }

    return result;
}

/** Слово, которым кончается строка; число — не слово. */
function lastWord(text: string): string {
    let from = text.length;

    /* Почти все строки запроса кончаются пробелом: им хватает этой проверки. */
    while (from > 0 && text[from - 1] !== " " && LETTER.test(text[from - 1])) {
        from--;
    }

    return /^\p{N}/u.test(text.slice(from, from + 1)) ? "" : text.slice(from);
}

const isSymbol = (token: IRslToken | undefined, raw: string): boolean =>
    token?.kind === "symbol" && token.raw === raw;

/** Стык стоит в запросе, а не в обычном тексте и не в строке SQL. */
function isSqlCode(
    tokens: readonly IRslToken[],
    left: number,
    right: number
): boolean {
    let before = "";
    let first = left;

    for (let depth = 0; first >= 0; first--) {
        const token = tokens[first];

        if (isSymbol(token, ")")) {
            depth++;
        } else if (isSymbol(token, "(")) {
            depth--;
        }

        if (depth < 0 || depth === 0 && token.kind === "symbol" &&
            /^[;,=]$/u.test(token.raw)) {
            break;
        }

        if (depth === 0) {
            before = (token.kind === "string"
                ? token.value
                : isSymbol(token, "+") ? "" : UNKNOWN_SQL) + before;
        }
    }

    return SQL_WORDS.test(before + tokens[right].value + " ") &&
        !rslSqlCode(before).open;
}
