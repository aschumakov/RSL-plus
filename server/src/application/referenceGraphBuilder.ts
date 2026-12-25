import { pathToUri } from "../core/identity/filePath";
import { RslCliCatalog } from "../indexing/projectCatalog";
import { isSameFileStamp, readStampedFile } from "../core/fileStamp";
import { uriKey } from "../core/identity/uriKey";
import { readRslAhead } from "../core/readAhead";
import { decodeRslSourceText } from "../core/textDecoding";
import type { IRslCatalogRecord } from "../indexing/catalogStore";
import { contentFingerprint } from "../analysis/contentFingerprint";
import { RslProjectAnalysis } from "./projectAnalysis";
import { rslGraphModuleName, type IRslGraphFile } from "../analysis/referenceGraph";
import { collectIdentifierHashes } from "../analysis/referenceSourceFacts";
import { rslSurfaceOf } from "../analysis/referenceSurface";

/**
 * Подсчёт ссылок проекта для графа.
 *
 * Состав проекта берётся из сохранённого каталога и сверяется с диском, так
 * что все файлы одного прохода посчитаны по одному состоянию проекта. Идёт
 * в отдельном потоке (referenceGraphWorker) или в команде index build: на
 * 5800 файлах это около 35 с работы процессора.
 */
export interface IRslGraphBuildOptions {
    contextRoot: string;
    indexDirectory: string;
    libraryPaths?: readonly string[];
    /** Только эти файлы; без списка — весь проект. */
    uris?: readonly string[];
    /**
     * Файлы проекта, если их состав решает не один обход каталога: у сервера
     * бывает несколько корней и исключения из .rslplus.json.
     */
    files?: readonly string[];
    /** Уже прочитанный каталог: у командной строки он есть. */
    catalog?: RslCliCatalog;
}

/** Файл графа и набор его имён: второй нужен индексу идентификаторов. */
export interface IRslBuiltGraphFile {
    file: IRslGraphFile;
    /** Нет — файл изменили во время подсчёта. */
    names?: {
        hashes: Uint32Array;
        /** Import как написаны: по ним сужаются кандидаты поиска. */
        importNames: string[];
    };
}

export async function* buildRslReferenceGraph(
    options: IRslGraphBuildOptions
): AsyncGenerator<IRslBuiltGraphFile> {
    const catalog = options.catalog || new RslCliCatalog({
        contextRoot: options.contextRoot,
        indexDirectory: options.indexDirectory,
        libraryPaths: options.libraryPaths,
        files: options.files
    });

    await catalog.verifyAll(Number.POSITIVE_INFINITY);

    const analysis = new RslProjectAnalysis({
        contextRoot: options.contextRoot,
        libraryPaths: options.libraryPaths,
        files: options.files
    });
    const wanted = options.uris && new Set(options.uris.map(uriKey));
    const queue: Array<{ file: string; record: IRslCatalogRecord }> = [];
    const records: IRslCatalogRecord[] = [];

    for (const item of catalog.allRecords()) {
        records.push(item.record);

        if (!wanted || wanted.has(uriKey(item.record.uri))) {
            queue.push(item);
        }
    }

    records.push(...catalog.libraryRecords().map(item => item.record));
    analysis.prepare();
    analysis.loadCatalog(records);

    for await (const { item: { file, record }, value } of readRslAhead(
        queue, item => readStampedFile(item.file).catch(() => undefined)
    )) {
        if (!value) {
            continue;
        }

        const uri = pathToUri(file);

        /*
         * Файл изменили после того, как прочитали его состав. Ссылки соседей
         * посчитаны по прежнему составу, поэтому в граф ложится он же — без
         * ссылок и без отпечатка: следующая сверка увидит правку и заодно
         * пересчитает всех, кого она задела.
         */
        if (!value.stamp || !isSameFileStamp(value.stamp, record.stamp)) {
            yield {
                file: {
                    ...describeRslGraphFile(uri, record),
                    ...record.stamp,
                    blob: record.blob,
                    fingerprint: ""
                }
            };

            continue;
        }

        const source = decodeRslSourceText(value.content);

        yield {
            file: {
                ...describeRslGraphFile(uri, record),
                mtimeMs: record.stamp.mtimeMs,
                size: record.stamp.size,
                blob: record.blob,
                fingerprint: contentFingerprint(source),
                links: analysis.collectOutgoingLinks(uri, source)
            },
            names: {
                hashes: collectIdentifierHashes(source),
                importNames: record.imports
            }
        };
    }
}

/** Часть записи графа, которую даёт состав файла. */
export function describeRslGraphFile(
    uri: string,
    record: Pick<IRslCatalogRecord, "declarations" | "imports"> & {
        fileReferences: readonly string[];
    }
): Pick<IRslGraphFile, "uri" | "imports" | "mentions" | "surface"> {
    return {
        uri,
        imports: [...new Set(record.imports.map(rslGraphModuleName))],
        mentions: [...new Set(record.fileReferences.map(rslGraphModuleName))],
        surface: rslSurfaceOf(record.declarations, record.imports)
    };
}
