/*
 * Иерархия классов и переход к реализациям.
 *
 * Наследников даёт каталог проекта, поэтому видны и закрытые файлы. База у
 * класса RSL одна.
 */

import {
    Location,
    SymbolKind,
    TypeHierarchyItem,
    CompletionItemKind
} from "vscode-languageserver";

import { normalizeIdentifier } from "../../parsing/lexer";
import type { IRslCatalogSymbol } from "../../indexing/workspaceCatalog";
import type { WorkspaceIndex } from "../../workspaceIndex";

/** Классы-наследники: Go to Implementation. */
export function findRslImplementations(
    index: WorkspaceIndex,
    className: string,
    /** Файл, из которого спрашивают: он и решает, о каком классе речь. */
    fromUri?: string
): Location[] {
    if (!className) {
        return [];
    }

    const target = fromUri
        ? index.catalog.classDeclaringUri(fromUri, className)
        : undefined;

    return subtypesOf(index, className, target)
        .map(symbol => toLocation(symbol));
}

/**
 * Наследники именно этого класса.
 *
 * Кандидат оставляется, если его база разрешается в тот же файл. Не
 * разрешилась — кандидат остаётся тоже: спрятать настоящего наследника
 * хуже, чем показать лишнего.
 */
function subtypesOf(
    index: WorkspaceIndex,
    className: string,
    targetUri: string | undefined
): readonly IRslCatalogSymbol[] {
    const candidates = index.catalog.implementationsOf(className);

    if (!targetUri) {
        return candidates;
    }

    return candidates.filter(symbol => {
        const resolved = index.catalog.classDeclaringUri(
            symbol.uri,
            symbol.baseClassName
        );

        return resolved === undefined || resolved === targetUri;
    });
}

/** Элемент иерархии для класса под курсором. */
export function prepareRslTypeHierarchy(
    index: WorkspaceIndex,
    className: string
): TypeHierarchyItem[] {
    const wanted = normalizeIdentifier(className);

    return index.catalog
        .findByName(className)
        .filter(symbol =>
            symbol.kind === CompletionItemKind.Class &&
            normalizeIdentifier(symbol.name) === wanted
        )
        .map(symbol => toItem(symbol));
}

/** Родители: у RSL база одна, поэтому цепочка линейная. */
export function rslSupertypes(
    index: WorkspaceIndex,
    item: TypeHierarchyItem
): TypeHierarchyItem[] {
    const current = findClass(index, item);

    if (!current || !current.baseClassName) {
        return [];
    }

    const bases = prepareRslTypeHierarchy(index, current.baseClassName);
    const target = index.catalog.classDeclaringUri(
        current.uri, current.baseClassName
    );

    /* Из одноимённых — тот, что виден классу; не решилось — все, как вниз. */
    return target ? bases.filter(base => base.uri === target) : bases;
}

/** Потомки: те, у кого базовым указан этот класс. */
export function rslSubtypes(
    index: WorkspaceIndex,
    item: TypeHierarchyItem
): TypeHierarchyItem[] {
    /* Элемент иерархии знает свой файл — значит знает, о каком классе речь. */
    return subtypesOf(index, item.name, item.uri)
        .map(symbol => toItem(symbol));
}

function findClass(
    index: WorkspaceIndex,
    item: TypeHierarchyItem
): IRslCatalogSymbol | undefined {
    const wanted = normalizeIdentifier(item.name);

    return index.catalog.findByName(item.name).find(symbol =>
        symbol.kind === CompletionItemKind.Class &&
        symbol.uri === item.uri &&
        normalizeIdentifier(symbol.name) === wanted
    );
}

function toLocation(symbol: IRslCatalogSymbol): Location {
    return Location.create(symbol.uri, symbolRange(symbol));
}

function toItem(symbol: IRslCatalogSymbol): TypeHierarchyItem {
    const range = symbolRange(symbol);

    return {
        name: symbol.name,
        kind: SymbolKind.Class,
        uri: symbol.uri,
        range,
        selectionRange: range,
        detail: symbol.baseClassName
            ? `наследник ${symbol.baseClassName}`
            : undefined
    };
}

function symbolRange(symbol: IRslCatalogSymbol) {
    return {
        start: { line: symbol.line, character: symbol.character },
        end: {
            line: symbol.line,
            character: symbol.character + symbol.name.length
        }
    };
}
