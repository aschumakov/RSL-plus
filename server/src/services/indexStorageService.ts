import * as nodePath from "path";
import { fileURLToPath } from "url";

import type { InitializeParams } from "vscode-languageserver/node";

import { errorDetails } from "../core/errorText";
import {
    normalizeRslProjectRoot,
    readRslGitHead,
    readRslIndexManifest,
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable,
    writeRslIndexManifest
} from "../core/indexDirectory";
import { readPluginVersion } from "../paths";

export interface IRslIndexStorageOptions {
    referenceIndexCachePath?: string;
    referenceShardsPath?: string;
    catalogStorePath?: string;
    compactModuleCachePath?: string;
    /**
     * Каталог индекса: настройка rslPlus.index.directory. Пусто —
     * каталог по умолчанию, см. core/indexDirectory.
     */
    indexDirectory?: string;
}

export interface IRslIndexStoragePaths {
    referenceIndex?: string;
    referenceShards?: string;
    referenceGraph?: string;
    catalogStore?: string;
    compactModules?: string;
}

/** Как часто сервер без блокировки пробует её взять (переменная — для тестов). */
const INDEX_WRITER_RETRY_MS =
    Number(process.env.RSL_PLUS_INDEX_RETRY_MS) || 60_000;

/** Каталог индекса этого запуска и право писать в него. */
export class RslIndexStorageService {
    private storage: {
        directory: string;
        root: string;
        lock: RslIndexWriterLock;
        writable: boolean;
    } | undefined;

    constructor(private log: (message: string) => void) {}

    /** Чей это индекс и где он лежит; undefined — каталога нет. */
    get location(): {
        contextRoot: string;
        indexDirectory: string;
    } | undefined {
        return this.storage && {
            contextRoot: this.storage.root,
            indexDirectory: this.storage.directory
        };
    }

    /** Для команды «RSL: Очистить индекс». */
    describe(): { directory?: string; writable: boolean; owner?: number } {
        return {
            directory: this.storage?.directory,
            writable: this.storage?.writable === true,
            owner: this.storage && !this.storage.writable
                ? this.storage.lock.owner().pid
                : undefined
        };
    }

    /** Всё записано — каталог свободен для следующего процесса. */
    release(): void {
        this.storage?.lock.release();
    }

    /**
     * Где хранить индекс проекта и можно ли туда писать.
     *
     * Каталог вычисляет сервер, одинаково для любого клиента: см.
     * core/indexDirectory. Явные пути отдельных хранилищ из прежних версий
     * клиента ещё принимаются — если каталог не задан, а они заданы.
     *
     * Пишет один процесс: второй сервер над тем же проектом (VS Code и
     * Claude Code одновременно) читает сохранённое, но не пишет.
     */
    configure(
        params: InitializeParams,
        options: IRslIndexStorageOptions | undefined
    ): IRslIndexStoragePaths {
        const root = firstWorkspaceRoot(params);
        const legacy = !options?.indexDirectory && (
            options?.catalogStorePath || options?.compactModuleCachePath
        );

        if (legacy || !root) {
            return {
                referenceIndex: options?.referenceIndexCachePath,
                referenceShards: options?.referenceShardsPath,
                catalogStore: options?.catalogStorePath,
                compactModules: options?.compactModuleCachePath
            };
        }

        const directory = resolveRslIndexDirectory(root, options?.indexDirectory);
        const lock = new RslIndexWriterLock(directory);
        let writable = false;

        try {
            writable = lock.acquire();
        } catch (error) {
            this.log("Каталог индекса недоступен: " + directory + "; " +
                errorDetails(error));

            return {};
        }

        setRslIndexWritable(writable);
        this.storage = { directory, root, lock, writable };
        this.log(
            "Каталог индекса: " + directory +
            (writable
                ? ""
                : " (только чтение: пишет процесс " + lock.owner().pid + ")")
        );

        if (writable) {
            this.becameWriter();
        } else {
            this.retryLock();
        }

        return {
            referenceIndex: nodePath.join(directory, RSL_INDEX_FILES.referenceIndex),
            referenceShards: nodePath.join(directory, RSL_INDEX_FILES.referenceShards),
            referenceGraph: nodePath.join(directory, RSL_INDEX_FILES.referenceGraph),
            catalogStore: nodePath.join(directory, RSL_INDEX_FILES.catalogStore),
            compactModules: nodePath.join(directory, RSL_INDEX_FILES.compactModules)
        };
    }

    /** Блокировка наша: записать manifest и снять её при выходе. */
    private becameWriter(): void {
        this.updateManifest(false);
        process.once("exit", () => this.storage?.lock.release());
    }

    /**
     * Блокировку держит другой процесс. Это бывает не только второй редактор:
     * командная строка и сервер MCP берут её на время запроса, и сервер,
     * запущенный в эту секунду, иначе остался бы без записи на весь сеанс.
     * Поэтому он пробует снова, пока не получится: хранилища спрашивают
     * isRslIndexWritable перед каждой записью и несохранённое допишут сами.
     */
    private retryLock(): void {
        const timer = setInterval(() => {
            const storage = this.storage;

            if (!storage || storage.writable) {
                clearInterval(timer);

                return;
            }

            let acquired = false;

            try {
                acquired = storage.lock.acquire();
            } catch (_error) {
                /* Каталог недоступен сейчас — попробуем позже. */
            }

            if (acquired) {
                clearInterval(timer);
                storage.writable = true;
                setRslIndexWritable(true);
                this.becameWriter();
                this.log("Каталог индекса освободился: сервер снова его пишет");
            }
        }, INDEX_WRITER_RETRY_MS);

        timer.unref();
    }

    /** manifest.json: см. IRslIndexManifest. verified — состав сверен с диском. */
    updateManifest(verified: boolean): void {
        if (!this.storage?.writable) {
            return;
        }

        const previous = readRslIndexManifest(this.storage.directory);

        try {
            writeRslIndexManifest(this.storage.directory, {
                root: normalizeRslProjectRoot(this.storage.root),
                pluginVersion: readPluginVersion(),
                gitHead: readRslGitHead(this.storage.root),
                verifiedAt: verified
                    ? new Date().toISOString()
                    : previous?.verifiedAt
            });
        } catch (error) {
            this.log("manifest.json не записан: " + errorDetails(error));
        }
    }
}

/** Первый корень проекта как путь на диске. */
function firstWorkspaceRoot(params: InitializeParams): string | undefined {
    const uri = params.workspaceFolders?.[0]?.uri || params.rootUri;

    if (uri) {
        try {
            return fileURLToPath(uri);
        } catch (_error) {
            return undefined;
        }
    }

    return params.rootPath || undefined;
}
