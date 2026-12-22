import {
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../lexer";
import type { IRslSyntaxNode } from "../syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";

/** Кусок кода, который меряется сам по себе. */
export interface ICodeUnit {
    name: string;
    kind: "macro" | "body";
    node: IRslSyntaxNode;
    /** Токены без вложенных макросов и классов: они меряются отдельно. */
    tokens: readonly IRslToken[];
}

/** Макросы, методы, тела классов и код файла — в порядке текста. */
export function collectCodeUnits(
    module: IIndexedModule,
    root: IRslSyntaxNode
): ICodeUnit[] {
    const units: ICodeUnit[] = [];
    const visit = (node: IRslSyntaxNode, owner: string): void => {
        const inner: IRslSyntaxNode[] = [];

        collectInner(node, inner);

        const name = node.name || "";
        const full = owner ? owner + "." + name : name;

        units.push({
            name: node.kind === "MacroDeclaration"
                ? full
                : node.kind === "ClassDeclaration"
                    ? "Тело класса " + full
                    : "Код вне макросов",
            kind: node.kind === "MacroDeclaration" ? "macro" : "body",
            node,
            tokens: ownTokens(module.syntax.tokens, node, inner)
        });

        for (const child of inner) {
            visit(child, node.kind === "CompilationUnit" ? "" : full);
        }
    };

    visit(root, "");

    return units.sort((left, right) => left.node.start - right.node.start);
}

export function isUnitNode(node: IRslSyntaxNode): boolean {
    return node.kind === "MacroDeclaration" || node.kind === "ClassDeclaration";
}

/** Самый внутренний макрос или класс под курсором. */
export function unitNodeAt(
    root: IRslSyntaxNode,
    offset: number
): IRslSyntaxNode | undefined {
    for (const child of root.children) {
        if (child.start <= offset && offset <= child.end) {
            const inner = unitNodeAt(child, offset);

            if (inner || isUnitNode(child)) {
                return inner || child;
            }
        }
    }

    return undefined;
}

/** Макрос или класс по имени либо «Класс.Метод», на любой глубине. */
export function unitNodeNamed(
    root: IRslSyntaxNode,
    name: string
): IRslSyntaxNode | undefined {
    const [last, owner] = name.split(".").map(normalizeIdentifier).reverse();
    const visit = (
        node: IRslSyntaxNode,
        parent: string
    ): IRslSyntaxNode | undefined => {
        const inner: IRslSyntaxNode[] = [];

        collectInner(node, inner);

        for (const child of inner) {
            const own = normalizeIdentifier(child.name || "");
            const found = own === last && (!owner || owner === parent)
                ? child
                : visit(child, own);

            if (found) {
                return found;
            }
        }

        return undefined;
    };

    return visit(root, "");
}

function collectInner(node: IRslSyntaxNode, found: IRslSyntaxNode[]): void {
    for (const child of node.children) {
        if (isUnitNode(child)) {
            found.push(child);
        } else {
            collectInner(child, found);
        }
    }
}

function ownTokens(
    tokens: readonly IRslToken[],
    node: IRslSyntaxNode,
    inner: readonly IRslSyntaxNode[]
): IRslToken[] {
    const result: IRslToken[] = [];
    let from = lowerBoundTokenIndex(tokens, node.start);

    for (const child of [...inner, { start: node.end, end: node.end }]) {
        const to = lowerBoundTokenIndex(tokens, child.start);

        for (let at = from; at < to; at++) {
            result.push(tokens[at]);
        }

        from = lowerBoundTokenIndex(tokens, child.end);
    }

    return result;
}

export function wordOf(token: IRslToken | undefined): string {
    return token?.kind === "identifier"
        ? normalizeIdentifier(token.value)
        : "";
}

/** Заголовок IF, ELIF, WHILE, FOR, ONERROR: без закрывающего END. */
export function headerTokens(node: IRslSyntaxNode): readonly IRslToken[] {
    const tokens = node.tokens;

    return tokens.length > 1 && wordOf(tokens[tokens.length - 1]) === "end"
        ? tokens.slice(0, -1)
        : tokens;
}

export function headerEnd(node: IRslSyntaxNode): number {
    const tokens = headerTokens(node);

    return tokens.length > 0 ? tokens[tokens.length - 1].end : node.start;
}

/** Токены участка из уже отобранных. */
export function tokensBetween(
    tokens: readonly IRslToken[],
    start: number,
    end: number
): readonly IRslToken[] {
    return tokens.slice(
        lowerBoundTokenIndex(tokens, start),
        lowerBoundTokenIndex(tokens, end)
    );
}

/** Код участка одной строкой, не длиннее предела. */
export function excerpt(
    source: string,
    start: number,
    end: number,
    limit = 70
): string {
    const text = source.slice(start, Math.min(end, start + limit * 8))
        .replace(/\s+/gu, " ").trim();

    return text.length > limit ? text.slice(0, limit - 1) + "…" : text;
}

/**
 * Одинаков ли код.
 *
 * Регистр имён не важен, строк — важен: `"Да"` и `"ДА"` печатаются по-разному.
 */
export function tokenKey(token: IRslToken): string {
    return token.kind === "identifier"
        ? normalizeIdentifier(token.value)
        : token.raw;
}

/** «(», внутри которой стоит этот токен, в пределах оператора; -1 — нет. */
export function openBracketBefore(
    tokens: readonly IRslToken[],
    index: number
): number {
    for (let depth = 0, at = index - 1; at >= 0; at--) {
        if (isSymbolToken(tokens[at], ")")) {
            depth++;
        } else if (isSymbolToken(tokens[at], "(")) {
            if (depth-- === 0) {
                return at;
            }
        } else if (isSemicolon(tokens[at])) {
            break;
        }
    }

    return -1;
}

export function isSemicolon(token: IRslToken | undefined): boolean {
    return isSymbolToken(token, ";");
}
