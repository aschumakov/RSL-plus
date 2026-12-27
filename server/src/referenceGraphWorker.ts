import { parentPort, workerData } from "worker_threads";

import {
    buildRslReferenceGraph,
    type IRslBuiltGraphFile,
    type IRslGraphBuildOptions
} from "./application/referenceGraphBuilder";

/*
 * Подсчёт графа ссылок в отдельном потоке: см. referenceGraphService.
 *
 * Поток живёт один проход и уносит с собой свою копию состава проекта: в
 * памяти сервера остаются только сами ссылки. Лежит рядом с server.js, а не
 * в каталоге: от этого места отсчитываются каталоги платформы — см. paths.
 */
const BATCH = 32;

async function run(): Promise<void> {
    let batch: IRslBuiltGraphFile[] = [];

    for await (const item of buildRslReferenceGraph(
        workerData as IRslGraphBuildOptions,
        library => parentPort?.postMessage({ library })
    )) {
        batch.push(item);

        if (batch.length >= BATCH) {
            parentPort?.postMessage({ batch });
            batch = [];
        }
    }

    parentPort?.postMessage({ batch, done: true });
}

run().catch(error => parentPort?.postMessage({
    error: error instanceof Error ? error.stack || error.message : String(error)
}));
