import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { pickDeterministicCandidate } from "../../indexing/moduleNames";
import { RslProjectIndexView } from "../../indexing/projectIndexView";
import type { WorkspaceIndex } from "../../workspaceIndex";

/** Модули цепочки Import в порядке поиска: файл → место. */
export type RslSearchOrder = ReadonlyMap<string, number>;

export interface IRslImportLink {
    from: string;
    to: string;
}

interface IKnownLinks {
    key: string;
    links: Map<string, readonly string[]>;
    importers: Map<string, readonly string[]>;
    /** Ответы, которые считают сверх самих связей. */
    derived: Map<string, unknown>;
}

const knownByIndex = new WeakMap<WorkspaceIndex, IKnownLinks>();

/**
 * Связи Import всего проекта: куда ведут и кто подключает.
 *
 * Отвечает каталог проекта: модели файлов в памяти могут и не быть. Связи
 * одни на все вопросы, пока не изменился состав проекта.
 */
export class RslImportLinks {
    readonly view: RslProjectIndexView;

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly platform?: PlatformModuleCatalog
    ) {
        this.view = new RslProjectIndexView(index);
    }

    /** Файлы, которые подключает этот, по порядку. */
    of(uri: string): readonly string[] {
        const { links } = this.known();
        let result = links.get(uri);

        if (!result) {
            result = this.targetsOf(this.view.importsOf(uri));
            links.set(uri, result);
        }

        return result;
    }

    /** Кто подключает файл сам. */
    importersOf(uri: string): readonly string[] {
        const { importers } = this.known();
        let result = importers.get(uri);

        if (!result) {
            result = this.view.dependentsOf(uri).map(item => item.uri);
            importers.set(uri, result);
        }

        return result;
    }

    /** Посчитать один раз на состав проекта. */
    once<T>(name: string, count: () => T): T {
        const { derived } = this.known();

        if (!derived.has(name)) {
            derived.set(name, count());
        }

        return derived.get(name) as T;
    }

    /** В какие файлы ведут написанные Import — по порядку. */
    targetsOf(names: readonly string[]): string[] {
        const result: string[] = [];

        for (const name of names) {
            if (this.platform?.importsPlatformModule(name, written =>
                this.view.resolveModule(written).kind !== "missing")) {
                continue;
            }

            const found = this.view.resolveModule(name);

            if (found.kind === "resolved") {
                result.push(found.value);
            } else if (found.kind === "ambiguous") {
                result.push(pickDeterministicCandidate(
                    found.candidates, uri => uri
                ));
            }
        }

        return result;
    }

    /** Порядок, в котором файл ищет имена; links — если Import уже другие. */
    searchOrder(
        from: string,
        links: (uri: string) => readonly string[] = uri => this.of(uri),
        without: readonly IRslImportLink[] = []
    ): RslSearchOrder {
        const order = new Map<string, number>([[from, 0]]);

        for (const uri of order.keys()) {
            for (const target of links(uri)) {
                if (
                    !order.has(target) &&
                    !without.some(link => link.from === uri && link.to === target)
                ) {
                    order.set(target, order.size);
                }
            }
        }

        return order;
    }

    private known(): IKnownLinks {
        const key = `${this.index.catalog.revision}:` +
            this.index.workspaceFilesRevision;
        let known = knownByIndex.get(this.index);

        if (known?.key !== key) {
            known = {
                key, links: new Map(), importers: new Map(), derived: new Map()
            };
            knownByIndex.set(this.index, known);
        }

        return known;
    }
}

/** Чьё объявление найдётся первым. */
export function firstOf(
    owners: Iterable<string>,
    order: RslSearchOrder
): string | undefined {
    let first: string | undefined;
    let place = Infinity;

    for (const uri of owners) {
        const at = order.get(uri);

        if (at !== undefined && at < place) {
            place = at;
            first = uri;
        }
    }

    return first;
}
