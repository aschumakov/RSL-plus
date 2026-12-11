import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

/**
 * Что git знает о файлах проекта: хэш объекта у каждого неизменённого файла.
 *
 * Сохранённый состав проекта прежде считался несверенным и перечитывался
 * целиком в каждой сессии: дата и размер файла неизменности не доказывают
 * (см. catalogStore). На рабочем проекте это 6165 файлов и около 200 МБ
 * чтения при каждом открытии.
 *
 * Хэш объекта git доказывает. Если у файла сейчас тот же хэш, что был,
 * когда его прочитали и сохранили, и git не видит в нём незакоммиченных
 * правок, — содержимое то же, и читать его незачем. git это знает без
 * чтения файлов: хэши лежат в его индексе, а `git status` сверяет файлы по
 * дате и размеру со своим кэшем.
 *
 * Хэш берётся только у самого git. Свой отпечаток с ним не сравнить: при
 * core.autocrlf=true git хэширует текст с LF, а на диске CRLF.
 *
 * Без git, при ошибке или при ответе дольше отведённого — снимка нет, и
 * работает прежний путь: всё перечитывается.
 */
export interface IRslGitSnapshot {
    /** Корень репозитория: каталог, где лежит .git. */
    readonly topLevel: string;
    /** Хэш файла, если он отслеживается и не изменён; иначе undefined. */
    cleanBlob(uri: string): string | undefined;
    /** Сколько файлов .mac git считает неизменёнными. */
    readonly cleanCount: number;
    readonly elapsedMs: number;
}

export interface IRslGitSnapshotOptions {
    /** Больше этого git не ждут: см. заголовок. */
    timeoutMs?: number;
    log?(message: string): void;
    /** Какие файлы нужны: по умолчанию .mac. */
    accept?(relativePath: string): boolean;
}

const DEFAULT_TIMEOUT_MS = 5000;

export async function readRslGitSnapshot(
    root: string,
    options: IRslGitSnapshotOptions = {}
): Promise<IRslGitSnapshot | undefined> {
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const accept = options.accept ?? (file => /\.mac$/iu.test(file));

    try {
        /*
         * Корень репозитория — по .git на диске, без запуска git.
         *
         * Запуск процесса git на Windows с антивирусом стоит больше секунды.
         * Вне репозитория git не запускается вовсе, а оставшиеся два запуска
         * идут одновременно. `ls-files --full-name` и `status` дают пути от
         * корня репозитория, откуда бы ни спрашивали.
         */
        const topLevel = findRepositoryRoot(root);

        if (!topLevel) {
            return undefined;
        }

        const [listed, status] = await Promise.all([
            runGit(root, ["ls-files", "-s", "-z", "--full-name"], timeoutMs),
            runGit(
                root,
                ["status", "--porcelain=v2", "-z", "--untracked-files=no"],
                timeoutMs
            )
        ]);

        const changed = parseChangedPaths(status);
        const clean = new Map<string, string>();

        for (const entry of listed.split("\0")) {
            /* <режим> <хэш> <стадия>\t<путь> */
            const tab = entry.indexOf("\t");

            if (tab < 0) {
                continue;
            }

            const [, blob, stage] = entry.slice(0, tab).split(" ");
            const file = entry.slice(tab + 1);

            if (stage !== "0" || !accept(file) || changed.has(file)) {
                continue;
            }

            clean.set(pathKey(path.join(topLevel, file)), blob);
        }

        const elapsedMs = Date.now() - started;

        return {
            topLevel,
            cleanCount: clean.size,
            elapsedMs,
            cleanBlob(uri: string): string | undefined {
                let filePath: string;

                try {
                    filePath = fileURLToPath(uri);
                } catch (_error) {
                    return undefined;
                }

                return clean.get(pathKey(filePath));
            }
        };
    } catch (error) {
        options.log?.(
            "Сверка через git невозможна, состав проекта сверяется чтением: " +
            (error instanceof Error ? error.message : String(error))
        );

        return undefined;
    }
}

/** Ближайший каталог с .git (каталог или файл-ссылка worktree). */
function findRepositoryRoot(start: string): string | undefined {
    let current = path.resolve(start);

    for (;;) {
        if (fs.existsSync(path.join(current, ".git"))) {
            return current;
        }

        const parent = path.dirname(current);

        if (parent === current) {
            return undefined;
        }

        current = parent;
    }
}

/** Пути с незакоммиченными правками: обычные, переименованные, конфликты. */
function parseChangedPaths(status: string): Set<string> {
    const result = new Set<string>();
    const records = status.split("\0");

    for (let at = 0; at < records.length; at++) {
        const record = records[at];

        if (record.startsWith("1 ")) {
            /* 1 XY sub mH mI mW hH hI <путь> */
            result.add(fieldsAfter(record, 8));
        } else if (record.startsWith("2 ")) {
            /* 2 XY sub mH mI mW hH hI Xscore <путь>\0<прежний путь> */
            result.add(fieldsAfter(record, 9));
            result.add(records[++at] || "");
        } else if (record.startsWith("u ")) {
            /* u XY sub m1 m2 m3 mW h1 h2 h3 <путь> */
            result.add(fieldsAfter(record, 10));
        }
    }

    return result;
}

/** Остаток строки после n полей, разделённых пробелом: путь с пробелами цел. */
function fieldsAfter(record: string, count: number): string {
    let at = 0;

    for (let field = 0; field < count; field++) {
        at = record.indexOf(" ", at) + 1;

        if (at === 0) {
            return "";
        }
    }

    return record.slice(at);
}

/** Ключ пути: прямые косые, на Windows без учёта регистра. */
function pathKey(filePath: string): string {
    const slashed = path.resolve(filePath).split(path.sep).join("/");

    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
}

/** Запущенные процессы git: см. cancelRslGitSnapshots. */
const running = new Set<ChildProcess>();

/**
 * Остановить незаконченные запросы к git.
 *
 * Сервер, остановленный в первые секунды, иначе оставлял бы за собой git:
 * дочерний процесс на Windows родителя не переживает только по случайности,
 * а его рабочий каталог — каталог проекта — до конца остаётся занятым.
 */
export function cancelRslGitSnapshots(): void {
    for (const child of running) {
        child.kill();
    }

    running.clear();
}

function runGit(
    cwd: string,
    args: readonly string[],
    timeoutMs: number
): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn("git", ["-c", "core.quotepath=off", ...args], {
            cwd,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"]
        });
        const chunks: Buffer[] = [];
        let errorText = "";

        running.add(child);
        child.once("exit", () => running.delete(child));
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error("git " + args[0] + " дольше " + timeoutMs + " мс"));
        }, timeoutMs);

        child.stdout.on("data", chunk => chunks.push(chunk));
        child.stderr.on("data", chunk => {
            errorText += String(chunk);
        });
        child.on("error", error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", code => {
            clearTimeout(timer);

            if (code === 0) {
                resolve(Buffer.concat(chunks).toString("utf8"));
            } else {
                reject(new Error(
                    "git " + args[0] + ": код " + code + " " + errorText.trim()
                ));
            }
        });
    });
}
