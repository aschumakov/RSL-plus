
import {
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import { clip } from "../core/accountNumbers";
import { innermostOf, type InnermostAt } from "../core/nestedRanges";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";

export type { IRslSourceNote as ISourceNote } from "../../../shared/protocol/position";

/** Кусок кода, который меряется сам по себе. */
export interface ICodeUnit {
    name: string;
    kind: "macro" | "body";
    node: IRslSyntaxNode;
    /** Токены без вложенных макросов и классов: они меряются отдельно. */
    tokens: readonly IRslToken[];
}

/** Файл, макрос или класс и его место среди других. */
interface ICodeScope {
    node: IRslSyntaxNode;
    parent?: ICodeScope;
    /** Вложенные макросы и классы — по порядку текста. */
    children: ICodeScope[];
    /** Имя вместе с внешними: `Класс.Метод`; у файла пусто. */
    name: string;
}

/**
 * Один обход дерева на версию файла: что во что вложено.
 *
 * Спрашивают об этом на каждый макрос — чей он, что в нём и какие имена
 * видны, — и прежде каждый вопрос обходил дерево заново. Индекс строится по
 * первому вопросу и уходит вместе с деревом.
 */
const scopesByRoot = new WeakMap<
    IRslSyntaxNode,
    Map<IRslSyntaxNode, ICodeScope>
>();

function scopesOf(root: IRslSyntaxNode): Map<IRslSyntaxNode, ICodeScope> {
    let scopes = scopesByRoot.get(root);

    if (!scopes) {
        scopes = new Map();
        scopes.set(root, { node: root, children: [], name: "" });
        collectScopes(root, scopes.get(root) as ICodeScope, scopes);
        scopesByRoot.set(root, scopes);
    }

    return scopes;
}

function collectScopes(
    node: IRslSyntaxNode,
    owner: ICodeScope,
    scopes: Map<IRslSyntaxNode, ICodeScope>
): void {
    for (const child of node.children) {
        if (!isUnitNode(child)) {
            collectScopes(child, owner, scopes);
            continue;
        }

        const scope: ICodeScope = {
            node: child,
            parent: owner,
            children: [],
            name: (owner.name ? owner.name + "." : "") + (child.name || "")
        };

        owner.children.push(scope);
        scopes.set(child, scope);
        collectScopes(child, scope, scopes);
    }
}

/** Все макросы и классы файла в порядке текста. */
export function collectUnitNodes(root: IRslSyntaxNode): IRslSyntaxNode[] {
    /* Индекс строится сверху вниз по тексту, первым в нём стоит сам файл. */
    return [...scopesOf(root).keys()].slice(1);
}

const unitsByRoot = new WeakMap<IRslSyntaxNode, readonly ICodeUnit[]>();

/**
 * Макросы, методы, тела классов и код файла — в порядке текста.
 *
 * Файл делится один раз на версию: блоки нужны проверкам SQL и транзакций, а
 * затем и отчёту. Для одного макроса или класса — он сам и всё внутри него.
 */
export function collectCodeUnits(
    module: IIndexedModule,
    root: IRslSyntaxNode
): readonly ICodeUnit[] {
    const whole = module.syntax.root;
    let units = unitsByRoot.get(whole);

    if (!units) {
        units = [...scopesOf(whole).values()]
            .map(scope => unitOf(module, scope))
            .sort((left, right) => left.node.start - right.node.start);
        unitsByRoot.set(whole, units);
    }

    return root === whole
        ? units
        : units.filter(({ node }) => node !== whole &&
            root.start <= node.start && node.end <= root.end);
}

function unitOf(
    module: IIndexedModule,
    { node, name, children }: ICodeScope
): ICodeUnit {
    return {
        name: node.kind === "MacroDeclaration"
            ? name
            : node.kind === "ClassDeclaration"
                ? "Тело класса " + name
                : "Код вне макросов",
        kind: node.kind === "MacroDeclaration" ? "macro" : "body",
        node,
        tokens: ownTokens(
            module.syntax.tokens, node, children.map(child => child.node)
        )
    };
}

/** Свои переменные и параметры, без вложенных макросов и классов. */
export function declaredNames(
    node: IRslSyntaxNode,
    found = new Set<string>()
): Set<string> {
    for (const child of node.children) {
        if (isUnitNode(child)) {
            continue;
        }

        if (
            child.name &&
            (child.kind === "VariableDeclarator" || child.kind === "Parameter")
        ) {
            found.add(normalizeIdentifier(child.name));
        }

        declaredNames(child, found);
    }

    return found;
}

export function isUnitNode(node: IRslSyntaxNode): boolean {
    return node.kind === "MacroDeclaration" || node.kind === "ClassDeclaration";
}

const unitAtByRoot = new WeakMap<
    IRslSyntaxNode,
    InnermostAt<IRslSyntaxNode>
>();

/** Самый внутренний макрос или класс под курсором. */
export function unitNodeAt(
    root: IRslSyntaxNode,
    offset: number
): IRslSyntaxNode | undefined {
    let unitAt = unitAtByRoot.get(root);

    if (!unitAt) {
        unitAt = innermostOf(collectUnitNodes(root), true);
        unitAtByRoot.set(root, unitAt);
    }

    return unitAt(offset);
}

/** Этот макрос или класс и всё, во что он вложен, вплоть до файла. */
export function unitNodesAround(
    root: IRslSyntaxNode,
    node: IRslSyntaxNode
): IRslSyntaxNode[] {
    const result: IRslSyntaxNode[] = [];

    for (
        let scope = scopesOf(root).get(node);
        scope;
        scope = scope.parent
    ) {
        result.push(scope.node);
    }

    return result;
}

/** Имя вместе с внешними классами и макросами: `Класс.Метод`. */
export function fullUnitName(
    root: IRslSyntaxNode,
    node: IRslSyntaxNode
): string {
    return scopesOf(root).get(node)?.name || "";
}

/**
 * Макросы и классы с таким именем либо «Класс.Метод», на любой глубине.
 *
 * Полное совпадение одно и побеждает: `Run` — это макрос файла, даже если
 * методы Run есть и у классов. Без него подходят все.
 */
export function unitsNamed(
    root: IRslSyntaxNode,
    name: string
): Array<{ name: string; node: IRslSyntaxNode }> {
    const keyOf = (value: string): string =>
        value.split(".").map(normalizeIdentifier).join(".");
    const wanted = keyOf(name);
    const found = [...scopesOf(root).values()]
        .filter(scope => scope.parent)
        .map(scope => ({
            name: scope.name, node: scope.node, key: keyOf(scope.name)
        }))
        .filter(({ key }) => key === wanted || key.endsWith("." + wanted));
    const exact = found.find(item => item.key === wanted);

    return exact ? [exact] : found;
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
    return clip(
        source.slice(start, Math.min(end, start + limit * 8))
            .replace(/\s+/gu, " ").trim(),
        limit
    );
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
