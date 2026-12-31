"use strict";

/**
 * Сервер со сторонним клиентом LSP: без уведомлений расширения VS Code.
 *
 * Claude Code и другие редакторы не шлют clientReady и
 * activeDocumentChanged и не передают настроек. Прежде сервер с таким
 * клиентом не начинал обход проекта и не грузил Import открытого файла:
 * переход в импортированный модуль и поиск символов отвечали пусто.
 *
 * Тест запускает настоящий процесс сервера по stdio — так, как его запускает
 * сторонний клиент, — и проверяет переход, поиск символов и чтение
 * rsl-plus.json (библиотека вне проекта).
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { pathToFileURL } = require("url");
const { removeTree } = require("./helpers/temp");

const SERVER = path.join(__dirname, "..", "server", "out", "server.js");
const TIMEOUT_MS = 30000;

function createProject() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-generic-"));
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-generic-lib-"));
    const write = (directory, name, text) => {
        fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
        fs.writeFileSync(path.join(directory, name), text, "utf8");
    };

    write(root, "lib/helpers.mac", "Macro SharedHelper(value)\n  return value;\nEnd;\n");
    write(library, "delivery.mac", "Macro FromDelivery()\n  return 1;\nEnd;\n");
    write(root, "main.mac", [
        "Import helpers, delivery;",
        "",
        "Macro Run()",
        "  return SharedHelper(FromDelivery());",
        "End;",
        ""
    ].join("\n"));
    /*
     * Файл в CP866, как большинство файлов рабочего проекта: «Macro
     * ПроверкаСчета()» байтами 866-й кодовой страницы.
     */
    const name = "ПроверкаСчета";
    const nameBytes = Buffer.from([...name].map(char => {
        const code = char.charCodeAt(0);

        /* А–п: 0x80–0xAF, р–я: 0xE0–0xEF. */
        return code >= 0x0440 ? code - 0x0440 + 0xE0 : code - 0x0410 + 0x80;
    }));
    fs.writeFileSync(path.join(root, "cp866.mac"), Buffer.concat([
        Buffer.from("Macro "),
        nameBytes,
        Buffer.from("(value)\r\n  return value;\r\nEnd;\r\n")
    ]));
    write(root, "rsl-plus.json", JSON.stringify({
        imports: { libraryPaths: [path.relative(root, library)] }
    }));

    return { root, library };
}

function startServer(indexDirectory) {
    /* Индекс — во временном каталоге, а не в кэше пользователя. */
    const proc = spawn(process.execPath, [SERVER, "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, RSL_PLUS_INDEX_DIR: indexDirectory }
    });
    let buffer = Buffer.alloc(0);
    let nextId = 1;
    const pending = new Map();
    const notifications = [];

    const send = message => {
        const body = Buffer.from(
            JSON.stringify({ jsonrpc: "2.0", ...message }),
            "utf8"
        );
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
                buffer.subarray(separator + 4, separator + 4 + length)
                    .toString("utf8")
            );
            buffer = buffer.subarray(separator + 4 + length);

            if (message.id !== undefined && message.method) {
                /* Сторонний клиент: на запросы сервера отвечает пусто. */
                send({
                    id: message.id,
                    result: message.method === "workspace/configuration"
                        ? (message.params.items || []).map(() => null)
                        : null
                });
            } else if (message.id !== undefined) {
                const waiter = pending.get(message.id);
                pending.delete(message.id);
                waiter?.(message);
            } else {
                notifications.push(message);
            }
        }
    });

    const request = (method, params) => {
        const id = nextId++;
        send({ id, method, params });

        return new Promise(resolve => pending.set(id, resolve));
    };

    return { proc, send, request, notifications };
}

async function poll(action, accept) {
    const started = Date.now();
    let last;

    while (Date.now() - started < TIMEOUT_MS) {
        last = await action();

        if (accept(last)) {
            return last;
        }

        /*
         * Чаще окна тишины сервера (InteractiveActivityGate): загрузка проекта
         * обязана начаться, даже если клиент спрашивает без остановки.
         */
        await new Promise(done => setTimeout(done, 100));
    }

    return last;
}

/**
 * Файл, открытый без папки проекта.
 *
 * Обходить нечего, и состав проекта известен сразу. Без этого Import из папки
 * библиотеки не читался бы никогда, а проверки имён молчали бы, ожидая его.
 */
async function testFileWithoutFolder(library, indexDirectory) {
    const server = startServer(indexDirectory);

    try {
        await server.request("initialize", {
            processId: process.pid,
            rootUri: null,
            workspaceFolders: null,
            initializationOptions: {
                initialSettings: {
                    imports: { libraryPaths: [library] },
                    diagnostics: { unknownVariables: "strict" }
                }
            },
            capabilities: { textDocument: { publishDiagnostics: {} } }
        });
        server.send({ method: "initialized", params: {} });
        server.send({
            method: "textDocument/didOpen",
            params: {
                textDocument: {
                    uri: pathToFileURL(path.join(library, "..", "lone.mac")).href,
                    languageId: "rsl",
                    version: 1,
                    text: "Import delivery;\nMacro Run()\n" +
                        "  FromDelivery();\n  NoSuchName();\nEnd;\n"
                }
            }
        });

        const unknown = await poll(
            async () => server.notifications
                .filter(item =>
                    item.method === "textDocument/publishDiagnostics")
                .flatMap(item => item.params.diagnostics)
                .filter(item => item.code === "unknown-variable")
                .map(item => item.message),
            found => found.length > 0
        );

        assert.ok(
            unknown.length > 0 &&
                unknown.every(text => text.includes("NoSuchName")),
            "без папки проекта: " + JSON.stringify(unknown)
        );
        console.log("[OK] файл без папки: Import библиотеки и проверка имён");
    } finally {
        server.proc.kill();
    }
}

(async () => {
    const { root, library } = createProject();
    const indexDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-generic-index-"));
    const server = startServer(indexDirectory);
    let failed = false;

    try {
        const rootUri = pathToFileURL(root).href;
        const mainUri = pathToFileURL(path.join(root, "main.mac")).href;
        const text = fs.readFileSync(path.join(root, "main.mac"), "utf8");

        await server.request("initialize", {
            processId: process.pid,
            rootUri,
            workspaceFolders: [{ uri: rootUri, name: "project" }],
            capabilities: {
                textDocument: { definition: {}, publishDiagnostics: {} },
                workspace: { symbol: {}, configuration: true, workspaceFolders: true }
            }
        });
        server.send({ method: "initialized", params: {} });
        server.send({
            method: "textDocument/didOpen",
            params: {
                textDocument: { uri: mainUri, languageId: "rsl", version: 1, text }
            }
        });

        const line = 3;
        const definitionOf = name => poll(
            () => server.request("textDocument/definition", {
                textDocument: { uri: mainUri },
                position: {
                    line,
                    character: text.split("\n")[line].indexOf(name) + 1
                }
            }),
            response => {
                const result = response.result;

                return Array.isArray(result) ? result.length > 0 : !!result;
            }
        );
        const first = target => {
            const result = target.result;
            const location = Array.isArray(result) ? result[0] : result;

            return location && decodeURIComponent(
                location.uri || location.targetUri
            );
        };

        const helper = await definitionOf("SharedHelper");
        assert.ok(
            /lib\/helpers\.mac$/u.test(first(helper) || ""),
            "переход в модуль проекта: " + JSON.stringify(helper.result)
        );
        console.log("[OK] переход в Import проекта без clientReady");

        const delivery = await definitionOf("FromDelivery");
        assert.ok(
            first(delivery) &&
                path.basename(decodeURIComponent(first(delivery))) === "delivery.mac" &&
                decodeURIComponent(first(delivery))
                    .includes(path.basename(library)),
            "переход в библиотеку из rsl-plus.json: " +
                JSON.stringify(delivery.result)
        );
        console.log("[OK] библиотека из rsl-plus.json");

        const symbols = await poll(
            () => server.request("workspace/symbol", { query: "SharedHelper" }),
            response => Array.isArray(response.result) && response.result.length > 0
        );
        assert.ok(
            Array.isArray(symbols.result) && symbols.result.length > 0,
            "поиск символов по проекту: " + JSON.stringify(symbols.result)
        );
        console.log("[OK] поиск символов без clientReady");

        assert.ok(
            !server.notifications.some(item =>
                item.method === "noRootFolder" ||
                item.method === "rsl/serverStatus"
            ),
            "своих уведомлений расширения сторонний клиент не получает"
        );
        console.log("[OK] без уведомлений расширения");

        /*
         * Клиент читает CP866 как UTF-8 (так делает Claude Code): кириллица
         * приходит символами замены. Сервер берёт текст с диска.
         */
        const cp866Uri = pathToFileURL(path.join(root, "cp866.mac")).href;

        server.send({
            method: "textDocument/didOpen",
            params: {
                textDocument: {
                    uri: cp866Uri,
                    languageId: "rsl",
                    version: 1,
                    text: fs.readFileSync(path.join(root, "cp866.mac"), "utf8")
                }
            }
        });

        const outline = await poll(
            () => server.request("textDocument/documentSymbol", {
                textDocument: { uri: cp866Uri }
            }),
            response => Array.isArray(response.result) && response.result.length > 0
        );

        assert.deepStrictEqual(
            outline.result.map(item => item.name),
            ["ПроверкаСчета"],
            "CP866, присланный как UTF-8: " + JSON.stringify(outline.result)
        );
        console.log("[OK] CP866 от клиента, читающего UTF-8, — текст с диска");

        /* Полная замена текста после правки на диске — та же поправка. */
        const edited = fs.readFileSync(path.join(root, "cp866.mac"));
        const renamed = Buffer.concat([
            edited.subarray(0, edited.indexOf(Buffer.from("(value)"))),
            Buffer.from([0x32]),
            edited.subarray(edited.indexOf(Buffer.from("(value)")))
        ]);

        fs.writeFileSync(path.join(root, "cp866.mac"), renamed);
        server.send({
            method: "textDocument/didChange",
            params: {
                textDocument: { uri: cp866Uri, version: 2 },
                contentChanges: [{ text: renamed.toString("utf8") }]
            }
        });

        const changed = await poll(
            () => server.request("textDocument/documentSymbol", {
                textDocument: { uri: cp866Uri }
            }),
            response => Array.isArray(response.result) &&
                response.result.some(item => item.name === "ПроверкаСчета2")
        );

        assert.deepStrictEqual(
            changed.result.map(item => item.name),
            ["ПроверкаСчета2"],
            "didChange полным текстом: " + JSON.stringify(changed.result)
        );
        console.log("[OK] didChange полным текстом CP866 — текст с диска");

        await testFileWithoutFolder(library, indexDirectory);
    } catch (error) {
        failed = true;
        console.error("[FAIL] сторонний клиент LSP");
        console.error(error);
    } finally {
        server.proc.kill();
        removeTree(root);
        removeTree(library);
        removeTree(indexDirectory);
    }

    if (failed) {
        process.exitCode = 1;
    } else {
        console.log("\nПройдено: 7");
    }
})();
