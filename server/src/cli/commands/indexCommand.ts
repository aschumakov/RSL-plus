import * as fs from "fs";
import * as path from "path";

import { pathToUri, uriToPath } from "../../core/identity/filePath";
import type { IRslGraphFile } from "../../analysis/referenceGraph";
import { errorMessage } from "../../core/errorText";
import { readStampedFile } from "../../core/fileStamp";
import {
    normalizeRslProjectRoot,
    readRslGitHead,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable,
    writeRslIndexManifest
} from "../../core/indexDirectory";
import { readRslAhead } from "../../core/readAhead";
import { RslCatalogStore } from "../../indexing/catalogStore";
import { readRslGitSnapshot } from "../../indexing/gitSnapshot";
import { readPluginVersion } from "../../paths";
import { type IRslCheckOutput, RSL_CHECK_EXIT } from "../cliOutput";
import { lazy } from "../lazyModules";
import { catalogRecordOf, RslCliCatalog } from "../../indexing/projectCatalog";
import { type IRslQueryArguments, QueryError } from "../queryArguments";
import { ReferenceSession } from "../referenceSession";

/**
 * Команда index: состояние, построение и удаление индекса.
 */

export async function runIndexCommand(
    args: IRslQueryArguments,
    indexDirectory: string,
    output: IRslCheckOutput
): Promise<number> {
    const action = args.positional[0] || "status";

    if (action === "status") {
        const catalog = new RslCliCatalog({
            contextRoot: args.contextRoot,
            indexDirectory,
            libraryPaths: args.libraryPaths
        });
        const lock = new RslIndexWriterLock(indexDirectory);
        const owner = fs.existsSync(lock.path) ? lock.owner() : {};
        const status = {
            directory: indexDirectory,
            exists: fs.existsSync(indexDirectory),
            root: catalog.manifest?.root,
            pluginVersion: catalog.manifest?.pluginVersion,
            gitHead: catalog.manifest?.gitHead,
            currentGitHead: readRslGitHead(args.contextRoot),
            verifiedAt: catalog.manifest?.verifiedAt,
            projectFiles: catalog.files.length,
            indexedFiles: catalog.fromIndex,
            writerPid: owner.pid,
            linkedFiles: await linkedFiles(indexDirectory),
            sizeMB: Math.round(directorySize(indexDirectory) / 104857.6) / 10
        };

        if (args.format === "jsonl") {
            output.stdout(JSON.stringify(status));
        } else {
            for (const [name, value] of Object.entries(status)) {
                if (value !== undefined) {
                    output.stdout(name + ": " + value);
                }
            }
        }

        return RSL_CHECK_EXIT.ok;
    }

    const lock = new RslIndexWriterLock(indexDirectory);

    if (!lock.acquire()) {
        output.stderr(
            "rsl-plus index " + action + ": индекс занят процессом " +
            lock.owner().pid + " (сервер редактора?). Закройте его или " +
            "подождите"
        );

        return 1;
    }

    try {
        if (action === "clean") {
            lock.release();
            fs.rmSync(indexDirectory, { recursive: true, force: true });
            output.stderr("rsl-plus: индекс удалён: " + indexDirectory);

            return RSL_CHECK_EXIT.ok;
        }

        /* catalog — без графа ссылок: когда ответа ждут сейчас. */
        if (action !== "build" && action !== "catalog") {
            throw new QueryError("ожидается status, build или clean");
        }

        return await buildIndex(
            args, indexDirectory, output, action === "build"
        );
    } catch (error) {
        output.stderr("rsl-plus index " + action + ": " + errorMessage(error));

        return error instanceof QueryError ? error.code : RSL_CHECK_EXIT.internalFailure;
    } finally {
        lock.release();
    }
}

/** Сколько файлов в сохранённом графе ссылок. */
async function linkedFiles(indexDirectory: string): Promise<number> {
    const graph = new (lazy.referenceGraph().RslReferenceGraph)();

    graph.configurePersistence(
        path.join(indexDirectory, RSL_INDEX_FILES.referenceGraph)
    );

    return graph.savedFiles();
}

/**
 * Построить или освежить индекс: тот же каталог, что пишет сервер.
 *
 * Неизменные файлы (та же дата и размер, что в индексе, или тот же хэш
 * git) не читаются.
 */
async function buildIndex(
    args: IRslQueryArguments,
    indexDirectory: string,
    output: IRslCheckOutput,
    withGraph: boolean
): Promise<number> {
    const started = Date.now();
    const store = new RslCatalogStore({ saveDebounceMs: 3_600_000 });
    const files = new RslCliCatalog({
        contextRoot: args.contextRoot,
        indexDirectory,
        libraryPaths: args.libraryPaths
    }).files;
    const uris = files.map(file => pathToUri(file));

    setRslIndexWritable(true);
    store.configurePersistence(
        path.join(indexDirectory, RSL_INDEX_FILES.catalogStore)
    );

    /*
     * git отвечает из потока: под антивирусом запуск двух его процессов
     * занимает секунды. Индекса ещё нет — сверять нечего, и файлы читаются,
     * не дожидаясь ответа.
     */
    const git = readRslGitSnapshot(args.contextRoot, { inWorker: true });
    /*
     * Прочитанное до ответа git. Дольше держать нельзя: имена в записи —
     * куски исходника и не отпускают его, а это сотни мегабайт.
     */
    const waiting: Array<() => unknown> = [];
    const save = (): void => waiting.splice(0).forEach(record => record());
    let answered = false;

    store.useGitSnapshot(git);
    void git.then(() => {
        answered = true;
    });

    if (await store.load(uris) > 0) {
        await store.confirmByGit();
    }

    let read = 0;

    for await (const { item: uri, value } of readRslAhead(
        uris, item => readChanged(store, item)
    )) {
        if (value) {
            const { content, stamp } = value;

            if (!stamp) {
                /* Файл меняют прямо сейчас: прочтёт первый же запрос. */
                store.invalidate(uri);
                continue;
            }

            const record = catalogRecordOf(uriToPath(uri), stamp, content);

            read++;
            waiting.push(() => store.record(
                uri,
                record.declarations,
                record.imports,
                record.fileReferences,
                record.details,
                stamp
            ));

            if (answered) {
                save();
            }
        }
    }

    await git;
    save();
    store.retainWorkspaceFiles(uris);
    await store.flush();

    const linked = withGraph ? await buildGraph(args, indexDirectory) : 0;

    writeRslIndexManifest(indexDirectory, {
        root: normalizeRslProjectRoot(args.contextRoot),
        pluginVersion: readPluginVersion(),
        gitHead: readRslGitHead(args.contextRoot),
        verifiedAt: new Date().toISOString()
    });

    output.stderr(
        "rsl-plus: индекс готов: файлов " + files.length + ", прочитано " +
        read + (withGraph ? ", ссылки посчитаны у " + linked : "") + ", за " + ((Date.now() - started) / 1000).toFixed(1) + " с; " +
        indexDirectory
    );

    return RSL_CHECK_EXIT.ok;
}

/** Файл с диска; undefined — не изменился или не читается. */
async function readChanged(
    store: RslCatalogStore,
    uri: string
): Promise<Awaited<ReturnType<typeof readStampedFile>> | undefined> {
    if (store.isConfirmed(uri) || await store.isUnchanged(uri)) {
        return undefined;
    }

    try {
        return await readStampedFile(uriToPath(uri));
    } catch (_error) {
        return undefined;
    }
}

/**
 * Досчитать граф ссылок: только у новых, изменённых и задетых ими файлов.
 *
 * Возвращает, сколько файлов пришлось посчитать.
 */
async function buildGraph(
    args: IRslQueryArguments,
    indexDirectory: string
): Promise<number> {
    const catalog = new RslCliCatalog({
        contextRoot: args.contextRoot,
        indexDirectory,
        libraryPaths: args.libraryPaths
    });

    await catalog.verifyAll(Number.POSITIVE_INFINITY);

    const session = new ReferenceSession(
        catalog, args.libraryPaths, indexDirectory, true
    );
    const uris = [...catalog.allRecords()].map(item => item.record.uri);
    const graph = await session.openGraph();

    await session.referenceIndex.whenLoaded();
    graph.forgetUnnamed();

    const missing = graph.missing(uris);

    if (missing.length > 0) {
        const built: IRslGraphFile[] = [];

        for await (const { file, names } of lazy.graphBuilder()
            .buildRslReferenceGraph({
                contextRoot: args.contextRoot,
                indexDirectory,
                libraryPaths: args.libraryPaths,
                uris: missing,
                catalog
            })) {
            built.push(file);

            if (names) {
                session.referenceIndex.acceptScannedFacts(
                    file.uri, file.fingerprint,
                    names.hashes, names.importNames
                );
            }
        }

        await graph.accept(built);
    }

    /* Поставку могли обновить, не задев ни одного файла проекта. */
    await Promise.all([
        graph.flush(), session.referenceIndex.flush(), session.shards.flush()
    ]);

    return missing.length;
}

function directorySize(directory: string): number {
    let total = 0;

    try {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name);

            total += entry.isDirectory()
                ? directorySize(full)
                : fs.statSync(full).size;
        }
    } catch (_error) {
        /* Каталога нет: размер ноль. */
    }

    return total;
}
