import { isRslKeyword } from "../language/rslLanguageReference";
import {
    type IRslToken,
    isSymbolToken,
    matchingParenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import { RSL_HEADER_WORDS } from "./procedureScope";

/**
 * Цепочка обращений слева от точки.
 *
 * `command.Execute().MoveNext` — это не одно имя и не два, а три звена, и тип
 * последнего известен только после того, как разобраны предыдущие. Прежде
 * типизировался лишь простой получатель-идентификатор: у всего, что сложнее,
 * тип не определялся вовсе, и подсказка после точки молчала.
 *
 * Разбор идёт от точки НАЗАД по токенам — так дешевле всего: цепочка обычно в
 * несколько звеньев, а файл бывает в семьсот килобайт, и разбирать его целиком
 * ради одной позиции незачем. Скобки пропускаются как единое целое, поэтому
 * аргументы любой сложности звену не мешают.
 */

export interface IRslAccessSegment {
    /** Имя звена. */
    name: string;
    /** Звено вызывается: `Execute()`, а не `Execute`. */
    call: boolean;
    /** Смещение имени: по нему звено разрешается. */
    start: number;
    end: number;
    /**
     * Смещение ВНУТРИ скобок вызова; пусто у звена без вызова.
     *
     * Разрешение вызова спрашивает именно такое место: по имени и по
     * закрывающей скобке оно вызова не видит.
     */
    insideCall?: number;
    /** Номер токена, с которого звено начинается: у `(d)` — скобка. */
    from: number;
}

/** Всё, что нужно, чтобы узнать тип звена. */
export type RslAccessStep = Pick<IRslAccessSegment, "call" | "name" | "start">;

const OPENING = new Set(["(", "[", "{"]);
const CLOSING = new Set([")", "]", "}"]);

/**
 * Звенья цепочки, кончающейся перед этим токеном: точкой или концом выражения.
 *
 * Пусто, если слева от точки не цепочка обращений, а что-то другое — конец
 * строки, литерал, оператор. Первое звено идёт первым: разрешать их надо
 * слева направо, как читает человек.
 *
 * Перенос строки цепочку не прерывает: `box.⏎Get().Old()` — одно обращение.
 * Иначе только у подсказки при наборе (isTyping): незаконченное `obj.` в
 * конце строки там — обычное состояние текста, и строка под ним к нему
 * отношения не имеет.
 */
export function readRslAccessChain(
    tokens: readonly IRslToken[],
    dotIndex: number,
    isTyping = false
): IRslAccessSegment[] {
    const segments: IRslAccessSegment[] = [];
    let at = dotIndex - 1;

    for (;;) {
        /* Вызов: пропускаем скобки целиком, аргументы звену не важны. */
        let call = false;
        let insideCall: number | undefined;

        if (isSymbolToken(tokens[at], ")")) {
            const open = matchBackwards(tokens, at);

            if (open < 0) {
                return [];
            }

            const callee = tokens[open - 1];

            if (
                callee?.kind !== "identifier" || isRslKeyword(callee.value) ||
                /* `Macro Go():T` и ниже `(d).Old()`: тип не вызывают. */
                isSymbolToken(tokens[open - 2], ":")
            ) {
                /* `(d).Old()`: скобки вокруг, а не вызов. */
                return isSymbolToken(callee, ")") &&
                    !endsHeader(tokens, open - 1) ||
                    isSymbolToken(callee, "]")
                    ? [] : withinBrackets(tokens, open, at, segments, isTyping);
            }

            call = true;
            insideCall = tokens[open].end;
            at = open - 1;
        }

        const token = tokens[at];

        if (!token || token.kind !== "identifier") {
            return [];
        }

        segments.unshift({
            name: token.value,
            call,
            start: token.start,
            end: token.end,
            insideCall,
            from: at
        });

        /* Слева ещё точка — значит цепочка продолжается. */
        const dot = tokens[at - 1];

        if (
            !isSymbolToken(dot, ".") ||
            isTyping && dot.line !== token.line
        ) {
            return segments;
        }

        at -= 2;
    }
}

/** Скобка заголовка: за `If (p)` и `Macro Go(p)` начинается новый оператор. */
function endsHeader(tokens: readonly IRslToken[], close: number): boolean {
    const open = matchBackwards(tokens, close);
    const [before, word] = [tokens[open - 2], tokens[open - 1]];
    const isHeader = (token?: IRslToken): boolean =>
        token?.kind === "identifier" &&
        RSL_HEADER_WORDS.has(normalizeIdentifier(token.value));

    return isHeader(word) || isHeader(before) ||
        /* `Class (Base) Kid(p)`. */
        isSymbolToken(before, ")") &&
        isHeader(tokens[matchBackwards(tokens, open - 2) - 1]);
}

/** Скобки вокруг цепочки значения не меняют; вокруг `a + b` — не цепочка. */
function withinBrackets(
    tokens: readonly IRslToken[],
    open: number,
    close: number,
    rest: readonly IRslAccessSegment[],
    isTyping: boolean
): IRslAccessSegment[] {
    const [first, ...inner] = readRslAccessChain(tokens, close, isTyping);

    return first?.from === open + 1
        ? [{ ...first, from: open }, ...inner, ...rest]
        : [];
}

/** Где кончается цепочка, начатая этим именем: номер следующего токена. */
export function rslChainEnd(
    tokens: readonly IRslToken[],
    first: number
): number {
    let at = first + 1;

    for (;;) {
        if (isSymbolToken(tokens[at], "(")) {
            const close = matchingParenIndex(tokens, at);

            if (close < 0) {
                return at;
            }

            at = close + 1;
        }

        if (
            !isSymbolToken(tokens[at], ".") ||
            tokens[at + 1]?.kind !== "identifier"
        ) {
            return at;
        }

        at += 2;
    }
}

/** Цепочка, если это выражение — она целиком и ничего больше. */
export function rslChainOf(
    tokens: readonly IRslToken[],
    first: number,
    /** Следующий за последним. */
    end: number
): readonly IRslAccessSegment[] | undefined {
    const chain = readRslAccessChain(tokens, end);

    return chain[0]?.from === first ? chain : undefined;
}

/**
 * Индекс токена «точка», к которому относится позиция; -1, если её нет.
 *
 * Нужный токен — последний, начавшийся до позиции, и ищется он двоичным
 * поиском. Проход от конца потока обходился дорого не сам по себе:
 * спрашивают это раз на каждое обращение к члену, и на большом файле
 * стоимость всего прохода проверки становилась квадратичной.
 */
export function findRslChainDot(
    tokens: readonly IRslToken[],
    offset: number
): number {
    let low = 0;
    let high = tokens.length;

    /* Первый токен, начавшийся не раньше позиции: нужен тот, что перед ним. */
    while (low < high) {
        const middle = (low + high) >> 1;

        if (tokens[middle].start >= offset) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }

    const at = low - 1;
    const token = tokens[at];

    if (!token) {
        return -1;
    }

    /*
     * Между точкой и позицией допускается уже набранная часть имени —
     * и ничего больше: `rs.mo` это обращение к члену, `rs.mo + 1` нет.
     */
    if (token.kind === "identifier" && token.end <= offset) {
        return isSymbolToken(tokens[at - 1], ".") ? at - 1 : -1;
    }

    return isSymbolToken(token, ".") ? at : -1;
}

/** Открывающая скобка для закрывающей на этом месте; -1, если её нет. */
function matchBackwards(
    tokens: readonly IRslToken[],
    closingIndex: number
): number {
    let depth = 0;

    for (let at = closingIndex; at >= 0; at--) {
        const token = tokens[at];

        if (token.kind !== "symbol") {
            continue;
        }

        if (CLOSING.has(token.raw)) {
            depth++;
        } else if (OPENING.has(token.raw)) {
            depth--;

            if (depth === 0) {
                return at;
            }
        }
    }

    return -1;
}
