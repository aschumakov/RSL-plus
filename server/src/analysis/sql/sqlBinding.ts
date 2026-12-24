/**
 * Места параметров в тексте SQL и то, что в них попадёт.
 *
 * RSD связывает параметры ПО ПОРЯДКУ, имя роли не играет. Проверено запуском:
 *
 *     select :a || :b,  параметры b="B", a="A"   → "BA"
 *     select :a || :a,  параметры a="A", b="b"   → "Ab"
 *     select :a || :a,  параметр  a="A"          → "AA"
 *     select :a,        параметры a="A", b="B"   → "A"
 *     select :a || :b,  параметр  a="A"          → ошибка
 *     select :a || :a || :b,  параметры a, b     → ошибка: `b` ушёл во
 *                                                  второе `:a`
 *     select :a || :b,  параметры a="1", a="2"   → ошибка
 *
 * То есть повторное имя — отдельное место, но без своего параметра оно
 * берёт значение первого. Лишний параметр в конце ни на что не влияет, а
 * лишний в середине сдвигает все следующие. Два параметра с одним именем
 * роняют запрос, даже когда их ровно столько, сколько мест.
 */

/** Кусок текста, который известен только при выполнении. */
import { RSL_SQL_TABLE_NAME, rslSqlCode } from "./sqlLexer";

export const UNKNOWN_SQL = "\u0001";

export interface ISqlPlaces {
    /** Имена по порядку, без двоеточия и в нижнем регистре; "?" — без имени. */
    names: readonly string[];
    /** В тексте есть неизвестные куски: в них тоже могут быть места. */
    partial: boolean;
    /** Кавычка или комментарий не закрыты: что идёт дальше, неизвестно. */
    unclear: boolean;
    /** Блок PL/SQL: повторное имя там может занимать одно место. */
    block: boolean;
}

/** Переданный параметр: `SqlParam("имя", значение)`. */
export interface ISqlParameter {
    /** Как назван, без двоеточия; undefined — имя записано не строкой. */
    name?: string;
    /** Выражение значения, как оно написано. */
    value: string;
}

export type SqlBindingProblem =
    /** Места остались без значения: запрос завершится ошибкой. */
    | {
        kind: "missing";
        names: readonly string[];
        /** Мест и параметров, если часть параметров ушла повторным именам. */
        taken?: number;
        given?: number;
    }
    /** Имя параметра повторяется: запрос завершится ошибкой. */
    | { kind: "duplicate"; parameter: string }
    /** Значение попадёт не в то место. */
    | { kind: "shifted"; place: string; parameter: string }
    /** Параметры, которым нет места; остальные стоят верно. */
    | { kind: "extra"; count: number };

const PLACE =
    /\?|(?<![:\p{L}\p{N}_$#]):\s?([\p{L}\p{N}_][\p{L}\p{N}_$#]*)/gu;

export function findSqlPlaces(sql: string): ISqlPlaces {
    const { code, unclear } = withoutQuoted(sql);
    const names: string[] = [];

    for (const match of code.matchAll(PLACE)) {
        const name = match[1]?.toLowerCase();

        /* `:new.поле` в тексте триггера — не параметр. */
        if (
            (name === "new" || name === "old") &&
            code[match.index + match[0].length] === "."
        ) {
            continue;
        }

        names.push(name ?? "?");
    }

    return {
        names,
        partial: code.includes(UNKNOWN_SQL),
        unclear,
        block: /^\s*(?:begin|declare)\b/iu.test(code)
    };
}

/**
 * Таблица, которую UPDATE или DELETE без WHERE меняет целиком.
 *
 * undefined — условие есть, запрос другой или текст известен не весь.
 */
export function findWholeTableChange(sql: string): string | undefined {
    const { code, unclear } = withoutQuoted(sql);

    if (unclear || code.includes(UNKNOWN_SQL) || hasOwnWhere(code)) {
        return undefined;
    }

    /* Имя в кавычках — тоже имя: `update "BANK"."DPARTY_DBT" set …`. */
    const found = WHOLE_TABLE_CHANGE.exec(rslSqlCode(sql).code);

    if (!found) {
        return undefined;
    }

    /* Показывается как написано: `"D-PARTY"` в коде — уже `D_PARTY`. */
    return sql.slice(found[0].length - found[1].length, found[0].length)
        .replace(/"/gu, "").replace(/\s*\.\s*/gu, ".").trim();
}

const WHOLE_TABLE_CHANGE = new RegExp(
    "^\\s*(?:delete(?:\\s+from)?|update)\\s+(" + RSL_SQL_TABLE_NAME + ")",
    "iu"
);

/** WHERE самого запроса: у вложенного SELECT в скобках — свой. */
function hasOwnWhere(code: string): boolean {
    let depth = 0;

    for (const [word] of code.matchAll(/[()]|\bwhere\b/giu)) {
        if (word === "(") {
            depth++;
        } else if (word === ")") {
            depth = Math.max(0, depth - 1);
        } else if (depth === 0) {
            return true;
        }
    }

    return false;
}

const QUOTES = /['"]|--|\/\*/gu;
const PAIRS: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };

/** Текст без строк, имён в кавычках и комментариев. */
function withoutQuoted(sql: string): { code: string; unclear: boolean } {
    let code = "";
    let from = 0;

    QUOTES.lastIndex = 0;

    for (
        let found = QUOTES.exec(sql);
        found;
        found = QUOTES.exec(sql)
    ) {
        const start = found.index;
        const end = endOfQuoted(sql, start, found[0]);

        code += sql.slice(from, start) + " ";

        if (end < 0) {
            /*
             * Склейка строк RSL перевода строки не даёт: за `--` в
             * комментарий уходит всё остальное, и сервер видит так же. Если
             * там неизвестный кусок, строка могла и закончиться.
             */
            return {
                code,
                unclear: found[0] !== "--" || sql.includes(UNKNOWN_SQL, start)
            };
        }

        from = end;
        QUOTES.lastIndex = end;
    }

    return { code: code + sql.slice(from), unclear: false };
}

/** Где кончается строка или комментарий; -1 — не закрыт. */
function endOfQuoted(sql: string, start: number, opening: string): number {
    let closing = opening;
    let from = start + opening.length;

    if (opening === "--") {
        closing = "\n";
    } else if (opening === "/*") {
        closing = "*/";
    } else if (
        opening === "'" &&
        /(?:^|[^\p{L}\p{N}_$#])q$/iu.test(sql.slice(Math.max(0, start - 2), start))
    ) {
        /* `q'[…]'` — строка, внутри которой апостроф ничего не значит. */
        closing = (PAIRS[sql[from]] ?? sql[from]) + "'";
        from++;
    }

    const end = sql.indexOf(closing, from);

    return end < 0 ? -1 : end + closing.length;
}

/** Имя, данное параметру при передаче: `SqlParam(":id", …)`. */
export function sqlParameterName(written: string): string {
    return written.trim().replace(/^:/u, "").toLowerCase();
}

/**
 * Что не так с передачей параметров; undefined — всё сходится или не судим.
 *
 * Имена параметров на связывание не влияют, но говорят, чего хотел автор:
 * место `:b`, получившее параметр `a`, при том что `b` тоже передан, —
 * перестановка. Имена, которых в запросе нет вовсе, ничего не говорят, а
 * перестановка одинаковых значений ничего не меняет.
 */
export function compareSqlBinding(
    places: ISqlPlaces,
    parameters: readonly ISqlParameter[]
): SqlBindingProblem | undefined {
    const duplicate = parameters.find((item, at) => item.name !== undefined &&
        parameters.findIndex(other => other.name === item.name) < at);

    /* От текста запроса это не зависит. */
    if (duplicate?.name !== undefined) {
        return { kind: "duplicate", parameter: duplicate.name };
    }

    if (places.unclear) {
        return undefined;
    }

    const names = places.names;
    const given = parameters.length;
    const distinct = names.filter((name, at) =>
        name === "?" || names.indexOf(name) === at);
    const repeated = distinct.length < names.length;
    /* Повторное имя без своего параметра берёт значение первого. */
    const unbound = names.filter((name, at) => at >= given &&
        (name === "?" || names.indexOf(name) === at));

    /*
     * Неизвестный кусок может только добавить мест, поэтому нехватка по
     * известным остаётся нехваткой. Остальное по такому тексту не решить.
     */
    if (places.partial || (places.block && repeated)) {
        return distinct.length > given
            ? { kind: "missing", names: forgotten(distinct, parameters, given) }
            : undefined;
    }

    if (unbound.length > 0) {
        return distinct.length > given
            ? { kind: "missing", names: forgotten(distinct, parameters, given) }
            : { kind: "missing", names: unbound, taken: names.length, given };
    }

    if (repeated) {
        return given > names.length
            ? { kind: "extra", count: given - names.length }
            : undefined;
    }

    for (let at = 0; at < names.length; at++) {
        const passed = parameters[at];
        const meant = parameters.find(item => item.name === names[at]);

        if (
            passed?.name && meant &&
            passed.name !== names[at] && passed.value !== meant.value
        ) {
            return {
                kind: "shifted",
                place: names[at],
                parameter: passed.name
            };
        }
    }

    return given > names.length
        ? { kind: "extra", count: given - names.length }
        : undefined;
}

/** Каких параметров не хватает: по именам, а если они другие — по порядку. */
function forgotten(
    names: readonly string[],
    parameters: readonly ISqlParameter[],
    given: number
): readonly string[] {
    const absent = names.filter(name =>
        !parameters.some(item => item.name === name));

    return absent.length === names.length - given
        ? absent
        : names.slice(given);
}
