import * as fs from "fs";
import * as path from "path";

import { pathToUri } from "../core/identity/filePath";
import { contentFingerprint } from "../analysis/contentFingerprint";
import type { RslReferenceGraph } from "../analysis/referenceGraph";
import { uriKey } from "../core/identity/uriKey";
import {
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable
} from "../core/indexDirectory";
import { decodeRslSourceText } from "../core/textDecoding";
import { signature } from "./declarations";
import { lazy } from "./lazyModules";
import type { RslCliCatalog } from "../indexing/projectCatalog";
import { GraphMissingError, type IRslQueryArguments } from "./queryArguments";
import type { IQueryAnswer } from "./queryOutput";

/**
 * Поиск ссылок и граф вызовов для команд запросов.
 */

/** Что поиск ссылок держит между запросами одного процесса. */
export class ReferenceSession {
    readonly referenceIndex = new (lazy.referenceIndex().ReferenceIndex)();
    readonly shards = new (lazy.referenceShards().RslReferenceShardStore)();
    private analysis: import("../application/projectAnalysis").RslProjectAnalysis |
        undefined;
    private graph: Promise<RslReferenceGraph> | undefined;

    constructor(
        private readonly catalog: RslCliCatalog,
        private readonly libraryPaths: readonly string[],
        private readonly indexDirectory: string
    ) {
        this.referenceIndex.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceIndex)
        );
        this.shards.configurePersistence(
            path.join(indexDirectory, RSL_INDEX_FILES.referenceShards)
        );
    }

    /** Модель проекта: после правки файлов собирается заново из каталога. */
    project(): import("../application/projectAnalysis").RslProjectAnalysis {
        if (!this.analysis) {
            this.analysis = new (lazy.analysis().RslProjectAnalysis)({
                contextRoot: this.catalog.contextRoot,
                libraryPaths: this.libraryPaths
            });
            this.analysis.prepare();
            this.analysis.loadCatalog(
                [...this.catalog.allRecords()].map(item => item.record)
            );
        }

        return this.analysis;
    }

    /**
     * Граф ссылок, сверенный с каталогом; нет на диске — пустой.
     *
     * Изменённые файлы граф узнаёт из каталога: их ссылки и ссылки тех, на
     * кого они повлияли, поиск разберёт сам.
     */
    openGraph(): Promise<RslReferenceGraph> {
        this.graph ??= this.loadGraph();

        return this.graph;
    }

    /** На диске появился новый граф: прочитать его при следующем запросе. */
    reopenGraph(): void {
        this.graph = undefined;
    }

    private async loadGraph(): Promise<RslReferenceGraph> {
        const graph = new (lazy.referenceGraph().RslReferenceGraph)({
            mayContain: (uri, fingerprint, names) =>
                this.referenceIndex.mayContain(uri, fingerprint, names),
            onAffected: uri => this.shards.invalidate(uri)
        });
        const records = [...this.catalog.allRecords()];

        graph.configurePersistence(
            path.join(this.indexDirectory, RSL_INDEX_FILES.referenceGraph)
        );
        graph.libraries = this.libraryPaths;

        this.shards.graph = graph;

        if (!await graph.load(new Set(
            records.map(item => uriKey(item.record.uri))
        ))) {
            return graph;
        }

        const stale = records.filter(({ record }) =>
            !graph.confirm(record.uri, { ...record.stamp, blob: record.blob })
        );

        await this.readIntoGraph(graph, stale.map(item => item.file));

        return graph;
    }

    private async readIntoGraph(
        graph: RslReferenceGraph,
        files: readonly string[]
    ): Promise<void> {
        if (files.length === 0) {
            return;
        }

        /* По нему граф решает, чьи ссылки задело изменение. */
        await this.referenceIndex.whenLoaded();

        for (const file of files) {
            const uri = pathToUri(file);
            const record = this.catalog.record(file);
            let source: string;

            try {
                source = decodeRslSourceText(fs.readFileSync(file));
            } catch (_error) {
                graph.remove(uri);
                continue;
            }

            if (record) {
                graph.read({
                    ...lazy.graphBuilder().describeRslGraphFile(uri, record),
                    ...record.stamp,
                    fingerprint: contentFingerprint(source)
                });
            }
        }
    }

    async invalidate(files: readonly string[]): Promise<void> {
        if (files.length === 0) {
            return;
        }

        this.analysis = undefined;

        const graph = await this.graph;

        if (graph) {
            await this.readIntoGraph(graph, files);
        }

        for (const file of files) {
            const uri = pathToUri(file);

            this.referenceIndex.invalidate(uri);
            this.shards.invalidate(uri);
        }
    }
}

export function withRelations(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (
        relations: import("./relations").RslRelations
    ) => Promise<IQueryAnswer>
): Promise<IQueryAnswer> {
    return withReferences(args, catalog, session, async search => {
        const graph = await search.openGraph();
        const relations = new (lazy.relations().RslRelations)({
            catalog,
            graph,
            project: search.project(),
            referenceIndex: search.referenceIndex,
            signature
        });

        if (!relations.complete()) {
            throw new GraphMissingError(
                "граф ссылок не построен или устарел: rsl-plus index build " +
                "(около минуты), в редакторе он строится сам", 1
            );
        }

        return action(relations);
    });
}

export async function withReferences(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (search: ReferenceSession) => Promise<IQueryAnswer>
): Promise<IQueryAnswer> {
    const indexDirectory = resolveRslIndexDirectory(
        catalog.contextRoot,
        args.indexDirectory
    );
    const lock = new RslIndexWriterLock(indexDirectory);
    /*
     * Писать в индекс только если он свободен: работающий сервер — владелец.
     * Без блокировки найденное просто не запоминается.
     */
    const writable = fs.existsSync(indexDirectory) && lock.acquire();

    setRslIndexWritable(writable);

    try {
        const search = session ||
            new ReferenceSession(catalog, args.libraryPaths, indexDirectory);

        await search.openGraph();

        const result = await action(search);

        if (writable) {
            await Promise.allSettled([
                search.referenceIndex.flush(),
                search.shards.flush(),
                search.shards.graph?.flush()
            ]);
        }

        return result;
    } finally {
        lock.release();
        setRslIndexWritable(true);
    }
}
