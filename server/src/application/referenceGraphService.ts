import * as fs from "fs";
import { Worker } from "worker_threads";

import { uriToPath } from "../core/identity/filePath";
import { uriKey, type UriKey } from "../core/identity/uriKey";
import type { RslCatalogStore } from "../indexing/catalogStore";
import type { ICompactModuleResponse } from "../indexing/compactModuleProtocol";
import { resolveServerOutFile } from "../paths";
import {
    RslReferenceGraph,
    type IRslGraphLibraryFile
} from "../analysis/referenceGraph";
import {
    describeRslGraphFile,
    type IRslBuiltGraphFile,
    type IRslGraphBuildOptions
} from "./referenceGraphBuilder";
import type { ReferenceIndex } from "../analysis/referenceIndex";

/**
 * Граф ссылок в работающем сервере: когда сверять и когда считать.
 *
 * Считает всегда отдельный поток и только после того, как фоновый обход
 * проекта закончен: до этого ему и обходу пришлось бы делить процессор, а
 * состав модулей ещё менялся бы под ногами. Пока граф не готов, поиск идёт
 * прежним путём.
 */
export interface IRslReferenceGraphServiceOptions {
    referenceIndex: ReferenceIndex;
    catalogStore: RslCatalogStore;
    /** Открыт ли файл: за открытые отвечают их модели. */
    isOpen(uri: string): boolean;
    log(message: string): void;
    /** См. IRslReferenceGraphOptions.onAffected. */
    onAffected?(uri: string): void;
    /** Ссылки проекта посчитаны или изменились: обновить показанное. */
    onChanged?(): void;
    /** Подменяется в тестах. */
    build?(
        options: IRslGraphBuildOptions,
        onLibrary: (files: IRslGraphLibraryFile[]) => void
    ): Promise<IRslBuiltGraphFile[]>;
    /** С какого числа непосчитанных файлов считать сразу. */
    batch?: number;
    /** Меньшую пачку — после стольких мс тишины: правки идут подряд. */
    smallBatchDelayMs?: number;
    saveDelayMs?: number;
}

/*
 * Несколько файлов без ссылок поиск разбирает сам за миллисекунды, а поток
 * ради них читает весь состав проекта. Правка одного файла его не стоит.
 */
const DEFAULT_BATCH = 20;
const DEFAULT_SMALL_BATCH_DELAY_MS = 10_000;
const DEFAULT_SAVE_DELAY_MS = 5000;
const STAT_BATCH = 256;

export class RslReferenceGraphService {
    readonly graph: RslReferenceGraph;
    private project: Omit<IRslGraphBuildOptions, "uris"> | undefined;
    private uris: string[] = [];
    private loaded = false;
    private disposed = false;
    /** Обход закончен, а считать пока нельзя: см. held. */
    private buildWanted = false;
    /**
     * Изменения, пришедшие во время загрузки или подсчёта.
     *
     * Подсчёт видел проект таким, каким тот был в начале. Изменения
     * применяются после него, и устаревшее из посчитанного забывается.
     */
    private held: Array<() => void> | undefined = [];
    private touched = new Set<UriKey>();
    /**
     * Прочитанный граф не сверен с библиотеками: поставку могли обновить
     * между запусками. Сверяет их поток, один раз за сеанс.
     */
    private libraryUnchecked = false;
    /** Прочитанные обходом: их дату и хэш git спрашивают при записи. */
    private readonly unidentified = new Set<string>();
    private worker: Worker | undefined;
    private saveTimer: NodeJS.Timeout | undefined;
    private smallBatchTimer: NodeJS.Timeout | undefined;

    constructor(private readonly options: IRslReferenceGraphServiceOptions) {
        this.graph = new RslReferenceGraph({
            log: options.log,
            onAffected: options.onAffected,
            mayContain: (uri, fingerprint, names) =>
                options.referenceIndex.mayContain(uri, fingerprint, names)
        });
    }

    configure(
        graphDirectory: string | undefined,
        project: Omit<IRslGraphBuildOptions, "uris"> | undefined
    ): void {
        this.graph.configurePersistence(graphDirectory);
        this.graph.libraries = project?.libraryPaths || [];
        this.project = project;
    }

    /** Библиотеки поменялись: имена могут вести в другие файлы. */
    setLibraryPaths(libraryPaths: readonly string[]): void {
        if (
            !this.project ||
            JSON.stringify(libraryPaths) === JSON.stringify(this.graph.libraries)
        ) {
            return;
        }

        this.graph.libraries = [...libraryPaths];
        this.project = { ...this.project, libraryPaths };

        if (this.loaded) {
            this.apply(undefined, () => this.graph.clear());
            this.settle();
        }
    }

    /** Состав проекта известен; повторный вызов — состав поменялся. */
    async start(uris: readonly string[]): Promise<void> {
        const known = new Set(uris.map(uriKey));

        this.uris = [...uris];

        if (this.loaded) {
            const gone = this.graph.knownUris()
                .filter(uri => !known.has(uriKey(uri)));

            gone.forEach(uri => this.removed(uri));
            this.announceNew();

            return;
        }

        this.loaded = true;

        try {
            await this.options.referenceIndex.whenLoaded();

            if (await this.graph.load(known, true)) {
                const { files, links } = this.graph.stats;

                this.options.log(
                    "Граф ссылок прочитан: файлов " + files +
                    ", ссылок " + links
                );
                this.libraryUnchecked = this.graph.libraries.length > 0;
                this.graph.forgetUnnamed();
                await this.confirmByStamp();
            }
        } finally {
            this.release();
        }

        this.announceNew();
    }

    /**
     * Сверить с диском по дате и размеру, не дожидаясь git.
     *
     * Ответ git о 5800 файлах на рабочем проекте приходит через полминуты, а
     * первый поиск в сессии нужен сразу. Изменённые файлы остаются
     * несверенными, пока их не прочитает обход.
     */
    private async confirmByStamp(): Promise<void> {
        const pending = this.graph.pendingUris();

        for (let at = 0; at < pending.length; at += STAT_BATCH) {
            await Promise.all(pending.slice(at, at + STAT_BATCH)
                .map(async uri => {
                    const stat = await fs.promises.stat(uriToPath(uri))
                        .catch(() => undefined);

                    if (stat) {
                        this.graph.confirm(uri, {
                            mtimeMs: stat.mtimeMs, size: stat.size
                        });
                    }
                }));
        }
    }

    /** Сверить с тем, что git или чтение уже подтвердили. */
    confirm(): void {
        this.apply(undefined, () => {
            for (const uri of this.graph.pendingUris()) {
                const identity = this.options.catalogStore
                    .confirmedIdentity(uri);

                if (identity) {
                    this.graph.confirm(uri, identity);
                }
            }
        });
    }

    /** Файл прочитан фоновым обходом. */
    facts(response: ICompactModuleResponse): void {
        if (response.status !== "indexed") {
            return;
        }

        this.apply(response.uri, () => {
            if (!this.graph.size) {
                return;
            }

            const forgotten = this.graph.read({
                ...describeRslGraphFile(response.uri, response),
                mtimeMs: response.mtimeMs,
                size: -1,
                fingerprint: response.fingerprint
            });

            this.unidentified.add(response.uri);

            if (forgotten > 0) {
                this.options.onChanged?.();
            }

            this.scheduleSave();
        });
    }

    changed(uri: string): void {
        this.apply(uri, () => {
            if (this.graph.size) {
                this.graph.changed(uri);
            }
        });
    }

    removed(uri: string): void {
        this.uris = this.uris.filter(item => uriKey(item) !== uriKey(uri));
        this.apply(uri, () => {
            this.graph.remove(uri);
            this.scheduleSave();
        });
    }

    /**
     * Обход закончен: досчитать то, чего в графе нет.
     *
     * Немного изменённых файлов (git pull, правка вне редактора) считается
     * не сразу, а после паузы: иначе каждый следующий файл запускал бы поток
     * заново. Но считается обязательно — пока у файла нет ссылок, граф не
     * отвечает за проект, и счёт над процедурами показывает один файл.
     */
    settle(paused = false): void {
        if (this.held) {
            this.buildWanted = true;

            return;
        }

        this.confirm();

        const closed = (uri: string): boolean => !this.options.isOpen(uri);
        const unsettled = this.graph.pendingUris();
        const missing = this.graph.missing(this.uris);

        const waiting = missing.filter(closed).length;

        if (
            this.disposed || !this.project || this.uris.length === 0 ||
            !unsettled.some(closed) && waiting === 0 && !this.libraryUnchecked
        ) {
            return;
        }

        if (
            !paused && !this.libraryUnchecked &&
            !unsettled.some(closed) && waiting < Math.min(
                this.options.batch ?? DEFAULT_BATCH, this.uris.length
            )
        ) {
            this.settleLater();

            return;
        }

        this.cancelSettleLater();

        /*
         * Открытые файлы считаются заодно: по сохранённому составу их имён
         * видно, что в редакторе изменили.
         */
        void this.build([...new Set([...unsettled, ...missing])]);
    }

    private settleLater(): void {
        if (this.smallBatchTimer) {
            return;
        }

        this.smallBatchTimer = setTimeout(() => {
            this.smallBatchTimer = undefined;
            this.settle(true);
        }, this.options.smallBatchDelayMs ?? DEFAULT_SMALL_BATCH_DELAY_MS);
        this.smallBatchTimer.unref?.();
    }

    private cancelSettleLater(): void {
        if (this.smallBatchTimer) {
            clearTimeout(this.smallBatchTimer);
            this.smallBatchTimer = undefined;
        }
    }

    async dispose(): Promise<void> {
        this.disposed = true;
        this.cancelSettleLater();
        await this.worker?.terminate();
        await this.flush();
    }

    flush(): Promise<void> {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }

        if (this.graph.busy) {
            return Promise.resolve();
        }

        for (const uri of this.unidentified) {
            const identity = this.options.catalogStore.confirmedIdentity(uri);

            if (identity) {
                this.graph.identify(uri, identity);
            }
        }

        this.unidentified.clear();

        return this.graph.flush();
    }

    private async build(uris: string[]): Promise<void> {
        const started = Date.now();
        let library: IRslGraphLibraryFile[] | undefined;
        let forgotten = 0;
        const onLibrary = (files: IRslGraphLibraryFile[]): void => {
            library = files;
        };

        this.libraryUnchecked = false;
        this.held = [];
        this.touched.clear();

        try {
            /* Поток читает каталог с диска: там должно быть последнее. */
            await this.options.catalogStore.flush();

            const request = {
                ...this.project!,
                uris,
                files: this.uris.map(uri => uriToPath(uri))
            };
            const built = await (this.options.build
                ? this.options.build(request, onLibrary)
                : this.runWorker(request, onLibrary));

            if (this.disposed) {
                return;
            }

            if (library) {
                /* До новых ссылок: они уже посчитаны по этим модулям. */
                forgotten = this.graph.useLibraryFiles(library.map(file => ({
                    uri: file.uri,
                    stamp: { mtimeMs: file.mtimeMs, size: file.size },
                    describe: () => file
                })));
            }

            await this.graph.accept(
                built.map(item => item.file),
                () => new Promise(resolve => setImmediate(resolve))
            );

            const answered = new Set<UriKey>();

            for (const { file, names } of built) {
                const key = uriKey(file.uri);

                answered.add(key);

                if (names && !this.touched.has(key)) {
                    this.options.referenceIndex.acceptScannedFacts(
                        file.uri, file.fingerprint,
                        names.hashes, names.importNames
                    );
                }
            }

            /* Файл не прочитался: исчез или закрыт для чтения. */
            uris.filter(uri => !answered.has(uriKey(uri)))
                .forEach(uri => this.graph.unreadableFile(uri));

            this.options.log(
                (forgotten > 0
                    ? "Библиотеки изменились, задето файлов: " + forgotten + ". "
                    : "") +
                (uris.length > 0
                    ? "Граф ссылок посчитан: файлов " + built.length
                    : "Граф ссылок сверен с библиотеками") +
                " за " + ((Date.now() - started) / 1000).toFixed(1) + " с"
            );
            /* Изменённое за время подсчёта досчитывается следом. */
            this.buildWanted = true;
        } catch (error) {
            this.options.log("Граф ссылок не посчитан: " + String(error));
        } finally {
            this.release();
        }

        if (uris.length > 0 || forgotten > 0) {
            this.options.onChanged?.();
        }

        this.scheduleSave();
    }

    private runWorker(
        options: IRslGraphBuildOptions,
        onLibrary: (files: IRslGraphLibraryFile[]) => void
    ): Promise<IRslBuiltGraphFile[]> {
        return new Promise((resolve, reject) => {
            const worker = new Worker(
                resolveServerOutFile("referenceGraphWorker.js"),
                { workerData: options }
            );
            const built: IRslBuiltGraphFile[] = [];
            const finish = (action: () => void): void => {
                if (this.worker === worker) {
                    this.worker = undefined;
                    void worker.terminate();
                    action();
                }
            };

            this.worker = worker;
            worker.on("message", (message: {
                batch?: IRslBuiltGraphFile[];
                library?: IRslGraphLibraryFile[];
                done?: boolean;
                error?: string;
            }) => {
                built.push(...message.batch || []);

                if (message.library) {
                    onLibrary(message.library);
                }

                if (message.error) {
                    finish(() => reject(new Error(message.error)));
                } else if (message.done) {
                    finish(() => resolve(built));
                }
            });
            worker.on("error", error => finish(() => reject(error)));
            worker.on("exit", code => finish(() =>
                reject(new Error("поток завершился: " + code))));
        });
    }

    /** Файлы, которых граф не знал, могли заслонить чужие имена. */
    private announceNew(): void {
        this.apply(undefined, () => {
            if (this.graph.size) {
                this.uris.filter(uri => !this.graph.knows(uri))
                    .forEach(uri => this.graph.shown(uri));
            }
        });
    }

    private apply(uri: string | undefined, action: () => void): void {
        if (uri) {
            this.touched.add(uriKey(uri));
        }

        if (this.held) {
            this.held.push(action);
        } else {
            action();
        }
    }

    private release(): void {
        const held = this.held || [];

        this.held = undefined;
        held.forEach(action => action());

        if (this.buildWanted) {
            this.buildWanted = false;
            this.settle();
        }
    }

    private scheduleSave(): void {
        if (this.saveTimer || this.disposed) {
            return;
        }

        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush();
        }, this.options.saveDelayMs ?? DEFAULT_SAVE_DELAY_MS);
        this.saveTimer.unref?.();
    }
}
