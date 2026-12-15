"use strict";

/**
 * Каталог индекса проекта вне VS Code.
 *
 * Путь вычисляет сервер, одинаково для любого клиента:
 * %LOCALAPPDATA%\rsl-plus\index\<папка>-<хэш>. Пишет один процесс, второй
 * сервер над тем же проектом только читает. manifest.json говорит, чей это
 * индекс и когда он сверен.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");

const {
    normalizeRslProjectRoot,
    readRslGitHead,
    readRslIndexManifest,
    resolveRslIndexDirectory,
    RslIndexWriterLock,
    rslUserCacheDirectory
} = require("../server/out/core/indexDirectory");

const SERVER = path.join(__dirname, "..", "server", "out", "server.js");

let passed = 0;
let failed = 0;
const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

function temporary(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("каталог по умолчанию — в кэше пользователя, по имени и хэшу корня", () => {
    const saved = process.env.RSL_PLUS_INDEX_DIR;
    delete process.env.RSL_PLUS_INDEX_DIR;

    try {
        const root = temporary("rsl-index-root-");
        const directory = resolveRslIndexDirectory(root);

        assert.strictEqual(
            path.dirname(directory),
            path.join(rslUserCacheDirectory(), "index")
        );
        assert.ok(
            new RegExp("^" + path.basename(root) + "-[0-9a-f]{8}$", "u")
                .test(path.basename(directory)),
            directory
        );
        /* Тот же корень по другому пути — тот же каталог. */
        assert.strictEqual(
            resolveRslIndexDirectory(root + path.sep + "." + path.sep),
            directory
        );

        if (process.platform === "win32") {
            assert.strictEqual(
                resolveRslIndexDirectory(root.toUpperCase()),
                directory,
                "регистр пути на Windows не важен"
            );
        }

        assert.ok(!normalizeRslProjectRoot(root).includes("\\"));
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } finally {
        if (saved !== undefined) {
            process.env.RSL_PLUS_INDEX_DIR = saved;
        }
    }
});

test("настройка и переменная окружения переопределяют каталог", () => {
    const saved = process.env.RSL_PLUS_INDEX_DIR;
    const root = temporary("rsl-index-root-");

    try {
        delete process.env.RSL_PLUS_INDEX_DIR;
        assert.strictEqual(
            resolveRslIndexDirectory(root, ".rsl-plus"),
            path.join(root, ".rsl-plus")
        );

        process.env.RSL_PLUS_INDEX_DIR = path.join(os.tmpdir(), "из-окружения");
        assert.strictEqual(
            resolveRslIndexDirectory(root),
            path.join(os.tmpdir(), "из-окружения")
        );
        assert.strictEqual(
            resolveRslIndexDirectory(root, ".rsl-plus"),
            path.join(root, ".rsl-plus"),
            "настройка важнее переменной"
        );
    } finally {
        if (saved === undefined) {
            delete process.env.RSL_PLUS_INDEX_DIR;
        } else {
            process.env.RSL_PLUS_INDEX_DIR = saved;
        }
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
});

test("блокировка: второй не пишет, устаревшая снимается", () => {
    const directory = temporary("rsl-index-lock-");
    const first = new RslIndexWriterLock(directory);
    const second = new RslIndexWriterLock(directory);

    /*
     * Владелец — живой процесс, но не этот: свою блокировку процесс
     * считает устаревшей (перезапуск после падения), поэтому для проверки
     * второго писателя pid подменяется на pid родителя.
     */
    assert.strictEqual(first.acquire(), true);
    const owner = JSON.parse(fs.readFileSync(first.path, "utf8"));
    fs.writeFileSync(first.path, JSON.stringify({ ...owner, pid: process.ppid }));
    assert.strictEqual(second.acquire(), false, "живой владелец держит каталог");

    /* Владельца нет в живых — блокировка устарела. */
    fs.writeFileSync(first.path, JSON.stringify({ ...owner, pid: 2147483000 }));
    assert.strictEqual(second.acquire(), true, "устаревшая блокировка снимается");
    second.release();
    assert.ok(!fs.existsSync(second.path), "освобождённая блокировка удалена");
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("HEAD из .git без запуска git", () => {
    const root = temporary("rsl-index-git-");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    fs.mkdirSync(path.join(root, ".git", "refs", "heads"), { recursive: true });
    fs.writeFileSync(path.join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(root, ".git", "refs", "heads", "main"), sha + "\n");
    assert.strictEqual(readRslGitHead(root), sha);

    fs.rmSync(path.join(root, ".git", "refs", "heads", "main"));
    fs.writeFileSync(
        path.join(root, ".git", "packed-refs"),
        "# pack-refs with: peeled\n" + sha + " refs/heads/main\n"
    );
    assert.strictEqual(readRslGitHead(root), sha, "из packed-refs");
    assert.strictEqual(readRslGitHead(temporary("rsl-no-git-")), undefined);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** Сервер по stdio; возвращает журнал и функцию остановки. */
function startServer(root, indexDirectory, env = {}) {
    const proc = spawn(process.execPath, [SERVER, "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, RSL_PLUS_INDEX_DIR: indexDirectory, ...env }
    });
    const log = [];
    let buffer = Buffer.alloc(0);
    const pending = new Map();
    let nextId = 1;
    const send = message => {
        const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }));
        proc.stdin.write("Content-Length: " + body.length + "\r\n\r\n");
        proc.stdin.write(body);
    };

    proc.stdout.on("data", chunk => {
        buffer = Buffer.concat([buffer, chunk]);

        for (;;) {
            const separator = buffer.indexOf("\r\n\r\n");

            if (separator < 0) {
                return;
            }

            const length = Number(/Content-Length: (\d+)/i.exec(
                buffer.subarray(0, separator).toString()
            )[1]);

            if (buffer.length < separator + 4 + length) {
                return;
            }

            const message = JSON.parse(
                buffer.subarray(separator + 4, separator + 4 + length).toString()
            );
            buffer = buffer.subarray(separator + 4 + length);

            if (message.id !== undefined && message.method) {
                send({ id: message.id, result: null });
            } else if (message.id !== undefined) {
                pending.get(message.id)?.(message);
            } else if (message.method === "window/logMessage") {
                log.push(String(message.params.message));
            }
        }
    });

    const request = (method, params) => {
        const id = nextId++;
        send({ id, method, params });

        return new Promise(resolve => pending.set(id, resolve));
    };

    return {
        log,
        async initialize() {
            const rootUri = pathToFileURL(root).href;

            await request("initialize", {
                processId: process.pid,
                rootUri,
                workspaceFolders: [{ uri: rootUri, name: "project" }],
                capabilities: {}
            });
            send({ method: "initialized", params: {} });
        },
        async stop() {
            await request("shutdown", null);
            send({ method: "exit", params: null });
            await new Promise(resolve => proc.once("exit", resolve));
        }
    };
}

async function waitFor(condition, timeoutMs = 20000) {
    const started = Date.now();

    while (!condition() && Date.now() - started < timeoutMs) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }

    return condition();
}

test("два сервера на одном проекте: пишет первый, второй читает", async () => {
    const root = temporary("rsl-index-project-");
    const indexDirectory = temporary("rsl-index-dir-");
    fs.writeFileSync(path.join(root, "main.mac"), "Macro Run()\n  return 1;\nEnd;\n");

    const first = startServer(root, indexDirectory);
    await first.initialize();
    const second = startServer(root, indexDirectory);
    await second.initialize();

    try {
        assert.ok(
            await waitFor(() => first.log.some(line =>
                line.includes("Каталог проекта достроен"))),
            "первый сервер достраивает каталог"
        );
        assert.ok(
            first.log.some(line =>
                line.includes("Каталог индекса: " + indexDirectory) &&
                !line.includes("только чтение")),
            first.log.join("\n")
        );
        assert.ok(
            second.log.some(line => line.includes("только чтение")),
            second.log.join("\n")
        );

        const manifest = readRslIndexManifest(indexDirectory);
        assert.ok(manifest, "manifest.json записан");
        assert.strictEqual(manifest.root, normalizeRslProjectRoot(root));
        assert.ok(manifest.verifiedAt, "время сверки после обхода");
        assert.ok(manifest.pluginVersion, "версия расширения");
    } finally {
        await second.stop();
        await first.stop();
    }

    assert.ok(
        !fs.existsSync(path.join(indexDirectory, "writer.lock")),
        "после остановки каталог свободен"
    );
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    fs.rmSync(indexDirectory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("сервер без блокировки берёт её, когда каталог освободился", async () => {
    const root = temporary("rsl-index-project-");
    const indexDirectory = temporary("rsl-index-dir-");
    fs.writeFileSync(path.join(root, "main.mac"), "Macro Run()\n  return 1;\nEnd;\n");

    /* Блокировку держит «запрос командной строки» — этот процесс теста. */
    const { RslIndexWriterLock } = require("../server/out/core/indexDirectory");
    const query = new RslIndexWriterLock(indexDirectory);
    assert.ok(query.acquire());

    const server = startServer(root, indexDirectory, { RSL_PLUS_INDEX_RETRY_MS: "200" });
    await server.initialize();

    try {
        assert.ok(
            await waitFor(() => server.log.some(line => line.includes("только чтение"))),
            server.log.join("\n")
        );
        query.release();
        assert.ok(
            await waitFor(() => server.log.some(line =>
                line.includes("Каталог индекса освободился"))),
            server.log.join("\n")
        );
        assert.ok(
            await waitFor(() => readRslIndexManifest(indexDirectory) !== undefined),
            "manifest.json записан после освобождения"
        );
    } finally {
        await server.stop();
    }

    assert.ok(
        !fs.existsSync(path.join(indexDirectory, "writer.lock")),
        "после остановки каталог свободен"
    );
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    fs.rmSync(indexDirectory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

(async () => {
    for (const item of tests) {
        try {
            await item.action();
            passed++;
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    console.log(
        failed === 0
            ? "\nПройдено: " + passed
            : "\nПройдено: " + passed + ", провалено: " + failed
    );

    if (failed > 0) {
        process.exitCode = 1;
    }
})();
