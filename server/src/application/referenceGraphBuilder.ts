import * as fs from "fs";

import { pathToUri } from "../core/identity/filePath";
import { RslCliCatalog } from "../indexing/projectCatalog";
import { isSameFileStamp, readStampedFile } from "../core/fileStamp";
import { uriKey } from "../core/identity/uriKey";
import { readRslAhead } from "../core/readAhead";
import { decodeRslSourceText } from "../core/textDecoding";
import type { IRslCatalogRecord } from "../indexing/catalogStore";
import { contentFingerprint } from "../analysis/contentFingerprint";
import { RslProjectAnalysis } from "./projectAnalysis";
import {
    rslGraphModuleName,
    type IRslCurrentLibraryFile,
    type IRslGraphFile,
    type IRslGraphLibraryFile
} from "../analysis/referenceGraph";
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
    options: IRslGraphBuildOptions,
    /** Модули библиотек, по которым считается; не зовётся, если они недоступны. */
    onLibrary: (files: IRslGraphLibraryFile[]) => void = () => undefined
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

    const library = describeRslGraphLibraries(catalog);

    if (library) {
        onLibrary(library.map(({ uri, stamp, describe }) =>
            ({ uri, ...stamp, ...describe() })));
    }

    /* Спросили только о библиотеках. */
    if (queue.length === 0) {
        return;
    }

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

/**
 * Модули библиотек, до которых доходит проект: для useLibraryFiles.
 *
 * undefined — какой-то каталог недоступен. Это не значит, что он пуст:
 * сетевой диск отключили, а поставка прежняя, и пересчитывать из-за этого
 * весь проект нельзя.
 */
export function describeRslGraphLibraries(
    catalog: Pick<RslCliCatalog, "libraryRecords" | "libraryPaths">
): IRslCurrentLibraryFile[] | undefined {
    if (!catalog.libraryPaths.every(item => fs.existsSync(item))) {
        return undefined;
    }

    return catalog.libraryRecords().map(({ record }) => ({
        uri: record.uri,
        stamp: record.stamp,
        describe: () => describeRslGraphFile(record.uri, record)
    }));
}
