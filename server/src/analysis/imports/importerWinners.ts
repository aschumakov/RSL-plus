/*
 * Не подменит ли правка Import процедуру тем, кто подключает файл.
 *
 * Проверяет каждого подключившего по каталогу проекта. Им пользуется
 * importChange, на который опираются советы и действия с Import.
 */

import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { uriKey } from "../../core/identity/uriKey";
import {
    RSL_MAX_LISTED_IMPORTERS,
    type WorkspaceIndex
} from "../../workspaceIndex";
import {
    firstOf,
    type IRslImportLink,
    RslImportLinks,
    type RslSearchOrder
} from "./importLinks";

/** Кому правка Import подменит объявление. */
export interface IRslImporterProblem {
    /** Одноимённое объявление; пусто — проверить не удалось. */
    name: string;
    importer: string;
}

/** Больше чужих Import — перебор их наборов стоит дороже совета. */
const MAX_WEAK_LINKS = 5;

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
    private readonly links: RslImportLinks;
    private readonly old = new Map<string, RslSearchOrder>();
    /** Один набор Import спрашивают для каждого подключившего. */
    private readonly targets = new Map<readonly string[], readonly string[]>();
    private importers: readonly string[] | undefined;

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly uri: string,
        private readonly before: readonly string[],
        platform?: PlatformModuleCatalog
    ) {
        this.links = new RslImportLinks(index, platform);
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
            const old = this.oldOrder(importer);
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
            const seen = this.oldOrder(importer);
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
        weak: readonly IRslImportLink[]
    ): boolean {
        /* Путь, который ни к одному объявлению не ведёт, ничего не решает. */
        const links = weak.filter(({ to }) => {
            const below = this.oldOrder(to);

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
    private weakLinks(importer: string, seen: RslSearchOrder): IRslImportLink[] {
        const own = uriKey(this.uri);
        const sources = new Map<string, number>();

        for (const uri of seen.keys()) {
            for (const target of new Set(this.links.of(uri))) {
                sources.set(target, (sources.get(target) || 0) + 1);
            }
        }

        /* Общему файлу такой совет не дают вовсе: см. problem. */
        return [...seen.keys()]
            .filter(uri => uriKey(uri) < own && !this.isShared(uri))
            .flatMap(from => [...new Set(this.links.of(from))]
                .filter(to => to !== importer && (sources.get(to) || 0) > 1)
                .map(to => ({ from, to })));
    }

    /** Модули, до которых путь через Import файла стал другим. */
    private moved(after: readonly string[]): Set<string> {
        const next = this.targetsOf(after);
        const kept = this.targetsOf(this.before);
        const result = new Set<string>();

        kept.forEach((target, at) => {
            if (next[at] !== target) {
                result.add(target);
            }
        });
        next.forEach(target => result.add(target));

        let same = 0;

        while (same < kept.length && kept[same] === next[same]) {
            result.delete(kept[same++]);
        }

        for (const target of result) {
            this.links.of(target).forEach(item => result.add(item));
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
            this.links.importersOf(uri).forEach(item => result.add(item));

            if (result.size > RSL_MAX_LISTED_IMPORTERS + 1) {
                break;
            }
        }

        result.delete(file);

        return [...result];
    }

    private isShared(uri: string): boolean {
        return this.links.once("shared " + uri, () =>
            this.allImporters(uri).length > RSL_MAX_LISTED_IMPORTERS);
    }

    /** Порядок поиска при нынешних Import: его спрашивают для каждой правки. */
    private oldOrder(from: string): RslSearchOrder {
        let order = this.old.get(from);

        if (!order) {
            order = this.searchOrder(from, this.before);
            this.old.set(from, order);
        }

        return order;
    }

    private targetsOf(own: readonly string[]): readonly string[] {
        let result = this.targets.get(own);

        if (!result) {
            result = this.links.targetsOf(own);
            this.targets.set(own, result);
        }

        return result;
    }

    /** own — Import самого файла: в каталоге они ещё прежние. */
    private searchOrder(
        from: string,
        own: readonly string[],
        without: readonly IRslImportLink[] = []
    ): RslSearchOrder {
        const links = this.targetsOf(own);

        return this.links.searchOrder(
            from,
            uri => uri === this.uri ? links : this.links.of(uri),
            without
        );
    }
}
