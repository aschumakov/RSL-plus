/*
 * Ошибки, которые видны по самому тексту запроса, без базы.
 *
 * Запрос собирают из строк, и редактор не подсвечивает потерянный пробел,
 * лишнюю запятую или лишнее значение в INSERT. Oracle отвергает такой запрос
 * всегда, а узнают об этом при запуске.
 */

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

const LETTER = /[\p{L}\p{N}_$#]/u;
const FIRST_WORD = /^[\p{L}\p{N}_$#]+/u;
/** Слова, с которых начинают следующую строку запроса. */
const STARTS = /^(?:from|where|and|order|group|union|having|values|inner|left)(?=[\s(]|$)/iu;
/** Слова, после которых строку обрывают. */
const ENDS = /^(?:select|from|where|and|by|values|join)$/iu;
const FROM_BEFORE = /(?:^|[^\p{L}\p{N}_$#])from$/iu;
const FROM_AFTER = /^from(?:[^\p{L}\p{N}_$#]|$)/iu;
const LEVELS = new RegExp(
    "[()]|" + sqlWord("select") + "|" + sqlWord("from"), "giu"
);
/** Дальше таблица или ещё слово: слипшееся уже не псевдоним перед FROM. */
const HAS_TABLE = new RegExp(
    "^\\s*[\\w.$#]+(?:_dbt\\b|\\s+(?!(?:from|into|bulk)\\b)[\\w$#])", "iu"
);
/** Столько хватает, чтобы это увидеть. */
const TAIL = 200;
const SQL_WORDS = /(?:^|\s)(?:select|from|where|update|insert|delete|merge)\s/iu;

/**
 * Какое слово получится на стыке двух строк; undefined — стык обычный.
 *
 * Запрос ли это, по двум строкам не узнать: см. gluedPlaces. После числа
 * молчит: `= 1and` Oracle разбирает верно.
 */
export function gluedWord(left: string, right: string): string | undefined {
    const end = lastWord(left);
    const start = end && FIRST_WORD.exec(right)?.[0];

    return start && (STARTS.test(right) || ENDS.test(end))
        ? end + start
        : undefined;
}

/**
 * Что сделала склейка в этом месте с готовым текстом.
 *
 * broken — запрос остался без FROM и не выполнится. possible — слово может
 * быть и частью имени: `"select" + "ion"`. undefined — всё в порядке: так же
 * собирают и имя, `"t_" + "order"`.
 *
 * В строке SQL и в комментарии слово — просто текст. А когда у SELECT есть и
 * другой FROM, на стыке разорвано имя: `"select from" + "age from dual"`.
 * Считаются они в своих скобках: `extract(year from d)` запросу не замена.
 * Текст разбирается один раз, сколько бы стыков в нём ни было.
 */
export function gluedPlaces(
    sql: string
): (at: number) => "broken" | "possible" | undefined {
    if (!SQL_WORDS.test(sql)) {
        return () => undefined;
    }

    const { code } = rslSqlCode(sql);
    const root = { missing: 0 };
    const open = [root];
    /** С какого места какие скобки действуют. */
    const levels = [{ from: 0, level: root }];

    for (const { 0: word, index } of code.matchAll(LEVELS)) {
        if (word === "(") {
            open.push({ missing: 0 });
        } else if (word === ")") {
            /* Лишняя закрывающая: начало запроса неизвестно. */
            open.length > 1 ? open.pop() : open.splice(0, 1, { missing: 0 });
        } else {
            open[open.length - 1].missing += /^s/iu.test(word) ? 1 : -1;
            continue;
        }

        levels.push({ from: index + 1, level: open[open.length - 1] });
    }

    const lacksFrom = (at: number): boolean => {
        let low = 0;
        let high = levels.length - 1;

        while (low < high) {
            const middle = (low + high + 1) >> 1;

            if (levels[middle].from <= at) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }

        return levels[low].level.missing > 0;
    };

    /* FROM могли подставить дальше: `"1 as valid" + "from " + suffix`. */
    const isKnown = !sql.includes(UNKNOWN_SQL);
    const isName = (at: number): boolean =>
        sql[at - 1] === "_" || sql[at] === "_";

    return at => {
        if (code[at - 1] !== sql[at - 1] || code[at] !== sql[at]) {
            return undefined;
        }

        const isAfter = FROM_AFTER.test(sql.slice(at, at + 5));

        if (isAfter || FROM_BEFORE.test(sql.slice(Math.max(0, at - 5), at))) {
            const tail = sql.slice(isAfter ? at + 4 : at, at + TAIL);

            return !lacksFrom(at)
                ? undefined
                : isKnown || HAS_TABLE.test(tail) ? "broken" : "possible";
        }

        return isName(at) ? undefined : "possible";
    };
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
