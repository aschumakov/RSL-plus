/**
 * Поток токенов без лишних скобок: `(cmd)`, `((rs.Command))`, `x = (a + b);`.
 *
 * Обход SQL узнаёт команды, наборы и массивы по записи, и скобки вокруг имени
 * рвали бы связь: `copy = (cmd)` — та же команда. Снимаются они один раз и до
 * обхода, а не в каждом месте, где имя читают.
 */

import type { IRslToken } from "../../parsing/lexer";
import { wordOf } from "../codeUnits";

/** Скобка после них — часть записи, а не группировка. */
const HEADS = new Set(["if", "elif", "while", "for", "with", "onerror"]);
/** Скобка после них группирует; после остальных слов это вызов. */
const BEFORE_GROUP = new Set(["and", "or", "not", "return", "else"]);
const OPERATORS = new Set(["and", "or", "not"]);
const LONGEST = "onerror".length;

interface IOpen {
    at: number;
    /** Скобка группирует: ни вызова, ни условия перед ней нет. */
    isGroup: boolean;
    isHead: boolean;
    /** Внутри одно имя, вызов или литерал: приоритет снятие не меняет. */
    isSingle: boolean;
    hasComma: boolean;
}

const cleaned = new WeakMap<readonly IRslToken[], readonly IRslToken[]>();

/** Тот же массив, если лишних скобок нет. */
export function withoutExtraParens(
    tokens: readonly IRslToken[]
): readonly IRslToken[] {
    let result = cleaned.get(tokens);

    if (!result) {
        result = without(tokens, extraParens(tokens));
        cleaned.set(tokens, result);
    }

    return result;
}

/** Кусками между скобками: их мало, а токенов — тысячи. */
function without(
    tokens: readonly IRslToken[], extra: readonly number[]
): readonly IRslToken[] {
    if (extra.length === 0) {
        return tokens;
    }

    const parts: (readonly IRslToken[])[] = [];
    let from = 0;

    for (const at of [...extra].sort((left, right) => left - right)) {
        parts.push(tokens.slice(from, at));
        from = at + 1;
    }

    return parts.concat([tokens.slice(from)]).flat();
}

/** Места лишних скобок, без порядка. */
function extraParens(tokens: readonly IRslToken[]): number[] {
    const extra: number[] = [];
    const opened: IOpen[] = [];
    /** Закрывающая скобка условия: за ней начинается оператор. */
    let headEnd = -1;

    for (let at = 0; at < tokens.length; at++) {
        const inner = opened[opened.length - 1];
        const { kind, raw } = tokens[at];

        if (kind !== "symbol") {
            if (inner?.isSingle && OPERATORS.has(shortWord(tokens[at]))) {
                inner.isSingle = false;
            }

            continue;
        }

        if (raw === "(" || raw === "[") {
            const before = tokens[at - 1];
            const word = shortWord(before);

            opened.push({
                at,
                isGroup: raw === "(" && (
                    !before || at - 1 === headEnd ||
                    before.kind === "symbol" &&
                        before.raw !== ")" && before.raw !== "]" ||
                    BEFORE_GROUP.has(word)),
                isHead: HEADS.has(word),
                isSingle: true,
                hasComma: false
            });
        } else if (raw === ")" || raw === "]") {
            const open = opened.pop();

            if (open?.isHead) {
                headEnd = at;
            } else if (open?.isGroup && at > open.at + 1 && (
                open.isSingle ||
                !open.hasComma && isWhole(tokens[open.at - 1], tokens[at + 1])
            )) {
                extra.push(open.at, at);
            }
        } else if (raw === ";") {
            /* Незакрытая скобка дальше своего оператора не тянется. */
            opened.length = 0;
        } else if (inner && raw !== ".") {
            inner.isSingle = false;
            inner.hasComma ||= raw === ",";
        }
    }

    return extra;
}

/** Слово языка: имена длиннее в нижний регистр не переводятся. */
function shortWord(token: IRslToken | undefined): string {
    return token && token.raw.length <= LONGEST ? wordOf(token) : "";
}

/** Скобки занимают весь аргумент или всё значение. */
function isWhole(
    before: IRslToken | undefined, after: IRslToken | undefined
): boolean {
    return (before?.kind === "symbol"
        ? ["=", "(", ","].includes(before.raw)
        : wordOf(before) === "return") &&
        after?.kind === "symbol" && [";", ",", ")"].includes(after.raw);
}
