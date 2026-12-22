import { splitRslParameters } from "../language/argumentList";
import {
    isTriviaToken,
    lowerBoundTokenIndex,
    type IRslToken
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";

/*
 * Вызов под курсором и подписи параметров — разбор без ответа редактору.
 *
 * Им пользуются и подсказка параметров, и вывод типов (аргумент на месте
 * параметра), поэтому он лежит в анализе, а не в слое возможностей.
 */

export interface ICallContext {
    callee: IRslToken;
    activeParameter: number;
}

/**
 * Вызов и номер аргумента по потоку токенов.
 *
 * Полной модели для этого не нужно, поэтому подсказка параметров умеет
 * отвечать и до её готовности: см. buildRslReferenceSignatureHelp.
 */
export function findRslCallContext(
    allTokens: readonly IRslToken[],
    offset: number
): ICallContext | undefined {
    /*
     * Обход идёт от позиции курсора назад, а не по всему файлу.
     *
     * Прежде поток токенов фильтровался целиком и копировался в новый
     * массив: на модуле 700 КБ это сотни тысяч элементов на каждое
     * нажатие «(» или «,». Незакрытая скобка вызова лежит рядом с
     * курсором, поэтому цена теперь зависит от размера вызова.
     */
    let depth = 0;
    let openIndex = -1;

    for (let index = lowerBoundTokenIndex(allTokens, offset) - 1; index >= 0; index--) {
        const token = allTokens[index];

        if (!isCallToken(token)) {
            continue;
        }

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === ")") {
            depth++;
            continue;
        }

        if (token.raw === "(") {
            if (depth === 0) {
                openIndex = index;
                break;
            }

            depth--;
            continue;
        }

        /* Точка с запятой закрывает оператор: вызова здесь нет. */
        if (token.raw === ";") {
            return undefined;
        }
    }

    if (openIndex <= 0) {
        return undefined;
    }

    const callee = previousCallToken(allTokens, openIndex);

    if (!callee || callee.kind !== "identifier") {
        return undefined;
    }

    return {
        callee,
        activeParameter: countArguments(allTokens, openIndex, offset)
    };
}

/** Токены, из которых состоит вызов: без пробелов, комментариев и блоков. */
function isCallToken(token: IRslToken): boolean {
    return token.kind !== "square" && !isTriviaToken(token);
}

function previousCallToken(
    tokens: readonly IRslToken[],
    index: number
): IRslToken | undefined {
    for (let at = index - 1; at >= 0; at--) {
        if (isCallToken(tokens[at])) {
            return tokens[at];
        }
    }

    return undefined;
}

/**
 * Номер аргумента, в котором стоит курсор.
 *
 * Считаются запятые своего уровня: вложенные вызовы и индексы к номеру
 * аргумента отношения не имеют.
 */
function countArguments(
    tokens: readonly IRslToken[],
    openIndex: number,
    offset: number
): number {
    let active = 0;
    let parentheses = 0;
    let brackets = 0;

    for (let index = openIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.start >= offset) {
            break;
        }

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            parentheses++;
        } else if (token.raw === ")") {
            if (parentheses === 0) {
                break;
            }

            parentheses--;
        } else if (token.raw === "[") {
            brackets++;
        } else if (token.raw === "]") {
            brackets = Math.max(0, brackets - 1);
        } else if (
            token.raw === "," && parentheses === 0 && brackets === 0
        ) {
            active++;
        }
    }

    return active;
}

export function extractParameterLabels(symbol: RslSymbol): string[] {
    const detail = String(symbol.completionItem.detail || "");
    const nameIndex = detail.toLowerCase().indexOf(
        symbol.name.toLowerCase()
    );
    const open = detail.indexOf("(", nameIndex + symbol.name.length);

    if (nameIndex < 0 || open < 0) {
        return [];
    }

    let depth = 0;
    let close = -1;

    for (let index = open; index < detail.length; index++) {
        const character = detail.charAt(index);
        if (character === "(") {
            depth++;
        } else if (character === ")") {
            depth--;
            if (depth === 0) {
                close = index;
                break;
            }
        }
    }

    if (close < 0) {
        return [];
    }

    return splitRslParameters(detail.substring(open + 1, close))
        .filter(item => item.length > 0);
}
