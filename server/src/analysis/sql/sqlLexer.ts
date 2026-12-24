/**
 * Облегчённый разбор текста SQL: где строки, комментарии и имена в кавычках.
 *
 * Полный разбор Oracle не нужен: проверкам важно не принять слово из строки
 * или комментария за часть запроса и не потерять имя таблицы в кавычках.
 * Прежде каждая проверка решала это сама и по-своему — `update` в
 * комментарии становился изменением таблицы, а имя `"DPARTY_DBT"` пропадало
 * вместе со строками.
 */

export interface IRslSqlCode {
    /**
     * Тот же текст той же длины: строки и комментарии — пробелами, у имён в
     * двойных кавычках кавычки — пробелами, само имя остаётся.
     */
    code: string;
    /** Строка или комментарий не закрыты: что дальше, неизвестно. */
    unclosed: boolean;
}

const PAIRS: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };

/** Код запроса без строк и комментариев; смещения не меняются. */
export function rslSqlCode(sql: string): IRslSqlCode {
    let code = "";
    let at = 0;

    while (at < sql.length) {
        const char = sql[at];
        const next = sql[at + 1];
        let end: number;

        if (char === "-" && next === "-") {
            const line = sql.indexOf("\n", at);

            end = line < 0 ? sql.length : line;
        } else if (char === "/" && next === "*") {
            const close = sql.indexOf("*/", at + 2);

            if (close < 0) {
                return { code: code + blank(sql.slice(at)), unclosed: true };
            }

            end = close + 2;
        } else if (char === "'") {
            end = endOfString(sql, at);

            if (end < 0) {
                return { code: code + blank(sql.slice(at)), unclosed: true };
            }
        } else if (char === "\"") {
            const close = sql.indexOf("\"", at + 1);

            if (close < 0) {
                return { code: code + blank(sql.slice(at)), unclosed: true };
            }

            /* Имя остаётся, кавычки — нет: `"BANK"."T"` → ` BANK . T `. */
            code += " " + sql.slice(at + 1, close) + " ";
            at = close + 1;
            continue;
        } else {
            code += char;
            at++;
            continue;
        }

        code += blank(sql.slice(at, end));
        at = end;
    }

    return { code, unclosed: false };
}

/** Где кончается строка в апострофах; `''` внутри и `q'[…]'`. */
function endOfString(sql: string, start: number): number {
    if (/(?:^|[^\p{L}\p{N}_$#])q$/iu.test(sql.slice(Math.max(0, start - 2), start))) {
        const open = sql[start + 1];
        const close = (PAIRS[open] ?? open) + "'";
        const end = sql.indexOf(close, start + 2);

        return end < 0 ? -1 : end + close.length;
    }

    for (let at = start + 1; at < sql.length; at++) {
        if (sql[at] === "'") {
            if (sql[at + 1] === "'") {
                at++;
                continue;
            }

            return at + 1;
        }
    }

    return -1;
}

/** Переводы строк остаются: по ним считают номер строки. */
function blank(text: string): string {
    return text.replace(/[^\n]/gu, " ");
}

/**
 * Имя таблицы в начале кода: `bank . dparty_dbt`, `"BANK"."T"` уже без
 * кавычек. Пробелы вокруг точки — тоже имя со схемой.
 */
export const RSL_SQL_TABLE_NAME =
    "[\\p{L}\\p{N}_$#]+(?:\\s*\\.\\s*[\\p{L}\\p{N}_$#]+)?";
