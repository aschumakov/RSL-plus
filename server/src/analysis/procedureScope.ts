import {
    BLOCK_BOUNDARY_KEYWORDS,
    KEYWORDS,
    STATEMENT_KEYWORDS
} from "../language/rslLanguageReference";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import { parseRslExpressionTokens } from "../parsing/expressionParser";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import { getScopeChain } from "../resolver/scopeLookup";
import { isCallableKind, type RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Что рефакторингу нужно знать о тексте вокруг выделения.
 *
 * Здесь только то, что общо для нескольких действий: где кончается оператор,
 * какая процедура его окружает, какие имена в ней уже заняты. Правила
 * безопасности у каждого действия свои и живут рядом с ним.
 */

export const RSL_STATEMENT_WORDS = new Set<string>([
    ...STATEMENT_KEYWORDS,
    ...BLOCK_BOUNDARY_KEYWORDS
]);

export const RSL_RESERVED_WORDS = new Set<string>(KEYWORDS);

/** Слова, после которых идёт заголовок блока, а не обычный оператор. */
export const RSL_HEADER_WORDS = new Set<string>([
    "macro",
    "class",
    "if",
    "elif",
    "while",
    "for",
    "with",
    "onerror"
]);

/** Процедура, внутри которой лежит смещение; самая внутренняя. */
export function enclosingRslProcedure(
    module: IIndexedModule,
    offset: number
): RslSymbol | undefined {
    return getScopeChain(module.symbolTree, offset)
        .filter(({ kind }) => isCallableKind(kind))
        .pop();
}

/**
 * Имена, которые новому имени брать нельзя.
 *
 * Объявления видны не все: переменная бывает полем класса, чужой по Import
 * или не объявленной вовсе. Поэтому занято любое слово, которое в процедуре
 * уже стоит, — кроме членов объекта: `rs.value` новому имени не помеха.
 * Без процедуры — слова всего файла: так выбирают имя новой процедуре.
 */
export function rslNamesInUse(
    module: IIndexedModule,
    procedure?: RslSymbol
): Set<string> {
    const taken = new Set<string>(RSL_RESERVED_WORDS);
    const { start, end } = procedure?.range ??
        { start: 0, end: module.source.length };

    for (const scope of getScopeChain(module.symbolTree, start)) {
        for (const symbol of scope.children) {
            taken.add(normalizeIdentifier(symbol.name));
        }
    }

    rslTokensIn(module.syntax.tokens, start, end).forEach((token, at, all) => {
        if (token.kind === "identifier" && !isAfterDot(all, at)) {
            taken.add(normalizeIdentifier(token.value));
        }
    });

    return taken;
}

/** Значимые токены, целиком лежащие в границах. */
export function rslTokensIn(
    tokens: readonly IRslToken[],
    start: number,
    end: number
): IRslToken[] {
    const result: IRslToken[] = [];

    for (let at = lowerBoundTokenIndex(tokens, start); at < tokens.length; at++) {
        if (tokens[at].end > end) {
            break;
        }

        result.push(tokens[at]);
    }

    return result;
}

/**
 * Границы оператора, внутри которого лежит смещение.
 *
 * Началом считается первый токен после предыдущей `;`, заголовка блока или
 * границы процедуры; концом — своя `;`. Если оператор не кончается точкой с
 * запятой, границы не определены: гадать, где он кончился, рефакторингу
 * незачем.
 */
export function rslStatementAround(
    module: IIndexedModule,
    offset: number
): { start: number; end: number } | undefined {
    const tokens = module.syntax.tokens;
    let start = -1;
    let depth = 0;
    /*
     * Заголовок блока — не оператор, и точки с запятой у него нет.
     *
     * Без отдельной границы `Macro Run(a, b)` слипался бы с первой строкой
     * тела, и объявление, вынесенное «перед оператором», уезжало бы к
     * заголовку процедуры.
     */
    let header = false;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const previous = tokens[index - 1];

        /* Заголовок без скобок кончается переводом строки. */
        if (
            header &&
            depth === 0 &&
            previous &&
            start >= 0 &&
            token.line > previous.endLine
        ) {
            if (offset <= previous.end) {
                return undefined;
            }

            start = -1;
            header = false;
        }

        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[") {
                depth++;
            } else if (token.raw === ")" || token.raw === "]") {
                depth = depth > 0 ? depth - 1 : 0;

                if (depth === 0 && header && token.raw === ")") {
                    if (offset <= token.end) {
                        /* Смещение внутри заголовка: оператора здесь нет. */
                        return undefined;
                    }

                    start = -1;
                    header = false;
                }

                continue;
            } else if (token.raw === ";" && depth === 0) {
                if (start >= 0 && token.start >= offset) {
                    return { start, end: token.start + 1 };
                }

                start = -1;
                header = false;

                continue;
            }
        }

        if (
            depth === 0 &&
            token.kind === "identifier" &&
            RSL_STATEMENT_WORDS.has(normalizeIdentifier(token.value))
        ) {
            if (start >= 0 && token.start > offset) {
                /* Оператор кончился ключевым словом, а не точкой с запятой. */
                return undefined;
            }

            const word = normalizeIdentifier(token.value);

            /*
             * После ELSE и END начинается новый оператор. Пока он считался
             * одним с ними, объявление «перед оператором» вставало перед
             * ELSE — в соседнюю ветку.
             */
            start = word === "else" || word === "end" ? -1 : token.start;
            header = RSL_HEADER_WORDS.has(word);

            continue;
        }

        if (start < 0) {
            start = token.start;
        }
    }

    return undefined;
}

/**
 * Тело With, внутри которого стоит участок; сам With целиком — не внутри.
 *
 * `Old` в теле With бывает членом его объекта. Тот же текст за пределами With
 * значит уже другое, поэтому переносить его через эту границу нельзя.
 */
export function enclosingRslWith(
    module: IIndexedModule,
    start: number,
    end = start
): IRslSyntaxNode | undefined {
    let found: IRslSyntaxNode | undefined;
    let nodes: readonly IRslSyntaxNode[] = module.syntax.root.children;

    for (;;) {
        const around = nodes.find(node =>
            node.start <= start && end <= node.end &&
            (node.start < start || end < node.end));

        if (!around) {
            return found;
        }

        if (around.kind === "WithStatement" && around.start < start) {
            found = around;
        }

        nodes = around.children;
    }
}

/** Отступ строки, в которой лежит смещение. */
export function lineIndent(module: IIndexedModule, offset: number): string {
    const source = module.source;
    const lineStart = Math.max(0, source.lastIndexOf("\n", offset - 1) + 1);
    let end = lineStart;

    while (
        end < source.length &&
        (source.charAt(end) === " " || source.charAt(end) === "\t")
    ) {
        end++;
    }

    return source.slice(lineStart, end);
}

/** Стоит ли перед смещением на его строке только пробел. */
export function startsRslLine(
    module: IIndexedModule,
    offset: number
): boolean {
    const lineStart = Math.max(
        0,
        module.source.lastIndexOf("\n", offset - 1) + 1
    );

    return !module.source.slice(lineStart, offset).trim();
}

/**
 * Ссылки на имя внутри процедуры: номера токенов.
 *
 * Обращение к члену объекта — `document.status` — сюда не попадает: это другое
 * имя, живущее в другом месте.
 */
export function rslReferencesTo(
    module: IIndexedModule,
    procedure: RslSymbol,
    name: string
): number[] {
    const wanted = normalizeIdentifier(name);
    const tokens = module.syntax.tokens;
    const result: number[] = [];

    for (
        let index = lowerBoundTokenIndex(tokens, procedure.range.start);
        index < tokens.length && tokens[index].end <= procedure.range.end;
        index++
    ) {
        const token = tokens[index];

        if (
            token.kind !== "identifier" ||
            normalizeIdentifier(token.value) !== wanted
        ) {
            continue;
        }

        if (!isAfterDot(tokens, index)) {
            result.push(index);
        }
    }

    return result;
}

/**
 * Стоит ли на этом месте целое выражение, а не обрывок соседнего.
 *
 * В `2 * 3 + 4` кусок `3 + 4` отдельно не считается, в `Foo(a + 1)` скобки
 * принадлежат вызову, а слева от `=` стоит место, а не значение.
 */
export function isWholeRslExpression(
    tokens: readonly IRslToken[],
    first: number,
    last: number,
    /** Первый токен оператора: левее чужой код. */
    statement: number
): boolean {
    let from = first;
    let to = last;

    for (let depth = 0; from > statement; from--) {
        const token = tokens[from - 1];

        depth += closes(token) ? 1 : 0;

        if (depth === 0 && separates(token)) {
            break;
        }

        depth -= opens(token) ? 1 : 0;
    }

    for (let depth = 0; to < tokens.length - 1; to++) {
        const token = tokens[to + 1];

        depth += opens(token) ? 1 : 0;

        if (depth === 0 && separates(token)) {
            break;
        }

        depth -= closes(token) ? 1 : 0;
    }

    const root = parseRslExpressionTokens(tokens.slice(from, to + 1));
    const { start } = tokens[first];
    const { end } = tokens[last];
    const isWhole = (node: IRslSyntaxNode, parent?: IRslSyntaxNode): boolean => {
        const place = parent?.children.indexOf(node);

        return node.start === start && node.end === end
            ? node.kind !== "UnknownExpression" && node.operator !== ":" &&
                /* Чему присваивают, что вызывают, формат вывода. */
                !(parent?.kind === "AssignmentExpression" && place === 0) &&
                !(parent?.kind === "PostfixAccessExpression" && place === 0) &&
                !(parent?.operator === ":" && place === 1)
            : node.children.some(child => isWhole(child, node));
    };

    return root !== undefined && isWhole(root);
}

function opens(token: IRslToken): boolean {
    return isSymbolToken(token, "(") || isSymbolToken(token, "[");
}

function closes(token: IRslToken): boolean {
    return isSymbolToken(token, ")") || isSymbolToken(token, "]");
}

/** Граница выражения: скобка вокруг, запятая, конец или слово оператора. */
function separates(token: IRslToken): boolean {
    return opens(token) || closes(token) || isSymbolToken(token, ",") ||
        isSymbolToken(token, ";") || token.kind === "identifier" &&
            RSL_STATEMENT_WORDS.has(normalizeIdentifier(token.value));
}
