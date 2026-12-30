import {
    isSymbolToken,
    matchingParenIndex,
    type IRslToken
} from "../parsing/lexer";

/*
 * Аргументы вызова и параметры объявления: одно место на весь плагин.
 *
 * Копий было девять, и отвечали они по-разному. Одна не знала про индекс, и
 * `F(x[1, 2])` считался вызовом с двумя аргументами; другая принимала запятые
 * из комментария `// a, b` за параметры.
 */

/** Один аргумент: токены и написанный участок между разделителями. */
export interface IRslArgument {
    tokens: IRslToken[];
    start: number;
    end: number;
}

export interface IRslArgumentList {
    arguments: IRslArgument[];
    /** Найдена ли закрывающая скобка: без неё текст ещё набирают. */
    closed: boolean;
}

/**
 * Аргументы вызова, чья скобка стоит на openIndex.
 *
 * Вложенные скобки не разделяют аргументы: `Foo(Bar(a, b), c)` — это два
 * аргумента, а не три. Пустой список даёт один пустой аргумент — отличить
 * `F()` от `F(a)` вызывающему нужно по-разному. Точка с запятой обрывает
 * незакрытый вызов: дальше уже другое предложение.
 */
export function splitRslArguments(
    tokens: readonly IRslToken[],
    openIndex: number
): IRslArgumentList {
    const result: IRslArgument[] = [];
    let current: IRslToken[] = [];
    let start = tokens[openIndex]?.end ?? 0;
    let depth = 0;

    for (let index = openIndex; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[" || token.raw === "{") {
                depth++;

                if (depth === 1) {
                    continue;
                }
            } else if (
                token.raw === ")" || token.raw === "]" || token.raw === "}"
            ) {
                depth--;

                if (depth === 0) {
                    result.push({ tokens: current, start, end: token.start });

                    return { arguments: result, closed: true };
                }
            } else if (token.raw === ";") {
                break;
            } else if (token.raw === "," && depth === 1) {
                result.push({ tokens: current, start, end: token.start });
                current = [];
                start = token.end;
                continue;
            }
        }

        if (depth >= 1) {
            current.push(token);
        }
    }

    if (current.length > 0) {
        result.push({
            tokens: current,
            start,
            end: current[current.length - 1].end
        });
    }

    return { arguments: result, closed: false };
}

/** Скобки вокруг всего аргумента значения не меняют: `Run(("Old"))`. */
export function withoutOuterParens(
    tokens: readonly IRslToken[]
): readonly IRslToken[] {
    let result = tokens;

    while (
        result.length > 2 && isSymbolToken(result[0], "(") &&
        matchingParenIndex(result, 0) === result.length - 1
    ) {
        result = result.slice(1, -1);
    }

    return result;
}

/**
 * Параметры из подписи: `(a: String, b)` или то же без скобок.
 *
 * Комментарии в параметры не входят. Пустой параметр в середине остаётся
 * пустой строкой: по номеру спрашивают тип, и сдвигать соседей нельзя.
 */
export function splitRslParameters(text: string): string[] {
    let body = withoutComments(text || "").trim();

    if (body.startsWith("(")) {
        const close = body.lastIndexOf(")");

        body = body.slice(1, close > 0 ? close : undefined);
    }

    const result: string[] = [];
    let start = 0;
    let depth = 0;
    let quote = "";

    for (let at = 0; at < body.length; at++) {
        const character = body.charAt(at);

        if (quote) {
            if (character === "\\") {
                at++;
            } else if (character === quote) {
                quote = "";
            }
        } else if (character === "'" || character === "\"") {
            quote = character;
        } else if (
            character === "(" || character === "[" || character === "{"
        ) {
            depth++;
        } else if (
            character === ")" || character === "]" || character === "}"
        ) {
            depth = Math.max(0, depth - 1);
        } else if (character === "," && depth === 0) {
            result.push(body.slice(start, at).trim());
            start = at + 1;
        }
    }

    const last = body.slice(start).trim();

    if (last) {
        result.push(last);
    }

    return result;
}

/** Сколько параметров в подписи. */
export function countRslParameters(text: string): number {
    return splitRslParameters(text).filter(item => item.length > 0).length;
}

/** Сколько из них обязательны: стоят до первого `[` в подписи из справки. */
export function countRequiredRslParameters(text: string): number {
    const optional = text.indexOf("[");

    return countRslParameters(
        optional < 0 ? text : text.slice(0, optional) + ")"
    );
}

/** Строки узнаются тоже: `//` внутри них комментария не начинает. */
const COMMENT_OR_STRING =
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;

function withoutComments(text: string): string {
    return text.includes("/")
        ? text.replace(COMMENT_OR_STRING, (_all, literal?: string) =>
            literal ?? " ")
        : text;
}

/** Номера ссылочных параметров: `@a` или `a: @Integer`. */
export function referenceParameterIndexes(parameterText: string): Set<number> {
    const result = new Set<number>();
    splitRslParameters(parameterText).forEach((parameter, index) => {
        if (/(?:^|:)\s*@/u.test(parameter)) {
            result.add(index);
        }
    });
    return result;
}
