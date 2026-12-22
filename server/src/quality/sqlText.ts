import { isAfterDot, isSymbolToken, type IRslToken } from "../lexer";
import { SQL_COMMANDS, SQL_RUNNERS } from "../analysis/sqlCalls";
import { isSemicolon, openBracketBefore, wordOf } from "./codeUnits";

/**
 * Значения, вклеенные в текст SQL: `"... = '" + name + "'"`.
 *
 * Разбор здесь свой, а не из analysis/sqlCalls: тому нужен итоговый текст
 * запроса, и всё вычисляемое он считает неизвестным. Здесь, наоборот,
 * интересно само вычисляемое и место, куда его вклеили.
 *
 * Имя таблицы, поле сортировки и кусок условия параметром не передать,
 * поэтому о них молчим: значением считается только то, что стоит в кавычках
 * SQL, после знака сравнения или в списке VALUES.
 */
export interface ISqlValue {
    first: IRslToken;
    last: IRslToken;
    /** Стоит внутри кавычек SQL и может оказаться любым текстом. */
    text: boolean;
}

export interface ISqlTextUse {
    values: ISqlValue[];
}

export interface ISqlTextScan {
    uses: ISqlTextUse[];
    /** Строковые литералы, в которых лежит текст запроса. */
    literals: ReadonlySet<IRslToken>;
}

const SQL_TEXT = new RegExp(
    [
        "\\bselect\\b[\\s\\S]*\\bfrom\\b",
        "\\bupdate\\s+[\\w.]+(\\s+\\w+)?\\s+set\\b",
        "\\binsert\\s+into\\b",
        "\\bdelete\\s+from\\b",
        "\\bwhere\\s+[\\w.(]",
        "\\bvalues\\s*\\(",
        "\\bset\\s+[\\w.]+\\s*=",
        "^\\W*(and|or)\\s+[(\\w.]+\\s*(=|<|>|like\\b|in\\b|between\\b|is\\b)",
        "\\bfrom\\s+[\\w.]*_dbt\\b"
    ].join("|"),
    "iu"
);
/** Сюда текст отдают человеку, а не базе. */
const SHOWN = /^(print|println|message|msgbox|msgboxex|confwin|error|runerror)$|log|msg|ошиб|сообщ/iu;
const COMPARISON = /(=|<|>|\blike|\bbetween\s+\S+\s+and|\bbetween)\s*\(?\s*$/iu;
const VALUES = /\bvalues\s*\([^()]*$/iu;
/** Продолжение начинается с кавычки, закрывающей прежнее значение. */
const CLOSES_QUOTE = /^\s*'\s*(,|\)|\band\b|\bor\b|\bgroup\b|\border\b|$)/iu;
/** Функции, которые сами готовят значение для SQL. */
const PREPARED = /sql|quot|кавыч/iu;
/**
 * Дата, число или номер: апострофа внутри быть не может.
 *
 * Тип в RSL пишут редко, поэтому судим и по имени: `clientid_ref`, `FnCash`,
 * `nDep`. Ошибка здесь безобидна — замечание останется, но без «важно».
 */
const PLAIN = /^(date|curdate|dttm|time|int|integer|double|money|floor|abs|round|day|month|year|\d+)$|date|дата|^dt\d*$|id$|_ref$|fncash|department|usernumber|creditnumber|referenc|amount|sum$/iu;
const NUMBER_NAME = /^n[\p{Lu}]/u;
const PLAIN_TYPES = new Set([
    "integer", "double", "money", "moneyl", "doublel", "numeric", "decimal",
    "date", "time", "datetime", "dttm", "bool"
]);

export function scanSqlText(
    tokens: readonly IRslToken[],
    names: ISqlNames
): ISqlTextScan {
    const uses: ISqlTextUse[] = [];
    const literals = new Set<IRslToken>();
    /** Какой переменной принадлежит запрос, который собирают по частям. */
    const open = new Map<string, ISqlTextUse>();
    let next = 0;

    for (let at = 0; at < tokens.length; at++) {
        if (at < next || tokens[at].kind !== "string") {
            continue;
        }

        const parts = concatenation(tokens, at);

        next = parts[parts.length - 1][1];

        const texts = parts
            .filter(([from]) => tokens[from].kind === "string")
            .map(([from]) => tokens[from]);

        if (
            !SQL_TEXT.test(texts.map(token => inner(token)).join(" ")) ||
            SHOWN.test(wordOf(
                tokens[openBracketBefore(tokens, parts[0][0]) - 1]
            ))
        ) {
            continue;
        }

        texts.forEach(token => literals.add(token));

        const values = valuesOf(tokens, parts, names);
        const target = targetOf(tokens, parts[0][0]);
        const continued = wordOf(tokens[parts[0][0]]) === target;

        if (target && !continued) {
            open.delete(target);
        }

        if (values.length === 0) {
            continue;
        }

        const known = target ? open.get(target) : undefined;

        if (known) {
            known.values.push(...values);
            continue;
        }

        const use = { values };

        uses.push(use);

        if (target) {
            open.set(target, use);
        }
    }

    return { uses, literals };
}

type Part = readonly [number, number];

/** Слагаемые выражения, в котором стоит этот литерал. */
function concatenation(tokens: readonly IRslToken[], at: number): Part[] {
    let start = at;

    for (let depth = 0, back = at - 1; back >= 0; back--) {
        const token = tokens[back];

        if (isSymbolToken(token, ")")) {
            depth++;
        } else if (isSymbolToken(token, "(")) {
            if (depth-- === 0) {
                break;
            }
        } else if (depth === 0 && endsExpression(token)) {
            break;
        }

        start = back;
    }

    const parts: Part[] = [];
    let from = start;
    let depth = 0;
    let end = start;

    for (; end < tokens.length; end++) {
        const token = tokens[end];

        if (isSymbolToken(token, "(")) {
            depth++;
        } else if (isSymbolToken(token, ")")) {
            if (depth-- === 0) {
                break;
            }
        } else if (depth === 0) {
            if (endsExpression(token)) {
                break;
            }

            if (isSymbolToken(token, "+")) {
                parts.push([from, end]);
                from = end + 1;
            }
        }
    }

    parts.push([from, end]);

    /* `a + ` без второго слагаемого пишется прямо сейчас. */
    const complete = parts.filter(([first, last]) => first < last);

    return complete.length > 0 ? complete : [[at, at + 1]];
}

const BREAKS = new Set([
    ",", "=", "==", "!=", "<", ">", "<=", ">=", ";", "[", "]"
]);
const BREAK_WORDS = new Set([
    "and", "or", "not", "return", "if", "elif", "else", "while", "end", "var"
]);

function endsExpression(token: IRslToken): boolean {
    return token.kind === "symbol"
        ? BREAKS.has(token.raw)
        : token.kind === "square" || BREAK_WORDS.has(wordOf(token));
}

/** `sql = …` и `var sql = …`: чему присваивают. */
function targetOf(tokens: readonly IRslToken[], start: number): string {
    return isSymbolToken(tokens[start - 1], "=") &&
        !isAfterDot(tokens, start - 2)
        ? wordOf(tokens[start - 2])
        : "";
}

function valuesOf(
    tokens: readonly IRslToken[],
    parts: readonly Part[],
    names: ISqlNames
): ISqlValue[] {
    const result: ISqlValue[] = [];
    const firstText = parts.find(([from]) => tokens[from].kind === "string");
    let quoted = firstText !== parts[0] && firstText !== undefined &&
        CLOSES_QUOTE.test(inner(tokens[firstText[0]]));
    let before = "";

    for (const [from, to] of parts) {
        const token = tokens[from];

        if (token.kind === "string" && to === from + 1) {
            const text = inner(token);

            for (const char of text) {
                if (char === "'") {
                    quoted = !quoted;
                }
            }

            before += text;
            continue;
        }

        if (before && (
            quoted || COMPARISON.test(before) || VALUES.test(before)
        )) {
            const operand = tokens.slice(from, to);

            if (!isPrepared(operand, names.constants)) {
                result.push({
                    first: token,
                    last: tokens[to - 1],
                    text: quoted && !isPlain(operand, names.plain)
                });
            }
        }

        /* Место значения: иначе следующее показалось бы идущим за «=». */
        before += "?";
    }

    return result;
}

function isPrepared(
    operand: readonly IRslToken[],
    constants: ReadonlySet<string>
): boolean {
    const [first] = operand;

    if (operand.length === 1) {
        return first.kind === "number" || first.kind === "string" ||
            constants.has(wordOf(first)) ||
            /* CF_COMPLIT, LO_DUTY, cf_storno: так пишут константы из Import. */
            /^(\p{Lu}[\p{Lu}\d]*_[\p{Lu}\d_]+|cf_\w+)$/u.test(first.value);
    }

    return operand.some((token, at) =>
        (token.kind === "string" && token.raw.includes("''")) ||
        (token.kind === "identifier" && PREPARED.test(token.value) &&
            isSymbolToken(operand[at + 1], "("))
    );
}

function isPlain(
    operand: readonly IRslToken[],
    plain: ReadonlySet<string>
): boolean {
    return operand.some(token =>
        token.raw.startsWith("{") ||
        (token.kind === "identifier" && (
            PLAIN.test(token.value) || NUMBER_NAME.test(token.value) ||
            plain.has(wordOf(token))
        )));
}

function inner(token: IRslToken): string {
    return token.raw.slice(1, -1);
}

/** Что известно об именах файла по их объявлениям. */
export interface ISqlNames {
    /** Объявлены через CONST. */
    constants: ReadonlySet<string>;
    /** Объявлены числом или датой: `client: integer`. */
    plain: ReadonlySet<string>;
}

const CONST_LENGTH = "const".length;

export function collectSqlNames(tokens: readonly IRslToken[]): ISqlNames {
    const constants = new Set<string>();
    const plain = new Set<string>();

    for (let at = 0; at < tokens.length; at++) {
        if (
            isSymbolToken(tokens[at], ":") &&
            PLAIN_TYPES.has(wordOf(tokens[at + 1]))
        ) {
            plain.add(wordOf(tokens[at - 1]));
        }

        /* Длина — чтобы не нормализовать каждое слово файла. */
        if (
            tokens[at].raw.length !== CONST_LENGTH ||
            wordOf(tokens[at]) !== "const"
        ) {
            continue;
        }

        for (; at + 1 < tokens.length && !isSemicolon(tokens[at]); at++) {
            const name = wordOf(tokens[at + 1]);
            const opens = wordOf(tokens[at]) === "const" ||
                isSymbolToken(tokens[at], ",");

            if (name && opens) {
                constants.add(name);
            }
        }
    }

    return { constants, plain };
}

/** Места, где запрос уходит в базу. */
export function sqlRuns(tokens: readonly IRslToken[]): IRslToken[] {
    const commands = new Set<string>();
    const result: IRslToken[] = [];

    for (let at = 0; at < tokens.length; at++) {
        const word = wordOf(tokens[at]);

        if (!word || !isSymbolToken(tokens[at + 1], "(")) {
            continue;
        }

        if (SQL_COMMANDS.has(word)) {
            /* cmd = RsdCommand(текст): выполнит его cmd.execute(). */
            if (isSymbolToken(tokens[at - 1], "=")) {
                commands.add(wordOf(tokens[at - 2]));
            }
        } else if (
            (SQL_RUNNERS.has(word) && !isAfterDot(tokens, at)) ||
            (word === "execute" && isAfterDot(tokens, at) &&
                commands.has(wordOf(tokens[at - 2])))
        ) {
            result.push(tokens[at]);
        }
    }

    return result;
}
