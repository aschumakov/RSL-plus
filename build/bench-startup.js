"use strict";

/*
 * Запуск сервера на настоящем проекте: первое открытие и повторное.
 *
 * Сервер запускается так же, как его запускает VS Code: с путями к
 * хранилищу, с открытым файлом и с настройками пользователя. Меряется то,
 * что чувствует человек, открывший проект:
 *
 *   initMs          — ответ на initialize;
 *   definitionMs    — первая контрольная точка (2, 5, 10, 20, 40 с после
 *                     запуска), в которую переход к определению из
 *                     открытого файла дал ответ;
 *   diagnosticsMs   — последний отчёт Problems открытого файла до конца
 *                     обхода (первый бывает пустым);
 *   catalogMs       — каталог проекта достроен (весь Ctrl+T верен);
 *   readMB          — сколько процесс прочитал с диска к этому моменту;
 *   peakMB          — наибольший рабочий набор процесса (по данным ОС);
 *   storageMB       — размер хранилища после выхода.
 *
 * Запросы во время обхода редки: каждый интерактивный запрос
 * приостанавливает и обход, и загрузку Import на полторы секунды. Частый
 * опрос (раз в 250 мс) держал сервер на паузе всё время замера: каталог
 * строился на 30 % дольше, а переход не отвечал вовсе. Поэтому переход
 * спрашивается только в пяти контрольных точках, одинаковых для всех
 * сборок.
 *
 * Сценарии: first — хранилище пустое; reopen — хранилище от прошлого
 * запуска. Сборки чередуются, чтобы состояние диска и кэша ОС одинаково
 * доставалось обеим.
 *
 *   node build/bench-startup.js --root <проект> --open <файл> --line N --col N
 *        --server name=path/to/server.js [--server ...] [--library <путь> ...]
 *        [--runs 2] [--work <каталог для хранилищ>] [--out result.json]
 */

const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

function parseArgs(argv) {
    const args = { servers: [], library: [], runs: 2, scenarios: ["first", "reopen"] };

    for (let at = 0; at < argv.length; at++) {
        const key = argv[at];
        const value = argv[at + 1];

        switch (key) {
            case "--root": args.root = path.resolve(value); at++; break;
            case "--open": args.open = value; at++; break;
            case "--line": args.line = Number(value) - 1; at++; break;
            case "--col": args.col = Number(value) - 1; at++; break;
            case "--library": args.library.push(path.resolve(value)); at++; break;
            case "--runs": args.runs = Number(value); at++; break;
            case "--work": args.work = path.resolve(value); at++; break;
            case "--out": args.out = path.resolve(value); at++; break;
            case "--timeout-min": args.timeoutMin = Number(value); at++; break;
            case "--scenarios": args.scenarios = value.split(","); at++; break;
            case "--server": {
                const eq = value.indexOf("=");
                args.servers.push({
                    name: value.slice(0, eq),
                    file: path.resolve(value.slice(eq + 1))
                });
                at++;
                break;
            }
            default:
                throw new Error("неизвестный параметр " + key);
        }
    }

    if (!args.root || !args.open || args.servers.length === 0) {
        throw new Error("нужны --root, --open и хотя бы один --server");
    }

    args.work = args.work || path.join(os.tmpdir(), "rsl-bench-startup");
    args.timeoutMin = args.timeoutMin || 20;

    return args;
}

/** Прочитано с диска и наибольший рабочий набор процесса, в МБ. */
function processCounters(pid) {
    if (process.platform !== "win32") {
        return {};
    }

    const result = spawnSync("powershell.exe", [
        "-NoProfile",
        "-Command",
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
            "\"$($p.ReadTransferCount) $($p.PeakWorkingSetSize)\""
    ], { encoding: "utf8" });
    const [read, peakKb] = String(result.stdout).trim().split(/\s+/).map(Number);

    return {
        readMB: Number.isFinite(read) ? read / 1048576 : undefined,
        peakMB: Number.isFinite(peakKb) ? peakKb / 1024 : undefined
    };
}

function directorySize(target) {
    let total = 0;

    if (!fs.existsSync(target)) {
        return 0;
    }

    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        const full = path.join(target, entry.name);
        total += entry.isDirectory()
            ? directorySize(full)
            : fs.statSync(full).size;
    }

    return total;
}

function decodeSource(bytes) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return new TextDecoder("utf-8").decode(bytes.subarray(3));
    }

    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder("ibm866").decode(bytes);
    }
}

/** Один запуск сервера: от initialize до достроенного каталога и выхода. */
function runOnce(args, server, storage) {
    return new Promise((resolve, reject) => {
        const t0 = Date.now();
        const proc = spawn(process.execPath, [server.file, "--stdio"], {
            stdio: ["pipe", "pipe", "pipe"]
        });
        const result = { server: server.name };
        let buffer = Buffer.alloc(0);
        let nextId = 1;
        const pending = new Map();
        let finished = false;
        let catalogResolve;
        const catalogDone = new Promise(done => { catalogResolve = done; });
        const timeout = setTimeout(() => {
            result.timedOut = true;
            catalogResolve();
        }, args.timeoutMin * 60000);

        proc.stderr.on("data", () => {});
        proc.on("error", reject);

        function send(message) {
            const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...message }), "utf8");
            proc.stdin.write("Content-Length: " + body.length + "\r\n\r\n");
            proc.stdin.write(body);
        }

        function request(method, params) {
            const id = nextId++;
            send({ id, method, params });

            return new Promise(done => pending.set(id, done));
        }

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
                    buffer.subarray(separator + 4, separator + 4 + length).toString("utf8")
                );
                buffer = buffer.subarray(separator + 4 + length);

                if (message.id !== undefined && message.method) {
                    send({ id: message.id, result: null });
                } else if (message.id !== undefined) {
                    const done = pending.get(message.id);
                    pending.delete(message.id);
                    done && done(message);
                } else if (message.method === "window/logMessage") {
                    const text = String(message.params.message);

                    if (text.includes("Каталог проекта достроен") && result.catalogMs === undefined) {
                        result.catalogMs = Date.now() - t0;
                        Object.assign(result, processCounters(proc.pid));
                        catalogResolve();
                    }
                } else if (
                    message.method === "textDocument/publishDiagnostics" &&
                    message.params.uri === openUri &&
                    result.catalogMs === undefined
                ) {
                    result.diagnosticsMs = Date.now() - t0;
                    result.diagnosticsCount = message.params.diagnostics.length;
                }
            }
        });

        const rootUri = pathToFileURL(args.root).href;
        const openPath = path.join(args.root, args.open);
        const openUri = pathToFileURL(openPath).href;

        (async () => {
            const init = await request("initialize", {
                processId: process.pid,
                rootUri,
                workspaceFolders: [{ uri: rootUri, name: path.basename(args.root) }],
                capabilities: {
                    workspace: { workspaceFolders: true, configuration: true },
                    textDocument: { publishDiagnostics: {} }
                },
                initializationOptions: {
                    client: "vscode-rsl-plus",
                    referenceIndexCachePath: path.join(storage, "reference-index-v2.json"),
                    referenceShardsPath: path.join(storage, "reference-shards-v1"),
                    catalogStorePath: path.join(storage, "catalog-store-v1"),
                    compactModuleCachePath: path.join(storage, "compact-modules-v1.json"),
                    indexDirectory: storage,
                    initialSettings: {
                        imports: { enabled: true, libraryPaths: args.library },
                        diagnostics: { unknownVariables: "strict" }
                    },
                    activeDocumentUri: openUri
                }
            });
            result.initMs = Date.now() - t0;

            if (init.error) {
                throw new Error("initialize: " + JSON.stringify(init.error));
            }

            send({ method: "initialized", params: {} });
            send({ method: "clientReady", params: null });
            send({ method: "activeDocumentChanged", params: { uri: openUri } });
            send({
                method: "textDocument/didOpen",
                params: {
                    textDocument: {
                        uri: openUri,
                        languageId: "rsl",
                        version: 1,
                        text: decodeSource(fs.readFileSync(openPath))
                    }
                }
            });

            for (const checkpoint of [2000, 5000, 10000, 20000, 40000]) {
                const wait = checkpoint - (Date.now() - t0);

                if (wait > 0) {
                    await new Promise(done => setTimeout(done, wait));
                }

                if (result.catalogMs !== undefined && checkpoint > 2000 && result.definitionFound) {
                    break;
                }

                const definition = await request("textDocument/definition", {
                    textDocument: { uri: openUri },
                    position: { line: args.line, character: args.col }
                });
                const target = Array.isArray(definition.result)
                    ? definition.result[0]
                    : definition.result;

                if (target) {
                    result.definitionMs = checkpoint;
                    result.definitionFound = true;
                    break;
                }
            }

            await catalogDone;

            const symbolStarted = Date.now();
            const symbols = await request("workspace/symbol", { query: "Payment" });
            result.symbolMs = Date.now() - symbolStarted;
            result.symbolHits = (symbols.result || []).length;

            await request("shutdown", null);
            send({ method: "exit" });
        })().catch(error => {
            result.error = String(error && error.stack || error);
            proc.kill();
        });

        proc.on("exit", () => {
            if (finished) {
                return;
            }

            finished = true;
            clearTimeout(timeout);
            result.totalMs = Date.now() - t0;
            result.storageMB = directorySize(storage) / 1048576;
            resolve(result);
        });
    });
}

function median(values) {
    const sorted = values.filter(value => typeof value === "number").sort((a, b) => a - b);

    if (sorted.length === 0) {
        return undefined;
    }

    const middle = Math.floor(sorted.length / 2);

    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const runs = [];

    fs.mkdirSync(args.work, { recursive: true });

    for (let attempt = 0; attempt < args.runs; attempt++) {
        for (const server of args.servers) {
            const storage = path.join(args.work, server.name);

            for (const scenario of args.scenarios) {
                if (scenario === "first") {
                    fs.rmSync(storage, { recursive: true, force: true });
                }

                fs.mkdirSync(storage, { recursive: true });
                const result = await runOnce(args, server, storage);
                result.scenario = scenario;
                result.attempt = attempt + 1;
                runs.push(result);
                process.stderr.write(JSON.stringify(result) + "\n");
            }
        }
    }

    const metrics = [
        "initMs", "definitionMs", "diagnosticsMs", "catalogMs",
        "symbolMs", "readMB", "peakMB", "storageMB"
    ];
    const summary = [];

    for (const scenario of args.scenarios) {
        for (const server of args.servers) {
            const subset = runs.filter(run =>
                run.scenario === scenario && run.server === server.name
            );
            const row = { scenario, server: server.name };

            for (const metric of metrics) {
                const value = median(subset.map(run => run[metric]));
                row[metric] = value === undefined ? undefined : Math.round(value * 10) / 10;
            }

            row.definitionFound = subset.every(run => run.definitionFound);
            row.symbolHits = median(subset.map(run => run.symbolHits));
            row.timedOut = subset.some(run => run.timedOut);
            summary.push(row);
        }
    }

    console.table(summary);

    if (args.out) {
        fs.writeFileSync(args.out, JSON.stringify({ runs, summary }, null, 2));
    }
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
