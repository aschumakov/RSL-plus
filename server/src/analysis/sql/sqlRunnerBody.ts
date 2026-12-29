/**
 * Что делает со своим текстом процедура по имени `ExecSql` и ему подобным.
 *
 * Ответ выводится из тела один раз, при разборе объявления, и хранится вместе
 * с ним: о своей и о подключённой процедуре все проверки знают одно и то же.
 */

import {
    isAfterDot,
    isSymbolToken,
    matchingParenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";

/**
 * Процедуры oralib и их копии: текст первым аргументом, массив вторым.
 *
 * Имя говорит о запуске, только пока не видно объявления.
 */
export const SQL_RUNNERS: ReadonlySet<string> = new Set([
    "execsql", "execsqlselect", "existssqlselect", "loansexecsql"
]);
export const SQL_COMMANDS: ReadonlySet<string> = new Set([
    "rsdcommand", "crsdcommand"
]);
/** Выполнят запрос, если им отдали его текст, а не команду. */
export const SQL_RECORDSETS: ReadonlySet<string> = new Set([
    "rsdrecordset", "trsbdataset"
]);

/** parameters — принимает и массив SqlParam; text — только текст. */
export type RslSqlRunner = "text" | "parameters";

const word = (token: IRslToken | undefined): string =>
    token?.kind === "identifier" ? normalizeIdentifier(token.value) : "";

/** undefined — до базы свой первый аргумент процедура не доводит. */
export function sqlRunnerOf(
    tokens: readonly IRslToken[],
    /** Имя в объявлении. */
    nameAt: number,
    /** Где кончается процедура. */
    end: number
): RslSqlRunner | undefined {
    const open = nameAt + 1;
    const close = isSymbolToken(tokens[open], "(")
        ? matchingParenIndex(tokens, open) : -1;

    if (close < 0) {
        return undefined;
    }

    const second = secondParameter(tokens, open, close);
    /** Сам текст и всё, что из него собрали. */
    const texts = new Set([word(tokens[open + 1])]);
    const mentions = (from: number, to: number, names: Set<string>): boolean =>
        tokens.slice(from, to).some((token, at) =>
            names.has(word(token)) && !isAfterDot(tokens, from + at));
    const lists = new Set([second.name]);
    let runs = false;
    let takesList = second.type === "tarray";

    texts.delete("");
    lists.delete("");

    for (let at = close + 1; at < tokens.length && tokens[at].end <= end; at++) {
        const name = word(tokens[at]);

        /* Тип в `q: String = text` — не переменная. */
        if (!name || isSymbolToken(tokens[at - 1], ":")) {
            continue;
        }

        const equals = isSymbolToken(tokens[at + 1], ":") ? at + 3 : at + 1;

        if (isSymbolToken(tokens[equals], "=")) {
            const to = valueEnd(tokens, equals);

            if (mentions(equals + 1, to, texts)) {
                runs ||= name === "cmdtext";
                texts.add(name);
            }
        } else if (isSymbolToken(tokens[at + 1], "(") &&
            !isAfterDot(tokens, at)) {
            const to = matchingParenIndex(tokens, at + 1);
            const isRunner = SQL_RUNNERS.has(name);

            if (to < 0) {
                break;
            }

            runs ||= (isRunner || SQL_COMMANDS.has(name) ||
                SQL_RECORDSETS.has(name)) && mentions(at + 2, to, texts);
            /* `addParams(cmd, params)`, `ExecSql(text, params)`. */
            takesList ||= (isRunner || name.endsWith("params")) &&
                mentions(at + 2, to, lists);
        } else if (lists.has(name) && !isAfterDot(tokens, at)) {
            takesList ||= isSymbolToken(tokens[at + 1], "[") ||
                isSymbolToken(tokens[at + 1], ".") &&
                    word(tokens[at + 2]) === "size";
        }
    }

    return !runs ? undefined : takesList ? "parameters" : "text";
}

/** До `;` или до следующей переменной: `Var a = 1, b = 2;`. */
function valueEnd(tokens: readonly IRslToken[], from: number): number {
    let depth = 0;
    let at = from;

    for (; at < tokens.length && !isSymbolToken(tokens[at], ";"); at++) {
        if (isSymbolToken(tokens[at], "(")) {
            depth++;
        } else if (isSymbolToken(tokens[at], ")")) {
            depth--;
        } else if (depth <= 0 && isSymbolToken(tokens[at], ",")) {
            break;
        }
    }

    return at;
}

function secondParameter(
    tokens: readonly IRslToken[],
    open: number,
    close: number
): { name: string; type: string } {
    for (let at = open + 1; at < close; at++) {
        if (isSymbolToken(tokens[at], ",")) {
            return {
                name: word(tokens[at + 1]),
                type: isSymbolToken(tokens[at + 2], ":")
                    ? word(tokens[at + 3]) : ""
            };
        }
    }

    return { name: "", type: "" };
}
