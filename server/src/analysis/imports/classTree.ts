import { CompletionItemKind } from "vscode-languageserver";

import { sameUri, uriKey } from "../../core/identity/uriKey";
import type { IRslCatalogSymbol } from "../../indexing/workspaceCatalog";
import { normalizeIdentifier } from "../../parsing/lexer";
import type { WorkspaceIndex } from "../../workspaceIndex";
import { findRslBaseClass, type IRslBaseClass } from "./baseClass";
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
        private readonly names: RslImporterNames,
        /** См. IRslBaseClassSearch.byNameAlone. */
        private readonly byNameAlone = false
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

            return symbol ? this.basesOf(symbol).map(placeOf) : [];
        }).slice(1);
    }

    /** Наследники всех этих классов; сами они тоже в ответе. */
    withDescendants(places: readonly IRslClassPlace[]): IRslClassPlace[] {
        return this.walk(places, item => this.heirsOf(item).map(placeOf));
    }

    /** Прямые наследники, в том числе те, чей предок — один из тёзок. */
    heirsOf(place: IRslClassPlace): IRslCatalogSymbol[] {
        const wanted = keyOf(place);

        return this.index.catalog.implementationsOf(lastName(place.path))
            .filter(heir => this.basesOf(heir)
                .some(base => keyOf(placeOf(base)) === wanted));
    }

    /** Прямой предок; несколько — если неизвестно, какой из них. */
    basesOf(symbol: IRslCatalogSymbol): readonly IRslCatalogSymbol[] {
        const { found, doubtful } = this.baseOf(symbol);

        return found ? [found] : doubtful;
    }

    /** Предок, если он определился; тёзки ответом не считаются. */
    baseOf(symbol: IRslCatalogSymbol): IRslBaseClass<IRslCatalogSymbol> {
        return symbol.baseClassName
            ? this.find(
                symbol.uri, symbol.baseClassName, symbol.container,
                item => item.symbolId !== symbol.symbolId ||
                    !sameUri(item.uri, symbol.uri)
            )
            : { doubtful: [] };
    }

    /**
     * О каком классе речь, если его имя стоит в этом файле.
     *
     * Несколько — выбрать нельзя: файл сам объявляет одноимённые в разных
     * областях или не видит ни одного.
     */
    seenFrom(uri: string, name: string): readonly IRslCatalogSymbol[] {
        const own = this.classesNamed(name).filter(item => sameUri(item.uri, uri));

        if (own.length > 0) {
            return own;
        }

        const { found, doubtful } = this.find(uri, name, "", () => true);

        return found ? [found] : doubtful;
    }

    classesOf(uri: string): IRslClassPlace[] {
        return this.index.catalog.classesOf(uri).map(placeOf);
    }

    /** Базы самого класса и предков, которых в проекте нет: `TBFile`. */
    outsideBases(place: IRslClassPlace): { uri: string; name: string }[] {
        return [place, ...this.ancestors(place)].flatMap(item => {
            const symbol = this.symbolOf(item);

            return symbol?.baseClassName && this.basesOf(symbol).length === 0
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
    private find(
        uri: string,
        name: string,
        container: string,
        isOther: (item: IRslCatalogSymbol) => boolean
    ): IRslBaseClass<IRslCatalogSymbol> {
        const around = container ? normalizePath(container).split(".") : [];

        return findRslBaseClass({
            name,
            named: this.classesNamed(name).filter(isOther),
            scopes: [...around, ""].map((_part, at) =>
                around.slice(0, around.length - at).join(".")),
            scopeOf: item => sameUri(item.uri, uri)
                ? normalizePath(item.container) : undefined,
            isOpen: item => !item.container && !item.isPrivate,
            fileOf: item => uriKey(item.uri),
            searchOrder: () =>
                [...this.names.searchOrder(uri)].map(item => uriKey(item)),
            fromImporters: () =>
                this.names.ownersOf(uri, name).map(item => uriKey(item)),
            byNameAlone: this.byNameAlone
        });
    }

    private classesNamed(name: string): IRslCatalogSymbol[] {
        return this.index.catalog.findByName(name)
            .filter(({ kind }) => kind === CompletionItemKind.Class);
    }
}

export function placeOf(symbol: IRslCatalogSymbol): IRslClassPlace {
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
