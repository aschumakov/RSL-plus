/*
 * Чем файлы проекта отличаются от ревизии git: для команды changes.
 *
 * Отдельно от связей: без изменений ни граф ссылок, ни модель проекта не
 * нужны, а их загрузка — самая долгая часть ответа.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

import { isRslFileName } from "../language/moduleName";
import { decodeRslSourceText } from "../core/textDecoding";
import type { RslCliCatalog } from "../indexing/projectCatalog";

const READ_BATCH = 64;

export interface IChangedFile {
    file: string;
    /** Содержимое в ревизии; undefined — файла там не было. */
    before?: string;
}

/**
 * Чем файлы проекта отличаются от ревизии.
 *
 * Не `git diff`: он обходит весь рабочий каталог, и на рабочем проекте это
 * от 7 до 30 секунд. Хэши ревизии git отдаёт сразу, хэши неизменённых файлов
 * помнит индекс, а остальные сравниваются по тексту — концы строк не
 * считаются, как и у git с autocrlf.
 */
export async function changedFiles(
    catalog: RslCliCatalog,
    revision: string
): Promise<IChangedFile[]> {
    /* Ревизия приходит снаружи: параметром git она стать не должна. */
    if (!/^[\w./@{}~^-]+$/u.test(revision) || revision.startsWith("-")) {
        throw new Error("неверная ревизия git: " + revision);
    }

    const root = catalog.contextRoot;
    const git = new GitObjects(root);

    try {
        return await compareWith(catalog, await macFilesOf(git, root, revision), git);
    } finally {
        git.close();
    }
}

async function compareWith(
    catalog: RslCliCatalog,
    tree: Map<string, { name: string; blob: string }>,
    git: GitObjects
): Promise<IChangedFile[]> {
    const result: IChangedFile[] = [];
    const unknown: Array<{ file: string; blob: string }> = [];
    const doubtful: Array<{ file: string; blob: string }> = [];

    for (const { file, record } of catalog.allRecords()) {
        const name = catalog.relative(file).toLowerCase();
        const old = tree.get(name);

        tree.delete(name);

        if (!old) {
            result.push({ file });
        } else if (old.blob !== record.blob) {
            unknown.push({ file, blob: old.blob });
        }
    }

    /*
     * Хэша git в индексе нет, если git не успел ответить при его построении.
     * Посчитать его самим дешевле, чем просить у git прежнее содержимое.
     */
    for (let at = 0; at < unknown.length; at += READ_BATCH) {
        await Promise.all(unknown.slice(at, at + READ_BATCH).map(async item => {
            const bytes = await fs.promises.readFile(item.file)
                .catch(() => undefined);

            if (!bytes || !gitHashes(bytes).includes(item.blob)) {
                doubtful.push(item);
            }
        }));
    }

    for (const { name, blob } of tree.values()) {
        doubtful.push({ file: path.join(catalog.contextRoot, name), blob });
    }

    const before = (await git.read(doubtful.map(item => item.blob)))
        .map(item => item && decodeRslSourceText(item.content));
    const unified = (text: string): string => text.replace(/\r\n/gu, "\n");

    doubtful.forEach(({ file }, at) => {
        const old = before[at];
        const now = fs.existsSync(file)
            ? decodeRslSourceText(fs.readFileSync(file))
            : undefined;

        if (old !== undefined &&
            (now === undefined || unified(now) !== unified(old))) {
            result.push({ file, before: old });
        }
    });

    return result.sort((left, right) => left.file < right.file ? -1 : 1);
}

/** Хэш содержимого как его считает git: как есть и с LF (autocrlf). */
function gitHashes(bytes: Buffer): string[] {
    const hash = (content: Buffer): string => createHash("sha1")
        .update("blob " + content.length + "\0").update(content).digest("hex");
    const unified = bytes.includes("\r\n")
        ? Buffer.from(bytes.toString("latin1").replace(/\r\n/gu, "\n"), "latin1")
        : undefined;

    return unified ? [hash(bytes), hash(unified)] : [hash(bytes)];
}

/** Файлы .mac ревизии под корнем проекта: путь от него и хэш. */
async function macFilesOf(
    git: GitObjects,
    root: string,
    revision: string
): Promise<Map<string, { name: string; blob: string }>> {
    const result = new Map<string, { name: string; blob: string }>();
    let folders = [{
        name: "", hash: revision + "^{tree}:" + prefixInRepository(root)
    }];

    while (folders.length > 0) {
        const trees = await git.read(folders.map(item => item.hash));
        const inner: typeof folders = [];

        for (let at = 0; at < folders.length; at++) {
            const tree = trees[at];

            if (!tree || tree.type !== "tree") {
                throw new Error("git: нет ревизии " + revision);
            }

            for (const entry of treeEntries(tree.content)) {
                const name = folders[at].name + entry.name;

                if (entry.folder) {
                    inner.push({ name: name + "/", hash: entry.hash });
                } else if (isRslFileName(name)) {
                    result.set(name.toLowerCase(), { name, blob: entry.hash });
                }
            }
        }

        folders = inner;
    }

    return result;
}

/** Путь проекта внутри репозитория: он бывает и его подкаталогом. */
function prefixInRepository(root: string): string {
    for (let at = root; ; at = path.dirname(at)) {
        if (fs.existsSync(path.join(at, ".git"))) {
            return path.relative(at, root).replace(/\\/gu, "/");
        }

        if (path.dirname(at) === at) {
            throw new Error("проект не в репозитории git");
        }
    }
}

/** Записи дерева git: «режим имя», ноль, 20 байт хэша. */
function* treeEntries(
    content: Buffer
): Iterable<{ name: string; hash: string; folder: boolean }> {
    for (let at = 0; at < content.length;) {
        const end = content.indexOf(0, at);
        const [mode] = content.toString("latin1", at, end).split(" ", 1);

        yield {
            name: content.toString("utf8", at + mode.length + 1, end),
            hash: content.toString("hex", end + 1, end + 21),
            folder: mode === "40000"
        };
        at = end + 21;
    }
}

interface IGitObject {
    type: string;
    content: Buffer;
}

/**
 * Объекты git одним процессом на весь запрос.
 *
 * Запуск любой команды git под антивирусом занимает на рабочей машине от
 * полутора до восьми секунд, поэтому и дерево ревизии, и прежнее содержимое
 * файлов читает один `git cat-file --batch`.
 */
class GitObjects {
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly waiting: Array<{
        resolve(value: IGitObject | undefined): void;
        reject(error: Error): void;
    }> = [];
    private chunks: Buffer[] = [];
    private size = 0;
    private wanted = 0;
    private errors = "";

    constructor(root: string) {
        this.child = spawn("git", ["cat-file", "--batch"], {
            cwd: root, windowsHide: true
        });
        this.child.on("error", (error: NodeJS.ErrnoException) => this.fail(
            error.code === "ENOENT"
                ? "git не найден: что изменено, узнать не из чего — нужен git " +
                    "в PATH. Остальные запросы работают без него"
                : "git: " + error.message
        ));
        this.child.on("close", () => this.fail("git: " + (this.errors.trim() ||
            "ответ оборван")));
        this.child.stderr.on("data", (chunk: Buffer) => {
            this.errors += chunk.toString("utf8");
        });
        this.child.stdin.on("error", () => undefined);
        this.child.stdout.on("data", (chunk: Buffer) => {
            this.chunks.push(chunk);
            this.size += chunk.length;

            if (this.size >= this.wanted) {
                this.receive();
            }
        });
    }

    read(names: readonly string[]): Promise<Array<IGitObject | undefined>> {
        const answers = names.map(() =>
            new Promise<IGitObject | undefined>((resolve, reject) =>
                this.waiting.push({ resolve, reject })));

        if (names.length > 0) {
            this.child.stdin.write(names.join("\n") + "\n");
        }

        return Promise.all(answers);
    }

    close(): void {
        this.child.stdin.end();
    }

    private receive(): void {
        const data = this.chunks.length === 1
            ? this.chunks[0]
            : Buffer.concat(this.chunks);
        let at = 0;

        this.wanted = 0;

        while (this.waiting.length > 0) {
            const end = data.indexOf(10, at);

            if (end < 0) {
                break;
            }

            const found = /^[0-9a-f]+ (\w+) (\d+)$/u.exec(
                data.toString("utf8", at, end)
            );
            const last = end + 1 + Number(found?.[2] || 0);

            if (found && data.length <= last) {
                this.wanted = last - at + 1;
                break;
            }

            this.waiting.shift()!.resolve(found ? {
                type: found[1], content: data.subarray(end + 1, last)
            } : undefined);
            at = found ? last + 1 : end + 1;
        }

        this.chunks = [data.subarray(at)];
        this.size = data.length - at;
    }

    private fail(message: string): void {
        this.waiting.splice(0)
            .forEach(item => item.reject(new Error(message)));
    }
}
