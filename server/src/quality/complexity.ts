import type { IRslToken } from "../parsing/lexer";
import { isSymbolToken } from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import {
    headerTokens,
    isSemicolon,
    isUnitNode,
    wordOf,
    type ICodeUnit
} from "../analysis/codeUnits";

/**
 * Сложность кода для читателя.
 *
 * Правила — Cognitive Complexity из SonarQube, её же считает BSL Language
 * Server для 1С: каждое IF, WHILE и FOR стоит единицу и ещё по единице за
 * каждый уровень, в который вложено; ELIF, ELSE и ONERROR — единицу; цепочка
 * из одинаковых AND или OR — единицу, сколько бы звеньев в ней ни было.
 *
 * Число ветвей само по себе (цикломатическая сложность) здесь не считается:
 * на рабочем проекте оно добавляет к этой оценке три процента макросов.
 */
export interface IComplexityPart {
    node: IRslSyntaxNode;
    /** Цена самой конструкции с её условием. */
    own: number;
    /** Вместе со всем вложенным. */
    total: number;
    /** Сложность этого блока, если вынести его в свою процедуру. */
    alone: number;
    parts: IComplexityPart[];
}

export interface IUnitComplexity {
    total: number;
    parts: IComplexityPart[];
    /** Самая глубокая цепочка вложенных IF, WHILE и FOR. */
    deepest: readonly IRslSyntaxNode[];
    /** Циклы, не вложенные в другие циклы. */
    loops: readonly IRslSyntaxNode[];
    /** IF, ELIF и WHILE: у них есть условие. */
    conditions: readonly IRslSyntaxNode[];
    onErrors: readonly IRslSyntaxNode[];
    branches: readonly IRslSyntaxNode[];
}

const NESTING = new Set(["IfStatement", "WhileStatement", "ForStatement"]);
const CLAUSES = new Set(["ElseIfClause", "ElseClause", "OnErrorClause"]);

export function measureComplexity(unit: ICodeUnit): IUnitComplexity {
    const loops: IRslSyntaxNode[] = [];
    const conditions: IRslSyntaxNode[] = [];
    const onErrors: IRslSyntaxNode[] = [];
    const branches: IRslSyntaxNode[] = [];
    let deepest: IRslSyntaxNode[] = [];

    const walk = (
        node: IRslSyntaxNode,
        chain: IRslSyntaxNode[],
        inLoop: boolean,
        parts: IComplexityPart[]
    ): void => {
        for (const child of node.children) {
            if (isUnitNode(child)) {
                continue;
            }

            const nesting = NESTING.has(child.kind);

            if (!nesting && !CLAUSES.has(child.kind)) {
                walk(child, chain, inLoop, parts);
                continue;
            }

            const part: IComplexityPart = {
                node: child,
                own: nesting ? chain.length + 1 : 1,
                total: 0,
                alone: 0,
                parts: []
            };
            const inner = nesting ? [...chain, child] : chain;
            const loop = child.kind === "WhileStatement" ||
                child.kind === "ForStatement";

            if (inner.length > deepest.length) {
                deepest = inner;
            }

            if (loop && !inLoop) {
                loops.push(child);
            }

            if (child.kind === "IfStatement") {
                branches.push(child);
            }

            if (child.kind === "OnErrorClause") {
                onErrors.push(child);
            } else if (
                child.kind !== "ElseClause" && child.kind !== "ForStatement"
            ) {
                conditions.push(child);
            }

            parts.push(part);
            walk(child, inner, inLoop || loop, part.parts);
        }
    };
    const parts: IComplexityPart[] = [];

    walk(unit.node, [], false, parts);

    const chains = logicalChains(unit.tokens);
    const loose = addChains(parts, chains, 0, chains.length);

    return {
        total: loose + sum(parts, 0).total,
        parts,
        deepest,
        loops,
        conditions,
        onErrors,
        branches
    };
}

/**
 * Блок, с которого стоит начать, если вынести целиком нечего.
 *
 * Самая внешняя конструкция часто обнимает весь макрос, и указать на неё —
 * ничего не сказать. Поэтому спускаемся, пока блок забирает почти всё.
 */
export function heaviestPart(
    complexity: IUnitComplexity
): IComplexityPart | undefined {
    let parts: readonly IComplexityPart[] = complexity.parts;
    let found: IComplexityPart | undefined;

    while (parts.length > 0) {
        found = parts.reduce((best, part) =>
            part.total > best.total ? part : best);

        if (found.total * 4 <= complexity.total * 3) {
            break;
        }

        parts = found.parts;
    }

    return found;
}

/** Сколько AND и OR в условии конструкции. */
export function logicalOperators(node: IRslSyntaxNode): number {
    return headerTokens(node).filter(isLogical).length;
}

function isLogical(token: IRslToken): boolean {
    const word = wordOf(token);

    return word === "and" || word === "or";
}

/** Смещения, где начинается новая цепочка AND или OR. */
function logicalChains(tokens: readonly IRslToken[]): number[] {
    const result: number[] = [];
    let levels = [""];

    for (const token of tokens) {
        if (isSymbolToken(token, "(")) {
            levels.push("");
        } else if (isSymbolToken(token, ")")) {
            if (levels.length > 1) {
                levels.pop();
            }
        } else if (isSemicolon(token)) {
            levels = [""];
        } else if (isLogical(token)) {
            const word = wordOf(token);

            if (levels[levels.length - 1] !== word) {
                levels[levels.length - 1] = word;
                result.push(token.start);
            }
        }
    }

    return result;
}

/**
 * Отнести цепочки [from, to) к самым внутренним блокам.
 *
 * И блоки, и цепочки идут по порядку текста, поэтому хватает одного прохода.
 * Возвращает, сколько цепочек не попало ни в один блок.
 */
function addChains(
    parts: readonly IComplexityPart[],
    chains: readonly number[],
    from: number,
    to: number
): number {
    let at = from;
    let loose = 0;

    for (const part of parts) {
        for (; at < to && chains[at] < part.node.start; at++) {
            loose++;
        }

        const first = at;

        while (at < to && chains[at] < part.node.end) {
            at++;
        }

        if (at > first) {
            part.own += addChains(part.parts, chains, first, at);
        }
    }

    return loose + to - at;
}

/** Посчитать total и alone; levels — сколько блоков снаружи. */
function sum(
    parts: readonly IComplexityPart[],
    levels: number
): { total: number; blocks: number } {
    let total = 0;
    let blocks = 0;

    for (const part of parts) {
        const own = Number(NESTING.has(part.node.kind));
        const inside = sum(part.parts, levels + own);
        const count = own + inside.blocks;

        part.total = part.own + inside.total;
        /* Без внешних уровней каждый вложенный блок станет дешевле. */
        part.alone = part.total - levels * count;
        total += part.total;
        blocks += count;
    }

    return { total, blocks };
}
