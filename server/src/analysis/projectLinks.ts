import { normalizeIdentifier } from "../parsing/lexer";
import type { WorkspaceIndex } from "../workspaceIndex";
import type { RslImporterNames } from "./imports/importerNames";
import {
    RSL_UNSEEN,
    type IRslGraphLink,
    type IRslGraphTarget,
    type RslReferenceGraph
} from "./referenceGraph";

/** Публичное объявление верхнего уровня: module/3:имя. */
const TOP_LEVEL = /^[^/]+\/[37]:([^/#]+)$/u;

/**
 * Ссылки проекта: из графа и те, что приходят через подключающий файл.
 *
 * Спрашивать граф мимо этого класса — значит терять вызовы из файлов без
 * своего Import.
 */
export class RslProjectLinks {
    constructor(
        readonly graph: RslReferenceGraph,
        private readonly index: WorkspaceIndex,
        private readonly names: RslImporterNames
    ) {}

    to(
        uri: string,
        symbolId: string,
        /** Сюда — файлы, где имя ведёт к цели не наверняка. */
        uncertain?: Map<string, "importers" | "file" | "with">
    ): IRslGraphLink[] {
        const name = TOP_LEVEL.exec(symbolId)?.[1];

        return [
            ...this.graph.linksTo(uri, symbolId),
            ...(name ? this.graph.unseenLinks(name) : [])
                .filter(link => {
                    if (!this.names.leadsTo(link.uri, name!, uri)) {
                        return false;
                    }

                    if (
                        uncertain &&
                        !this.names.leadsOnlyTo(link.uri, name!, uri)
                    ) {
                        uncertain.set(link.uri, "importers");
                    }

                    return true;
                })
        ];
    }

    /**
     * Вызовы имени, которого не видит ни файл, ни те, кто его подключает.
     *
     * Имя им даёт программа, запустившая файл, и какое именно — по проекту
     * не узнать: приписать их объявлению нельзя, но и промолчать тоже.
     */
    orphans(name: string): IRslGraphLink[] {
        const wanted = normalizeIdentifier(name);

        return this.graph.unseenLinks(wanted).filter(link =>
            this.names.ownersOf(link.uri, wanted).length === 0);
    }

    from(uri: string): IRslGraphTarget[] {
        return this.graph.linksFrom(uri).flatMap(link =>
            link.uri === RSL_UNSEEN
                ? this.names.ownersOf(uri, link.symbolId).flatMap(owner => {
                    const symbolId = this.publicId(owner, link.symbolId);

                    return symbolId ? [{ ...link, uri: owner, symbolId }] : [];
                })
                : [link]);
    }

    private publicId(uri: string, name: string): string | undefined {
        return this.index.catalog.findByName(name).find(item =>
            item.uri === uri && !item.isPrivate &&
            TOP_LEVEL.test(item.symbolId))?.symbolId;
    }
}
