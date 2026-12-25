/**
 * Облегчённый разбор текста SQL: где строки, комментарии и имена в кавычках.
 *
 * Полный разбор Oracle не нужен: проверкам важно не принять слово из строки
 * или комментария за часть запроса и не потерять имя таблицы в кавычках.
 * Разбор один на всех — места параметров, WHERE, поиск таблиц: прежде каждая
 * проверка решала это по-своему, и `update` в комментарии становился
 * изменением таблицы, а имя `"DPARTY_DBT"` пропадало вместе со строками.
 */

export interface IRslSqlCode {
    /**
     * Тот же текст той же длины: строки и комментарии — пробелами, имя в
     * двойных кавычках — словом из знаков QUOTED_SQL_NAME.
     */
    code: string;
    /** Имена в кавычках: `"ORDER"` — таблица, а не слово запроса. */
    names: readonly IRslSqlName[];
    /** Что не закрыто к концу текста. */
    open?: "string" | "name" | "comment" | "line";
    /**
     * Чем заменить этот текст, когда к нему приклеят следующий кусок: код, а
     * от незакрытого — только его начало. Длина строки или комментария
     * поэтому роли не играет.
     */
    rest: string;
}

export interface IRslSqlName {
    /** Вместе с кавычками. */
    start: number;
    end: number;
    /** Как написано, без кавычек. */
    name: string;
}

/** Знак, которым в коде записано имя в кавычках: в запросах его не бывает. */
export const QUOTED_SQL_NAME = "\uE000";
/** Знак слова: команды или имени без кавычек. */
const LETTER = "[\\p{L}\\p{N}_$#]";
/**
 * Имя в разобранном коде: слово или имя в кавычках. Это разные элементы:
 * в `update"T"` и `"A"join` пробел между ними не обязателен.
 */
export const SQL_NAME = "(?:" + LETTER + "+|" + QUOTED_SQL_NAME + "+)";
/** Имя таблицы, возможно со схемой: `bank . dparty_dbt`. */
export const SQL_TABLE_NAME =
    SQL_NAME + "(?:\\s*\\.\\s*" + SQL_NAME + ")?";

/** Слово целиком: `update`, но не начало `update_log`. */
export const sqlWord = (word: string): string =>
    "(?<!" + LETTER + ")" + word + "(?!" + LETTER + ")";

const PAIRS: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };
const START = /['"]|--|\/\*/gu;
/** Имя длиннее Oracle не примет: кавычка просто не закрыта. */
const LONGEST_NAME = 200;

export function rslSqlCode(sql: string): IRslSqlCode {
    const names: IRslSqlName[] = [];
    let code = "";
    let from = 0;

    START.lastIndex = 0;

    for (let found = START.exec(sql); found; found = START.exec(sql)) {
        const start = found.index;
        const closing = closingOf(sql, start, found[0]);
        const end = endOf(sql, start + found[0].length, found[0], closing);

        code += sql.slice(from, start);

        if (end < 0) {
            return {
                code: code + blank(sql.slice(start)),
                names,
                open: found[0] === "'" ? "string"
                    : found[0] === "\"" ? "name"
                        : found[0] === "--" ? "line" : "comment",
                rest: code + openingOf(sql.slice(start), found[0], closing)
            };
        }

        if (found[0] === "\"") {
            names.push({ start, end, name: sql.slice(start + 1, end - 1) });
            code += QUOTED_SQL_NAME.repeat(end - start);
        } else {
            code += blank(sql.slice(start, end));
        }

        from = end;
        START.lastIndex = end;
    }

    code += sql.slice(from);

    return { code, names, rest: code };
}

function closingOf(sql: string, start: number, opening: string): string {
    if (opening === "--") {
        return "\n";
    }

    if (opening === "/*") {
        return "*/";
    }

    /* `q'[…]'` — строка, внутри которой апостроф ничего не значит. */
    const bracket = opening === "'" && /(?:^|[^\p{L}\p{N}_$#])q$/iu
        .test(sql.slice(Math.max(0, start - 2), start))
        ? sql[start + 1] : undefined;

    return bracket === undefined
        ? opening : (PAIRS[bracket] ?? bracket) + "'";
}

/** Где кончается строка, имя или комментарий; −1 — не закрыты. */
function endOf(
    sql: string,
    from: number,
    opening: string,
    closing: string
): number {
    if (opening === "'" && closing === "'") {
        for (let at = sql.indexOf("'", from); at >= 0;
            at = sql.indexOf("'", at + 2)) {
            /* `''` — апостроф внутри строки. */
            if (sql[at + 1] !== "'") {
                return at + 1;
            }
        }

        return -1;
    }

    /* У `q'[` первый знак после апострофа — ещё начало, а не конец. */
    const end = sql.indexOf(closing, opening === "'" ? from + 1 : from);

    return end < 0 ? -1 : end + closing.length;
}

/** Самое короткое начало, после которого следующий кусок читается так же. */
function openingOf(text: string, opening: string, closing: string): string {
    if (opening === "\"") {
        return text.length > LONGEST_NAME ? opening : text;
    }

    if (opening === "--" || closing === "'") {
        return opening;
    }

    /* `*` или `]` в конце куска: закрывающий знак может начинать следующий. */
    const start = opening === "'" ? text.slice(0, 2) : opening;

    return start + (text.length > start.length && text.endsWith(closing[0])
        ? closing[0] : "");
}

/**
 * Переводы строк остаются: по ним считают номер строки. Длина — в тех же
 * единицах, что и смещения: `🙂` занимает два знака.
 */
function blank(text: string): string {
    return text.replace(/[^\n]/g, " ");
}
