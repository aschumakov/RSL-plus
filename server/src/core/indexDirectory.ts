import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Каталог индекса проекта: где сервер хранит состав проекта между запусками.
 *
 * Прежде путь давал клиент VS Code — каталог workspaceStorage расширения. У
 * такого хранения три беды:
 *
 * - другой клиент (Claude Code, командная строка) этот каталог не знает и
 *   строит всё заново;
 * - каталог лежит в Roaming и при перемещаемом профиле ездит по сети:
 *   на рабочем проекте это 63 МБ;
 * - один и тот же проект, открытый по двум путям (`h:\Mac` и
 *   `d:\...\Mac`), получал два каталога.
 *
 * Теперь путь вычисляет сам сервер, одинаково для всех клиентов:
 *
 *     %LOCALAPPDATA%\rsl-plus\index\<имя папки>-<8 знаков хэша корня>\
 *
 * Корень нормализуется: настоящий путь, прямые косые, нижний регистр на
 * Windows. Переопределяется переменной RSL_PLUS_INDEX_DIR или настройкой
 * rslPlus.index.directory; относительный путь считается от корня проекта.
 */

/** Версия раскладки каталога: меняется, когда меняется состав файлов. */
export const RSL_INDEX_LAYOUT_VERSION = 1;

/** Файлы хранилищ внутри каталога. Версия формата — в имени. */
export const RSL_INDEX_FILES = {
    referenceIndex: "reference-index-v2.json",
    referenceShards: "reference-shards-v1",
    referenceGraph: "reference-graph-v1",
    catalogStore: "catalog-store-v1",
    compactModules: "compact-modules-v1.json",
    libraryRecords: "library-records-v1.json",
    libraryNames: "library-names-v1.json",
    manifest: "manifest.json",
    writerLock: "writer.lock"
} as const;

/** Настоящий путь корня; корня нет на диске — путь как записан. */
function realRoot(root: string): string {
    const resolved = path.resolve(root);

    try {
        return fs.realpathSync.native(resolved);
    } catch (_error) {
        return resolved;
    }
}

/** Корень проекта в том виде, в каком от него считается хэш. */
export function normalizeRslProjectRoot(root: string): string {
    const slashed = realRoot(root).split(path.sep).join("/");

    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/** Общий каталог rsl-plus в кэше пользователя. */
export function rslUserCacheDirectory(): string {
    if (process.platform === "win32") {
        return path.join(
            process.env.LOCALAPPDATA ||
                path.join(os.homedir(), "AppData", "Local"),
            "rsl-plus"
        );
    }

    return path.join(
        process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"),
        "rsl-plus"
    );
}

/**
 * Каталог индекса проекта.
 *
 * @param override настройка или переменная окружения; пусто — по умолчанию.
 */
export function resolveRslIndexDirectory(
    root: string,
    override?: string
): string {
    const explicit = (override || process.env.RSL_PLUS_INDEX_DIR || "").trim();

    if (explicit) {
        return path.resolve(root, explicit);
    }

    const normalized = normalizeRslProjectRoot(root);
    const hash = crypto.createHash("sha1")
        .update(normalized)
        .digest("hex")
        .slice(0, 8);
    /* Имя — как у папки на диске: регистр влияет только на хэш, и то нет. */
    const name = (path.basename(realRoot(root)) || "root")
        .replace(/[^\p{L}\p{N}._-]+/gu, "_");

    return path.join(rslUserCacheDirectory(), "index", name + "-" + hash);
}

/* ─────────────────────────────── manifest ─────────────────────────────── */

/**
 * Чей это индекс и насколько он свежий.
 *
 * Читают командная строка и агент: по нему видно, к какому корню относится
 * каталог, какой версией записан и когда состав проекта последний раз
 * сверялся с диском.
 */
export interface IRslIndexManifest {
    layoutVersion: number;
    root: string;
    pluginVersion: string;
    /** Коммит HEAD на момент сверки; пусто — проект не в git. */
    gitHead?: string;
    /** Когда состав проекта последний раз сверен с диском, ISO 8601. */
    verifiedAt?: string;
    updatedAt: string;
}

export function readRslIndexManifest(
    directory: string
): IRslIndexManifest | undefined {
    try {
        const parsed = JSON.parse(fs.readFileSync(
            path.join(directory, RSL_INDEX_FILES.manifest),
            "utf8"
        )) as IRslIndexManifest;

        return parsed && typeof parsed === "object" ? parsed : undefined;
    } catch (_error) {
        return undefined;
    }
}

export function writeRslIndexManifest(
    directory: string,
    manifest: Omit<IRslIndexManifest, "layoutVersion" | "updatedAt">
): void {
    const target = path.join(directory, RSL_INDEX_FILES.manifest);
    const temporary = target + "." + process.pid + ".tmp";
    const value: IRslIndexManifest = {
        layoutVersion: RSL_INDEX_LAYOUT_VERSION,
        ...manifest,
        updatedAt: new Date().toISOString()
    };

    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
    fs.renameSync(temporary, target);
}

/**
 * Коммит HEAD без запуска git: чтение .git/HEAD и ссылки.
 *
 * Запускать git ради одной строки при каждом старте незачем, а файлы
 * читаются за доли миллисекунды. Рабочий каталог-worktree (`.git` —
 * файл со ссылкой gitdir) тоже понимается.
 */
export function readRslGitHead(root: string): string | undefined {
    try {
        let gitDirectory = path.join(root, ".git");

        if (fs.statSync(gitDirectory).isFile()) {
            const link = /^gitdir:\s*(.+)$/mu.exec(
                fs.readFileSync(gitDirectory, "utf8")
            );

            if (!link) {
                return undefined;
            }

            gitDirectory = path.resolve(root, link[1].trim());
        }

        const head = fs.readFileSync(path.join(gitDirectory, "HEAD"), "utf8")
            .trim();
        const reference = /^ref:\s*(.+)$/u.exec(head);

        if (!reference) {
            return /^[0-9a-f]{40,64}$/u.test(head) ? head : undefined;
        }

        const name = reference[1].trim();
        const loose = path.join(gitDirectory, ...name.split("/"));

        if (fs.existsSync(loose)) {
            return fs.readFileSync(loose, "utf8").trim() || undefined;
        }

        const packed = fs.readFileSync(
            path.join(gitDirectory, "packed-refs"),
            "utf8"
        );
        const line = packed.split(/\r?\n/u)
            .find(item => item.endsWith(" " + name));

        return line ? line.split(" ")[0] : undefined;
    } catch (_error) {
        return undefined;
    }
}

/* ───────────────────────────── блокировка ────────────────────────────── */

/**
 * Пишет в каталог один процесс.
 *
 * Проект бывает открыт одновременно в VS Code и в Claude Code — это два
 * сервера над одним каталогом. Каждая запись атомарна (временный файл и
 * переименование), так что испортить файл они не могут, но могут затирать
 * друг другу свежие записи. Поэтому пишет тот, кто пришёл первым, а
 * остальные только читают.
 *
 * Блокировка — файл writer.lock с pid. Блокировка процесса, которого уже
 * нет, считается устаревшей и снимается: сервер, убитый без shutdown,
 * иначе запер бы каталог навсегда.
 */
export class RslIndexWriterLock {
    private held = false;

    constructor(private readonly directory: string) {}

    get path(): string {
        return path.join(this.directory, RSL_INDEX_FILES.writerLock);
    }

    /** true — блокировка наша, писать можно. */
    acquire(): boolean {
        fs.mkdirSync(this.directory, { recursive: true });

        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                fs.writeFileSync(this.path, JSON.stringify({
                    pid: process.pid,
                    host: os.hostname(),
                    startedAt: new Date().toISOString()
                }), { encoding: "utf8", flag: "wx" });
                this.held = true;

                return true;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                    return false;
                }
            }

            if (!this.isStale()) {
                return false;
            }

            try {
                fs.rmSync(this.path, { force: true });
            } catch (_error) {
                return false;
            }
        }

        return false;
    }

    /** Кто держит блокировку: для журнала. */
    owner(): { pid?: number; host?: string } {
        try {
            return JSON.parse(fs.readFileSync(this.path, "utf8"));
        } catch (_error) {
            return {};
        }
    }

    release(): void {
        if (!this.held) {
            return;
        }

        this.held = false;

        try {
            if (this.owner().pid === process.pid) {
                fs.rmSync(this.path, { force: true });
            }
        } catch (_error) {
            /* Не снялась — следующий процесс снимет её как устаревшую. */
        }
    }

    private isStale(): boolean {
        const owner = this.owner();

        if (typeof owner.pid !== "number") {
            /* Пустой или порченый файл: владельца нет. */
            return true;
        }

        if (owner.host && owner.host !== os.hostname()) {
            /*
             * Каталог на общем диске, процесс на другой машине: проверить
             * его нечем, и снимать чужую блокировку нельзя.
             */
            return false;
        }

        if (owner.pid === process.pid) {
            return true;
        }

        try {
            process.kill(owner.pid, 0);

            return false;
        } catch (error) {
            /* EPERM — процесс есть, но чужой: он жив. */
            return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
    }
}

/* ─────────────────────────── разрешение записи ────────────────────────── */

let indexWritable = true;

/**
 * Можно ли этому процессу писать в каталог индекса.
 *
 * Хранилища спрашивают перед каждой записью на диск. Процесс без
 * блокировки читает сохранённое, но не пишет: см. RslIndexWriterLock.
 */
export function isRslIndexWritable(): boolean {
    return indexWritable;
}

export function setRslIndexWritable(value: boolean): void {
    indexWritable = value;
}
