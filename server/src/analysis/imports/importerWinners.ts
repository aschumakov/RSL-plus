import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { pickDeterministicCandidate } from "../../indexing/moduleNames";
import { RslProjectIndexView } from "../../indexing/projectIndexView";
import {
    RSL_MAX_LISTED_IMPORTERS,
    type WorkspaceIndex
} from "../../workspaceIndex";

/** Кому правка Import подменит объявление. */
export interface IRslImporterProblem {
    /** Одноимённое объявление; пусто — проверить не удалось. */
    name: string;
    importer: string;
}

/** Модули цепочки Import в порядке поиска: файл → место. */
type SearchOrder = ReadonlyMap<string, number>;

/**
 * Не сработает ли у тех, кто подключает файл, другое одноимённое объявление.
 *
 * Имя ищут сначала в своих Import, потом в Import этих модулей. Удалённый
 * Import отодвигает модуль дальше, и у подключившего раньше него может
 * оказаться чужая процедура с тем же именем — хотя в самом файле не
 * изменилось ничего.
 *
 * Отвечает каталог проекта: модели подключивших в памяти могут и не быть.
 */
export class RslImporterWinners {
    private readonly view: RslProjectIndexView;
    private readonly old = new Map<string, SearchOrder>();
    private importers: readonly string[] | undefined;

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly uri: string,
        private readonly before: readonly string[],
        private readonly platform?: PlatformModuleCatalog
    ) {
        this.view = new RslProjectIndexView(index);
    }

    /** Что изменит такой набор Import; undefined — ничего. */
    problem(after: readonly string[]): IRslImporterProblem | undefined {
        if (!this.index.ensureImportersKnown()) {
            return { name: "", importer: "" };
        }

        /* Порядок меняется только у того, что достижимо через сами Import. */
        const names = this.doubledNames(this.moved(after));

        if (names.size === 0) {
            return undefined;
        }

        this.importers ||= this.allImporters();

        if (this.importers.length > RSL_MAX_LISTED_IMPORTERS) {
            return { name: "", importer: "" };
        }

        for (const importer of this.importers) {
            const own = this.index.projectExports.of(importer);
            let old = this.old.get(importer);

            if (!old) {
                old = this.searchOrder(importer, this.before);
                this.old.set(importer, old);
            }

            const next = this.searchOrder(importer, after);

            for (const [name, owners] of names) {
                /* Своё объявление сильнее любого из подключённых. */
                if (
                    !own.has(name) &&
                    firstOf(owners, old) !== firstOf(owners, next)
                ) {
                    return { name, importer };
                }
            }
        }

        return undefined;
    }

    /** Модули, до которых путь через Import файла стал другим. */
    private moved(after: readonly string[]): Set<string> {
        const next = this.targetsOf(after);
        const result = new Set<string>();

        this.targetsOf(this.before).forEach((target, at) => {
            if (next[at] !== target) {
                result.add(target);
            }
        });
        next.forEach(target => result.add(target));

        const kept = this.targetsOf(this.before);
        let same = 0;

        while (same < kept.length && kept[same] === next[same]) {
            result.delete(kept[same++]);
        }

        for (const target of result) {
            this.linksOf(target).forEach(item => result.add(item));
        }

        return result;
    }

    private doubledNames(
        modules: ReadonlySet<string>
    ): Map<string, ReadonlySet<string>> {
        const { projectExports } = this.index;
        const result = new Map<string, ReadonlySet<string>>();

        for (const module of modules) {
            for (const name of projectExports.of(module)) {
                const owners = projectExports.who(name);

                if (owners.size > 1) {
                    result.set(name, owners);
                }
            }
        }

        return result;
    }

    /** Все, кто подключает файл сам или через других. */
    private allImporters(): string[] {
        const result = new Set<string>([this.uri]);

        for (const uri of result) {
            for (const importer of this.view.dependentsOf(uri)) {
                result.add(importer.uri);
            }

            if (result.size > RSL_MAX_LISTED_IMPORTERS + 1) {
                break;
            }
        }

        result.delete(this.uri);

        return [...result];
    }

    private searchOrder(from: string, own: readonly string[]): SearchOrder {
        const order = new Map<string, number>([[from, 0]]);

        for (const uri of order.keys()) {
            const targets = uri === this.uri
                ? this.targetsOf(own)
                : this.linksOf(uri);

            for (const target of targets) {
                if (!order.has(target)) {
                    order.set(target, order.size);
                }
            }
        }

        return order;
    }

    private linksOf(uri: string): readonly string[] {
        const links = linksIn(this.index);
        let result = links.get(uri);

        if (!result) {
            result = this.targetsOf(this.view.importsOf(uri));
            links.set(uri, result);
        }

        return result;
    }

    /** В какие файлы ведут написанные Import — по порядку. */
    private targetsOf(names: readonly string[]): string[] {
        const result: string[] = [];

        for (const name of names) {
            if (this.platform?.knowsModule(name) === true) {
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
}

function firstOf(
    owners: ReadonlySet<string>,
    order: SearchOrder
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

/** Связи Import одни на все файлы, пока не изменился состав проекта. */
const linksByIndex = new WeakMap<WorkspaceIndex, {
    key: string;
    links: Map<string, readonly string[]>;
}>();

function linksIn(index: WorkspaceIndex): Map<string, readonly string[]> {
    const key = `${index.catalog.revision}:${index.workspaceFilesRevision}`;
    let known = linksByIndex.get(index);

    if (known?.key !== key) {
        known = { key, links: new Map() };
        linksByIndex.set(index, known);
    }

    return known.links;
}
