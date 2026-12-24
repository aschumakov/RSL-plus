import { CompletionItemKind } from "vscode-languageserver";

import { sameUri, uriKey } from "../../core/identity/uriKey";
import type { IRslCatalogSymbol } from "../../indexing/workspaceCatalog";
import { normalizeIdentifier } from "../../parsing/lexer";
import type { WorkspaceIndex } from "../../workspaceIndex";
import type { RslImporterNames } from "./importerNames";

/** Класс проекта; вложенный — путём «Внешний.Вложенный». */
export interface IRslClassPlace {
    uri: string;
    path: string;
}

/**
 * Предки и наследники классов по каталогу проекта.
 *
 * Модель закрытого файла может быть и не загружена, а члены и базы его
 * классов каталог знает всегда.
 */
export class RslClassTree {
    constructor(
        private readonly index: WorkspaceIndex,
        private readonly names: RslImporterNames
    ) {}

    /** Свой член класса, без унаследованных. */
    member(
        { uri, path }: IRslClassPlace,
        name: string
    ): IRslCatalogSymbol | undefined {
        return this.index.catalog.findByName(name).find(item =>
            samePath(item.container, path) && sameUri(item.uri, uri));
    }

    ancestors(place: IRslClassPlace): IRslClassPlace[] {
        return this.walk([place], item => {
            const symbol = this.symbolOf(item);
            const base = symbol && this.baseOf(symbol);

            return base ? [base] : [];
        }).slice(1);
    }

    /** Наследники всех этих классов; сами они тоже в ответе. */
    withDescendants(places: readonly IRslClassPlace[]): IRslClassPlace[] {
        return this.walk(places, item =>
            this.index.catalog.implementationsOf(lastName(item.path))
                .filter(heir => {
                    const base = this.baseOf(heir);

                    return base !== undefined && keyOf(base) === keyOf(item);
                })
                .map(placeOf));
    }

    classesOf(uri: string): IRslClassPlace[] {
        return this.index.catalog.classesOf(uri).map(placeOf);
    }

    /** Базы самого класса и предков, которых в проекте нет: `TBFile`. */
    outsideBases(place: IRslClassPlace): { uri: string; name: string }[] {
        return [place, ...this.ancestors(place)].flatMap(item => {
            const symbol = this.symbolOf(item);

            return symbol?.baseClassName && !this.baseOf(symbol)
                ? [{ uri: item.uri, name: symbol.baseClassName }] : [];
        });
    }

    private walk(
        from: readonly IRslClassPlace[],
        next: (place: IRslClassPlace) => IRslClassPlace[]
    ): IRslClassPlace[] {
        /* Ошибочная цепочка по кругу обход не зацикливает. */
        const seen = new Map(from.map(place => [keyOf(place), place]));

        for (const place of seen.values()) {
            for (const item of next(place)) {
                if (!seen.has(keyOf(item))) {
                    seen.set(keyOf(item), item);
                }
            }
        }

        return [...seen.values()];
    }

    private symbolOf(
        { uri, path }: IRslClassPlace
    ): IRslCatalogSymbol | undefined {
        return this.classesNamed(lastName(path)).find(item =>
            samePath(placeOf(item).path, path) && sameUri(item.uri, uri));
    }

    /** База ищется там, где объявлен сам класс: рядом, в файле, в Import. */
    private baseOf(symbol: IRslCatalogSymbol): IRslClassPlace | undefined {
        if (!symbol.baseClassName) {
            return undefined;
        }

        const named = this.classesNamed(symbol.baseClassName)
            .filter(item => item.symbolId !== symbol.symbolId ||
                !sameUri(item.uri, symbol.uri));
        const around = symbol.container ? symbol.container.split(".") : [];

        for (let depth = around.length; depth >= 0; depth--) {
            const container = around.slice(0, depth).join(".");
            const near = named.find(item =>
                sameUri(item.uri, symbol.uri) &&
                samePath(item.container, container));

            if (near) {
                return placeOf(near);
            }
        }

        const [owner] = this.names.leadsFrom(symbol.uri, symbol.baseClassName);
        const found = owner !== undefined && named.find(item =>
            item.container === "" && sameUri(item.uri, owner));

        return found ? placeOf(found) : undefined;
    }

    private classesNamed(name: string): IRslCatalogSymbol[] {
        return this.index.catalog.findByName(name)
            .filter(({ kind }) => kind === CompletionItemKind.Class);
    }
}

function placeOf(symbol: IRslCatalogSymbol): IRslClassPlace {
    return {
        uri: symbol.uri,
        path: (symbol.container ? symbol.container + "." : "") + symbol.name
    };
}

function keyOf({ uri, path }: IRslClassPlace): string {
    return uriKey(uri) + "#" + normalizePath(path);
}

function samePath(left: string, right: string): boolean {
    return normalizePath(left) === normalizePath(right);
}

function normalizePath(path: string): string {
    return path.split(".").map(normalizeIdentifier).join(".");
}

function lastName(path: string): string {
    return path.slice(path.lastIndexOf(".") + 1);
}
