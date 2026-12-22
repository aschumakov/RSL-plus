import { type IRslToken, lowerBoundTokenIndex } from "../parsing/lexer";

/**
 * Поиск по лексемам файла.
 */

/** Конец выражения справа от `=`: дальше присваиваемого значения нет. */
export function endsStatement(token: IRslToken | undefined): boolean {
    return !token ||
        (token.kind === "symbol" && (token.raw === ";" || token.raw === ","));
}

export function findTokenIndex(
    tokens: IRslToken[],
    token: IRslToken
): number {
    const index = lowerBoundTokenIndex(tokens, token.start);

    for (let current = index; current < tokens.length; current++) {
        const candidate = tokens[current];

        if (candidate.start !== token.start) {
            break;
        }

        if (candidate === token || candidate.end === token.end) {
            return current;
        }
    }

    return -1;
}
export function upperBoundByStart(tokens: readonly IRslToken[], start: number): number {
    let left = 0;
    let right = tokens.length;

    while (left < right) {
        const middle = (left + right) >>> 1;

        if (tokens[middle].start <= start) {
            left = middle + 1;
        } else {
            right = middle;
        }
    }

    return left;
}

/**
 * Стоит ли точка внутри значения, которое присваивает `имя = значение`.
 *
 * Значение кончается точкой с запятой или скобкой, открытой до него: в
 * `if ((rs = F()) and rs.MoveNext())` второе rs — уже новое.
 */
export function isInsideAssignedValue(
    tokens: readonly IRslToken[],
    target: number,
    offset: number
): boolean {
    let depth = 0;

    for (
        let at = upperBoundByStart(tokens, target);
        at < tokens.length;
        at++
    ) {
        const token = tokens[at];

        if (token.start >= offset) {
            return depth >= 0 && token.start > target &&
                tokens[at - 1].start > target;
        }

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(" || token.raw === "[") {
            depth++;
        } else if (token.raw === ")" || token.raw === "]") {
            if (--depth < 0) {
                return false;
            }
        } else if (token.raw === ";") {
            return false;
        }
    }

    return false;
}
