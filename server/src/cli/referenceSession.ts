import * as fs from "fs";
import * as path from "path";

import { pathToUri, uriToPath } from "../core/identity/filePath";
import { contentFingerprint } from "../analysis/contentFingerprint";
import type { RslReferenceGraph } from "../analysis/referenceGraph";
import { pathListKey, uriKey } from "../core/identity/uriKey";
import {
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable
} from "../core/indexDirectory";
import { decodeRslSourceText } from "../core/textDecoding";
import { lazy } from "./lazyModules";
import type { IRslCatalogRecord } from "../indexing/catalogStore";
import type { RslCliCatalog } from "../indexing/projectCatalog";
import { GraphMissingError, type IRslQueryArguments } from "./queryArguments";

/**
 * Поиск ссылок и граф вызовов для команд запросов.
 */

/** Больше файлов заново не разбираются: быстрее построить граф. */
const COMPLETE_LIMIT = 1500;

/** Что поиск ссылок держит между запросами одного процесса. */
export class ReferenceSession {
    readonly referenceIndex = new (lazy.referenceIndex().ReferenceIndex)();
    readonly shards = new (lazy.referenceShards().RslReferenceShardStore)();
    private analysis: import("../application/projectAnalysis").RslProjectAnalysis |
        undefined;
    private graph: Promise<RslReferenceGraph> | undefined;
    /** Модули библиотек, по которым собраны модель и граф. */
    private library: readonly IRslCatalogRecord[] | undefined;
    /** Каталог с тех пор сверили с диском: модули могли смениться. */
    private libraryUnchecked = true;
    private graphOutdated = false;

    constructor(
        private readonly catalog: RslCliCatalog,
        private readonly libraryPaths: readonly string[],
        private readonly indexDirectory: string,
        /**
         * Привести к этим библиотекам граф, посчитанный с другими.
         *
         * Обычно он годится и так: в rsl-plus.json и в редакторе пути бывают
         * разные, а граф пишет редактор.
         */
        private readonly sameLibraries = false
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
        this.checkLibrary();

        if (!this.analysis) {
            this.analysis = new (lazy.analysis().RslProjectAnalysis)({
                contextRoot: this.catalog.contextRoot,
                libraryPaths: this.libraryPaths,
                scannedLibraries: this.catalog.libraries,
                /* Порядок тот же, что у собственного обхода. */
                files: [...this.catalog.files].sort()
            });
            this.analysis.prepare();
            this.analysis.loadCatalog([
                ...this.catalog.allRecords(), ...this.catalog.libraryRecords()
            ].map(item => item.record));
        }

        return this.analysis;
    }

    /**
     * Граф ссылок, сверенный с каталогом; нет на диске — пустой.
     *
     * Изменённые файлы граф узнаёт из каталога: их ссылки и ссылки тех, на
     * кого они повлияли, поиск разберёт сам.
     */
    async openGraph(): Promise<RslReferenceGraph> {
        this.graph ??= this.loadGraph();

        const graph = await this.graph;

        this.checkLibrary();

        if (this.graphOutdated) {
            this.graphOutdated = false;
            await this.followLibrary(graph);
        }

        return graph;
    }

    /** Сменились ли модули библиотек с прошлого вопроса. */
    private checkLibrary(): void {
        if (!this.libraryUnchecked) {
            return;
        }

        this.libraryUnchecked = false;

        const current = this.catalog.libraryRecords().map(item => item.record);
        const known = this.library;

        if (known?.length === current.length &&
            current.every((record, at) => record === known[at])) {
            return;
        }

        this.library = current;
        this.graphOutdated = true;

        if (known) {
            this.analysis = undefined;
        }
    }

    /** Забыть в графе ссылки, которые задело обновление поставки. */
    private async followLibrary(graph: RslReferenceGraph): Promise<void> {
        const { libraryPaths } = this;

        if (graph.size > 0 && !this.sameLibraries && pathListKey(
            graph.savedLibraries) !== pathListKey(libraryPaths)) {
            graph.libraries = graph.savedLibraries;

            return;
        }

        graph.libraries = libraryPaths;

        if (graph.size === 0) {
            this.shards.forgetAll();
        }

        const library = lazy.graphBuilder()
            .describeRslGraphLibraries(this.catalog);

        if (library) {
            /* По нему граф решает, чьи ссылки задело изменение. */
            await this.referenceIndex.whenLoaded();
            graph.useLibraryFiles(library);
        }
    }

    /**
     * Граф, который отвечает за все файлы; undefined — его надо строить.
     *
     * Файлы, за которые он не отвечает (их только что правили или задела
     * чужая правка), разбираются здесь же и кладутся в него.
     */
    async completeGraph(): Promise<RslReferenceGraph | undefined> {
        const graph = await this.openGraph();
        const project = this.project();

        await this.referenceIndex.whenLoaded();

        const records = new Map(
            [...this.catalog.allRecords()].map(item => [item.record.uri, item])
        );
        const missing = graph.missing([...records.keys()]);

        if (missing.length > COMPLETE_LIMIT) {
            return undefined;
        }

        for (const uri of missing) {
            const { file, record } = records.get(uri)!;
            let source: string;

            try {
                source = decodeRslSourceText(fs.readFileSync(file));
            } catch (_error) {
                continue;
            }

            graph.put({
                ...lazy.graphBuilder().describeRslGraphFile(uri, record),
                ...record.stamp,
                fingerprint: contentFingerprint(source),
                links: project.collectOutgoingLinks(uri, source)
            });
        }

        this.readMissingNames(graph);

        return graph;
    }

    /**
     * Прочитать имена файлов, которых ещё нет в указателе.
     *
     * Граф и указатель имён пишутся отдельно, и после смены ветки один
     * бывает новее другого.
     */
    private readMissingNames(graph: RslReferenceGraph): void {
        for (const uri of graph.withoutNames()) {
            try {
                this.referenceIndex.indexSource(uri, decodeRslSourceText(
                    fs.readFileSync(uriToPath(uri))
                ));
            } catch (_error) {
                /* Файл исчез между сверкой и чтением: имён в нём нет. */
            }
        }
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
        this.shards.graph = graph;

        this.graphOutdated = true;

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

            /* Без имён файла граф не скажет «нигде не упомянуто». */
            this.referenceIndex.indexSource(uri, source);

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
        this.libraryUnchecked = true;

        if (files.length === 0) {
            return;
        }

        this.analysis = undefined;

        const graph = await this.graph;

        for (const file of files) {
            const uri = pathToUri(file);

            this.referenceIndex.invalidate(uri);
            this.shards.invalidate(uri);
        }

        if (graph) {
            await this.readIntoGraph(graph, files);
        }
    }
}

/** Модель проекта без графа ссылок: кто кого подключает и запускает. */
export function projectOf(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session?: ReferenceSession
): import("../application/projectAnalysis").RslProjectAnalysis {
    return (session || new ReferenceSession(
        catalog,
        args.libraryPaths,
        resolveRslIndexDirectory(catalog.contextRoot, args.indexDirectory)
    )).project();
}

export function withRelations<T>(
    args: Pick<IRslQueryArguments, "libraryPaths" | "indexDirectory">,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (relations: import("./relations").RslRelations) => Promise<T> | T
): Promise<T> {
    return withReferences(args, catalog, session, async search => {
        return action(new (lazy.relations().RslRelations)({
            catalog,
            graph: await requireGraph(search),
            project: search.project()
        }));
    });
}

/** Граф, который знает ссылки всех файлов; иначе «вызовов нет» — неправда. */
export async function requireGraph(
    search: ReferenceSession
): Promise<RslReferenceGraph> {
    const graph = await search.completeGraph();

    if (!graph) {
        throw new GraphMissingError(
            "граф ссылок не построен или устарел: rsl-plus index build " +
            "(около минуты), в редакторе он строится сам", 1
        );
    }

    return graph;
}

export async function withReferences<T>(
    args: Pick<IRslQueryArguments, "libraryPaths" | "indexDirectory">,
    catalog: RslCliCatalog,
    session: ReferenceSession | undefined,
    action: (search: ReferenceSession) => Promise<T>
): Promise<T> {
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
