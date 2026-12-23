import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { uriKey } from "../../core/identity/uriKey";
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

interface IImportLink {
    from: string;
    to: string;
}

/** Больше чужих Import — перебор их наборов стоит дороже совета. */
const MAX_WEAK_LINKS = 5;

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

        this.importers ||= this.allImporters(this.uri);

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

    /**
     * Изменит ли такой набор Import чужое имя, если выполнят и советы для
     * других файлов — все или часть.
     *
     * Каждый совет верен порознь, а вместе они отодвигают один и тот же
     * модуль дальше одноимённого. Поэтому файл оглядывается на советы файлов,
     * которые по порядку раньше: первому оглядываться не на кого, и вместе
     * они остаются верны в любом составе.
     *
     * Какие советы у соседа, без его текста не узнать. Перебираются все
     * Import, без которых модуль остался бы виден; если их много — отказ.
     */
    shakyWithOthers(after: readonly string[]): IRslImporterProblem | undefined {
        const names = this.doubledNames(this.moved(after));

        if (names.size === 0) {
            return undefined;
        }

        this.importers ||= this.allImporters(this.uri);

        for (const importer of [this.uri, ...this.importers]) {
            const own = this.index.projectExports.of(importer);
            const seen = this.searchOrder(importer, this.before);
            const weak = this.weakLinks(importer, seen);

            for (const [name, owners] of weak.length > 0 ? names : []) {
                const visible = [...owners].filter(uri => seen.has(uri));

                if (
                    visible.length > 1 && !own.has(name) &&
                    !this.isSteady(importer, after, visible, weak)
                ) {
                    return { name, importer };
                }
            }
        }

        return undefined;
    }

    /** Один ли победитель до и после правки при любом наборе чужих советов. */
    private isSteady(
        importer: string,
        after: readonly string[],
        owners: readonly string[],
        weak: readonly IImportLink[]
    ): boolean {
        /* Путь, который ни к одному объявлению не ведёт, ничего не решает. */
        const links = weak.filter(({ to }) => {
            const below = this.searchOrder(to, this.before);

            return owners.some(uri => below.has(uri));
        });

        if (links.length > MAX_WEAK_LINKS) {
            return false;
        }

        for (let set = 1; set < 1 << links.length; set++) {
            const without = links.filter((_, at) => set & 1 << at);

            if (
                firstOf(owners,
                    this.searchOrder(importer, this.before, without)) !==
                firstOf(owners, this.searchOrder(importer, after, without))
            ) {
                return false;
            }
        }

        return true;
    }

    /** Import более ранних файлов, которые мог бы убрать их собственный совет. */
    private weakLinks(importer: string, seen: SearchOrder): IImportLink[] {
        const own = uriKey(this.uri);
        const sources = new Map<string, number>();

        for (const uri of seen.keys()) {
            for (const target of new Set(this.linksOf(uri))) {
                sources.set(target, (sources.get(target) || 0) + 1);
            }
        }

        /* Общему файлу такой совет не дают вовсе: см. problem. */
        return [...seen.keys()]
            .filter(uri => uriKey(uri) < own && !this.isShared(uri))
            .flatMap(from => [...new Set(this.linksOf(from))]
                .filter(to => to !== importer && (sources.get(to) || 0) > 1)
                .map(to => ({ from, to })));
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
    private allImporters(file: string): string[] {
        const result = new Set<string>([file]);

        for (const uri of result) {
            for (const importer of this.view.dependentsOf(uri)) {
                result.add(importer.uri);
            }

            if (result.size > RSL_MAX_LISTED_IMPORTERS + 1) {
                break;
            }
        }

        result.delete(file);

        return [...result];
    }

    private isShared(uri: string): boolean {
        const { shared } = linksIn(this.index);
        let result = shared.get(uri);

        if (result === undefined) {
            result = this.allImporters(uri).length > RSL_MAX_LISTED_IMPORTERS;
            shared.set(uri, result);
        }

        return result;
    }

    private searchOrder(
        from: string,
        own: readonly string[],
        without: readonly IImportLink[] = []
    ): SearchOrder {
        const order = new Map<string, number>([[from, 0]]);

        for (const uri of order.keys()) {
            for (const target of this.linksFrom(uri, own)) {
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

    /** own — Import самого файла: в каталоге они ещё прежние. */
    private linksFrom(uri: string, own: readonly string[]): readonly string[] {
        return uri === this.uri ? this.targetsOf(own) : this.linksOf(uri);
    }

    private linksOf(uri: string): readonly string[] {
        const { links } = linksIn(this.index);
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
    owners: Iterable<string>,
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
const linksByIndex = new WeakMap<WorkspaceIndex, IKnownLinks>();

interface IKnownLinks {
    key: string;
    links: Map<string, readonly string[]>;
    /** Подключают ли файл больше RSL_MAX_LISTED_IMPORTERS других. */
    shared: Map<string, boolean>;
}

function linksIn(index: WorkspaceIndex): IKnownLinks {
    const key = `${index.catalog.revision}:${index.workspaceFilesRevision}`;
    let known = linksByIndex.get(index);

    if (known?.key !== key) {
        known = { key, links: new Map(), shared: new Map() };
        linksByIndex.set(index, known);
    }

    return known;
}
