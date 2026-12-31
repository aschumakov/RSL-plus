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

import { placeOf, RslClassTree } from "../../analysis/imports/classTree";
import { RslImporterNames } from "../../analysis/imports/importerNames";
import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { normalizeIdentifier } from "../../parsing/lexer";
import type { IRslCatalogSymbol } from "../../indexing/workspaceCatalog";
import type { WorkspaceIndex } from "../../workspaceIndex";

/**
 * Дерево классов проекта для навигации: предок находится так же, как в F2 и
 * в командной строке, а если Import о нём молчит — по имени.
 */
export function rslNavigationClassTree(
    index: WorkspaceIndex,
    platform?: PlatformModuleCatalog
): RslClassTree {
    return new RslClassTree(index, new RslImporterNames(index, platform), true);
}

/** Классы-наследники: Go to Implementation. */
export function findRslImplementations(
    index: WorkspaceIndex,
    className: string,
    /** Файл, из которого спрашивают: он и решает, о каком классе речь. */
    fromUri?: string,
    tree = rslNavigationClassTree(index)
): Location[] {
    if (!className) {
        return [];
    }

    const targets = fromUri ? tree.seenFrom(fromUri, className) : [];
    /* Класса в проекте не видно, например он из платформы: все по имени. */
    const heirs = targets.length > 0
        ? targets.flatMap(target => tree.heirsOf(placeOf(target)))
        : index.catalog.implementationsOf(className);

    return [...new Set(heirs)].map(symbol => toLocation(symbol));
}

/** Элемент иерархии для класса под курсором. */
export function prepareRslTypeHierarchy(
    index: WorkspaceIndex,
    className: string,
    fromUri?: string,
    tree = rslNavigationClassTree(index)
): TypeHierarchyItem[] {
    const seen = fromUri ? tree.seenFrom(fromUri, className) : [];

    return (seen.length > 0 ? seen : classesNamed(index, className))
        .map(symbol => toItem(symbol));
}

/** Родители: у RSL база одна; несколько — если неизвестно, какая из них. */
export function rslSupertypes(
    index: WorkspaceIndex,
    item: TypeHierarchyItem,
    tree = rslNavigationClassTree(index)
): TypeHierarchyItem[] {
    const current = findClass(index, item);

    return current ? tree.basesOf(current).map(base => toItem(base)) : [];
}

/** Потомки: те, у кого базовым указан этот класс. */
export function rslSubtypes(
    index: WorkspaceIndex,
    item: TypeHierarchyItem,
    tree = rslNavigationClassTree(index)
): TypeHierarchyItem[] {
    /* Элемент иерархии знает своё место — значит знает, о каком классе речь. */
    const current = findClass(index, item);

    return current
        ? tree.heirsOf(placeOf(current)).map(symbol => toItem(symbol)) : [];
}

function classesNamed(
    index: WorkspaceIndex,
    name: string
): IRslCatalogSymbol[] {
    const wanted = normalizeIdentifier(name);

    return index.catalog.findByName(name).filter(symbol =>
        symbol.kind === CompletionItemKind.Class &&
        normalizeIdentifier(symbol.name) === wanted);
}

/** Класс на том же месте; файл успели изменить — первый с этим именем. */
function findClass(
    index: WorkspaceIndex,
    item: TypeHierarchyItem
): IRslCatalogSymbol | undefined {
    const inFile = classesNamed(index, item.name)
        .filter(symbol => symbol.uri === item.uri);
    const { line, character } = item.selectionRange.start;

    return inFile.find(symbol =>
        symbol.line === line && symbol.character === character) || inFile[0];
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
