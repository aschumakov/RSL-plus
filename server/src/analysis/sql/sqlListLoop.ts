/**
 * Циклы, которые точно проходят массив целиком, по порядку и по одному разу.
 *
 * Таких записей три, остальные непонятны намеренно: параметры SQL связываются
 * по месту, и цикл с конца или через один дал бы запрос с чужими значениями.
 *
 *     while (params and (i < params.size)) … i = i + 1; end;
 *     for (Var i, 0, params.size - 1)
 *     for (Var param, params)
 */

import {
    isSymbolToken,
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { splitBy } from "./sqlCondition";
import { BLOCK_OPENERS } from "./sqlTextUses";

type Span = readonly [number, number];

/** Что известно о переменных на входе в цикл. */
export interface IListLoopContext {
    /** Массив целиком. */
    isList(name: string): boolean;
    isZero(name: string): boolean;
    /** Число элементов массива: `params.size`. */
    isSize(from: number, to: number): boolean;
    /** Верно всегда, когда массив передан. */
    isTrue(from: number, to: number): boolean;
}

/** Стоит ли в промежутке очередной элемент массива или его значение. */
export type IsListItem = (from: number, to: number) => boolean;

export function findListLoop(
    tokens: readonly IRslToken[],
    /** WHILE или FOR. */
    from: number,
    end: number,
    context: IListLoopContext
): IsListItem | undefined {
    const close = isSymbolToken(tokens[from + 1], "(")
        ? matchingParenIndex(tokens, from + 1) : -1;

    if (close < 0) {
        return undefined;
    }

    const body: Span = [close + 1, end];
    const isWhile = wordOf(tokens[from]) === "while";
    const counter = isWhile
        ? whileCounter(tokens, [from + 2, close], context)
        : undefined;
    let item = "";
    let index = counter || "";
    let last = end;

    if (isWhile) {
        const steps = counter ? assignments(tokens, body, counter) : [];

        if (steps.length !== 1 || !steps[0].isDirect ||
            steps[0].value !== `${counter}+1`) {
            return undefined;
        }

        /* После `i = i + 1` под этим номером уже следующий элемент. */
        last = steps[0].at;
    } else {
        const [variable, first, limit, step, ...rest] = splitBy(
            tokens, from + 2, close, at => isSymbolToken(tokens[at], ",")
        );
        const name = wordOf(tokens[variable[1] - 1]);

        if (!first || rest.length > 0 ||
            assignments(tokens, body, name).length > 0) {
            return undefined;
        }

        if (!limit) {
            if (!context.isList(textOf(tokens, first))) {
                return undefined;
            }

            item = name;
        } else if (
            textOf(tokens, first) === "0" &&
            textOf(tokens, limit).endsWith("-1") &&
            context.isSize(limit[0], limit[1] - 2) &&
            (!step || textOf(tokens, step) === "1")
        ) {
            index = name;
        } else {
            return undefined;
        }
    }

    for (let at = body[0]; at < end; at++) {
        /* Выйти раньше — значит передать не всё. */
        if (!isMember(tokens, at) && (
            ["break", "continue"].includes(wordOf(tokens[at])) ||
            context.isList(wordOf(tokens[at])) &&
                isSymbolToken(tokens[at + 1], "="))) {
            return undefined;
        }
    }

    const isItem = (text: string): boolean => item
        ? text === item
        : [`.value(${index})`, `(${index})`, `[${index}]`].some(tail =>
            text.endsWith(tail) &&
            context.isList(text.slice(0, -tail.length)));

    return (first, to) => {
        const text = textOf(tokens, [first, to]);
        const name = wordOf(tokens[first]);
        const [own, ...others] = item === name
            ? [] : assignments(tokens, body, name);

        if (first >= last) {
            return false;
        }

        /* `param = params.value(i); cmd.AddParam(…, param.value);` */
        return own && others.length === 0 && own.isDirect && own.at < first
            ? isItem(own.value) && [name, name + ".value"].includes(text)
            : isItem(text.replace(/\.value$/u, ""));
    };
}

/** `params and (i < params.size)`: счётчик, если он начинает с нуля. */
function whileCounter(
    tokens: readonly IRslToken[],
    condition: Span,
    context: IListLoopContext
): string | undefined {
    const counters: string[] = [];

    for (const [first, last] of conjuncts(tokens, condition)) {
        const name = wordOf(tokens[first]);

        if (isSymbolToken(tokens[first + 1], "<") &&
            context.isSize(first + 2, last) && context.isZero(name)) {
            counters.push(name);
        } else if (!context.isTrue(first, last)) {
            return undefined;
        }
    }

    return counters.length === 1 ? counters[0] : undefined;
}

/** Условия, которые должны быть верны все сразу. */
function conjuncts(tokens: readonly IRslToken[], [from, to]: Span): Span[] {
    if (isSymbolToken(tokens[from], "(") &&
        matchingParenIndex(tokens, from) === to - 1) {
        return conjuncts(tokens, [from + 1, to - 1]);
    }

    const parts = splitBy(tokens, from, to, at => wordOf(tokens[at]) === "and");

    return parts.length > 1
        ? parts.flatMap(part => conjuncts(tokens, part)) : parts;
}

/** Все `имя = значение` в теле цикла. */
function assignments(
    tokens: readonly IRslToken[], [from, to]: Span, name: string
): { at: number; value: string; isDirect: boolean }[] {
    const result: { at: number; value: string; isDirect: boolean }[] = [];
    let depth = 0;

    for (let at = from; at < to; at++) {
        const word = isMember(tokens, at) ? "" : wordOf(tokens[at]);

        if (BLOCK_OPENERS.has(word)) {
            depth++;
        } else if (word === "end") {
            depth--;
        } else if (word && word === name &&
            (isSymbolToken(tokens[at + 1], "=") ||
                isSymbolToken(tokens[at - 1], "@"))) {
            let end = at + 2;

            while (end < to && !isSymbolToken(tokens[end], ";")) {
                end++;
            }

            result.push({
                at,
                value: textOf(tokens, [at + 2, end]),
                isDirect: depth === 0
            });
        }
    }

    return result;
}

const isMember = (tokens: readonly IRslToken[], at: number): boolean =>
    isSymbolToken(tokens[at - 1], ".");

const textOf = (tokens: readonly IRslToken[], [from, to]: Span): string =>
    tokens.slice(from, to).map(({ raw }) => raw.toLowerCase()).join("");
