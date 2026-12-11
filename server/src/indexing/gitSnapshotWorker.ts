import { parentPort, workerData } from "worker_threads";

import { readRslGitSnapshotData } from "./gitSnapshot";

/*
 * Снимок git в отдельном потоке: см. IRslGitSnapshotOptions.inWorker.
 *
 * Поток живёт ровно один снимок: отвечает и завершается.
 */
const options = workerData as { root: string; timeoutMs: number };

readRslGitSnapshotData(options.root, options.timeoutMs).then(
    data => parentPort?.postMessage({ data }),
    error => parentPort?.postMessage({
        error: error instanceof Error ? error.message : String(error)
    })
);
