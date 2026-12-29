/**
 * Верно ли условие, каким бы путём к нему ни пришли: `if (false)`, а в теле
 * ExecSql — `if (params != null)`, когда массив передан.
 *
 * undefined — зависит от данных. Незнакомая запись тоже даёт undefined.
 */

import { matchingParenIndex, type IRslToken } from "../../parsing/lexer";
import { wordOf } from "../codeUnits";

/**
 * Что известно об одном операнде.
 *
 * list — непустой массив, size — число его элементов, type — его ValType;
 * object и undefined — значения ValType, с которыми его сравнивают.
 */
export type Operand =
    | "list" | "size" | "type" | "object" | "undefined" | "null"
    | number | boolean | undefined;

/** Знак → он же, если поменять стороны. */
const FLIPPED: Readonly<Record<string, string>> = {
    "==": "==", "!=": "!=", "<": ">", ">": "<", "<=": ">=", ">=": "<="
};

export function decideCondition(
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    operandAt: (from: number, to: number) => Operand
): boolean | undefined {
    const symbolAt = (at: number): string =>
        tokens[at]?.kind === "symbol" ? tokens[at].raw : "";

    if (from >= to) {
        return undefined;
    }

    if (symbolAt(from) === "(" && matchingParenIndex(tokens, from) === to - 1) {
        return decideCondition(tokens, from + 1, to - 1, operandAt);
    }

    /* Слабее всех OR, затем AND. */
    for (const [word, decisive] of [["or", true], ["and", false]] as const) {
        const parts = splitBy(tokens, from, to, at =>
            wordOf(tokens[at]) === word);

        if (parts.length > 1) {
            const answers = parts.map(([first, last]) =>
                decideCondition(tokens, first, last, operandAt));

            return answers.includes(decisive)
                ? decisive
                : answers.includes(undefined) ? undefined : !decisive;
        }
    }

    const sides = splitBy(tokens, from, to, at => symbolAt(at) in FLIPPED);

    if (wordOf(tokens[from]) === "not") {
        /* `not a == b` читают по-разному. */
        const answer = sides.length > 1
            ? undefined : decideCondition(tokens, from + 1, to, operandAt);

        return answer === undefined ? undefined : !answer;
    }

    if (sides.length > 2) {
        return undefined;
    }

    const left = operandAt(sides[0][0], sides[0][1]);

    if (sides.length === 1) {
        return left === "list" || left === "size"
            ? true
            : left === "null" || left === 0
                ? false : typeof left === "boolean" ? left : undefined;
    }

    const sign = symbolAt(sides[0][1]);
    const right = operandAt(sides[1][0], sides[1][1]);

    return compare(left, sign, right) ??
        compare(right, FLIPPED[sign], left);
}

function compare(
    left: Operand, sign: string, right: Operand
): boolean | undefined {
    if (left === "size" && typeof right === "number") {
        /* Элементов не меньше одного. */
        return right < 1
            ? [">", ">=", "!="].includes(sign)
            : right === 1 && sign === ">="
                ? true : right === 1 && sign === "<" ? false : undefined;
    }

    const isSame = left === "type" && (right === "object" ||
        right === "undefined")
        ? right === "object"
        : (left === "list" || left === "size") && right === "null"
            ? false
            : typeof left === typeof right && typeof left !== "string" &&
                left !== undefined ? left === right : undefined;

    return isSame === undefined || !["==", "!="].includes(sign)
        ? undefined : isSame === (sign === "==");
}

/** Части между разделителями вне скобок. */
export function splitBy(
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    isSeparator: (at: number) => boolean
): (readonly [number, number])[] {
    const parts: (readonly [number, number])[] = [];
    let depth = 0;
    let start = from;

    for (let at = from; at < to; at++) {
        const raw = tokens[at].kind === "symbol" ? tokens[at].raw : "";

        if (raw === "(" || raw === "[") {
            depth++;
        } else if (raw === ")" || raw === "]") {
            depth--;
        } else if (depth === 0 && isSeparator(at)) {
            parts.push([start, at]);
            start = at + 1;
        }
    }

    return [...parts, [start, to]];
}
