import * as fs from "fs";
import * as path from "path";
import { parentPort, Worker, workerData } from "worker_threads";

import { resolveExtensionFile } from "../paths";
import { RSL_CHECK_EXIT, type IRslCheckOutput } from "./cliOutput";
import { RSL_MCP_TOOLS, RslMcpTools } from "./mcpTools";
import { findContextRoot } from "./queryArguments";

/**
 * `rsl-plus mcp` — сервер Model Context Protocol на stdin/stdout.
 *
 * Протокол нужен в малом объёме (initialize, tools/list, tools/call, ping),
 * по одному JSON в строке, поэтому внешней библиотеки нет.
 *
 * Запросы выполняет отдельный поток. Каталог большого проекта занимает сотни
 * мегабайт, и освобождённое процесс системе не отдаёт; поток, простоявший
 * IDLE_MS, завершается вместе со своей памятью, следующий запрос его
 * поднимает. Заодно сбой анализа не обрывает соединение с агентом.
 */

const IDLE_MS = 10 * 60_000;
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS =
    "Код RSL (макросы RS-Bank, файлы .mac). Объявления, вызовы и Import " +
    "ищите сразу через rsl_find и rsl_usages, не начиная с grep: ответы " +
    "полные, по индексу, сверенному с диском. Читайте rsl_file, правьте " +
    "rsl_edit: большинство файлов в CP866, обычные Read, Edit и Write " +
    "показывают их неверно или портят. Текст (сообщения, SQL, комментарии) " +
    "— rsl_find с text, а не grep: grep не находит кириллицу в CP866." +
    " Тему целиком («всё про конвертацию») начинайте с маски имён — " +
    "rsl_find с name «*Конверт*|*Conv*», — а не с text. Строка «ещё в " +
    "файлах» — найденное, что не поместилось: не посмотрев там подходящие " +
    "по имени файлы, не говорите, что больше нигде нет.";

interface IRpcMessage {
    id?: string | number | null;
    method?: string;
    params?: Record<string, unknown>;
}

interface IWorkerAnswer {
    id: number;
    text: string;
    failed: boolean;
}

/** Запуск вызовов в потоке; поток поднимается при первом вызове. */
class ToolRunner {
    private worker: Worker | undefined;
    private idle: NodeJS.Timeout | undefined;
    private nextId = 1;
    private readonly waiting = new Map<number, (answer: IWorkerAnswer) => void>();

    constructor(private readonly contextRoot: string) {}

    get busy(): boolean {
        return this.waiting.size > 0;
    }

    /**
     * Поднять поток и прогреть его, не дожидаясь первого вызова.
     *
     * Вызов, пришедший во время прогрева, встанет за ним в очередь потока
     * и ту же работу второй раз не сделает. Простой считается от прогрева:
     * агент, так и не позвавший инструмент, память не держит.
     */
    warm(): void {
        if (this.worker) {
            return;
        }

        this.worker = this.start();
        this.worker.postMessage({ id: 0, name: "", args: {}, warm: true });
        this.idle = setTimeout(() => void this.stop(), IDLE_MS);
        this.idle.unref();
    }

    call(name: string, args: unknown): Promise<IWorkerAnswer> {
        const worker = this.worker ??= this.start();
        const id = this.nextId++;

        clearTimeout(this.idle);

        return new Promise(resolve => {
            this.waiting.set(id, resolve);
            worker.postMessage({ id, name, args });
        });
    }

    async stop(): Promise<void> {
        const worker = this.worker;

        clearTimeout(this.idle);
        this.worker = undefined;
        await worker?.terminate();
    }

    private start(): Worker {
        /* Тот же файл в обеих сборках: модуль tsc или bundle командной строки. */
        const worker = new Worker(
            "require(require('worker_threads').workerData.entry).runRslMcpWorker()",
            {
                eval: true,
                workerData: { entry: __filename, contextRoot: this.contextRoot },
                /* stdout занят протоколом. */
                stdout: true
            }
        );

        worker.stdout.pipe(process.stderr, { end: false });
        worker.on("message", (answer: IWorkerAnswer) => {
            const resolve = this.waiting.get(answer.id);

            this.waiting.delete(answer.id);

            if (!this.busy) {
                this.idle = setTimeout(() => void this.stop(), IDLE_MS);
                this.idle.unref();
            }

            resolve?.(answer);
        });

        const fail = (reason: string): void => {
            if (this.worker !== worker) {
                return;
            }

            this.worker = undefined;

            for (const [id, resolve] of [...this.waiting]) {
                this.waiting.delete(id);
                resolve({ id, text: "сбой анализатора: " + reason, failed: true });
            }
        };

        worker.on("error", error => fail(String(error)));
        worker.on("exit", code => fail("поток завершился, код " + code));

        return worker;
    }
}

/** Сторона потока: вызовы по одному, каталог общий. */
export function runRslMcpWorker(): void {
    const port = parentPort;

    if (!port) {
        throw new Error("runRslMcpWorker запускается только в потоке");
    }

    const tools = new RslMcpTools(
        (workerData as { contextRoot: string }).contextRoot
    );
    let queue = Promise.resolve();

    port.on("message", (request: {
        id: number;
        name: string;
        args: Record<string, unknown>;
        warm?: boolean;
    }) => {
        if (request.warm) {
            /*
             * Сначала каталог — он нужен любому вызову, — потом граф ссылок.
             * Второй этап встаёт в очередь, когда первый закончился: вызов,
             * пришедший раньше, его не ждёт. Сбой прогрева не страшен:
             * первый вызов сделает то же сам.
             */
            const references = (): void => {
                queue = queue.then(() => tools.warm("references"))
                    .catch(() => undefined);
            };

            queue = queue.then(() => tools.warm("catalog"))
                .catch(() => undefined)
                .then(references);

            return;
        }

        queue = queue.then(async () => {
            let answer: IWorkerAnswer;

            try {
                answer = {
                    id: request.id,
                    text: await tools.call(request.name, request.args),
                    failed: false
                };
            } catch (error) {
                answer = {
                    id: request.id,
                    text: error instanceof Error ? error.message : String(error),
                    failed: true
                };
            }

            port.postMessage(answer);
        });
    });
}

export function runRslMcp(
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput
): Promise<number> {
    if (argv.length > 0 && (argv.length !== 2 || argv[0] !== "--context")) {
        output.stderr("Использование: rsl-plus mcp [--context <корень проекта>]");

        return Promise.resolve(RSL_CHECK_EXIT.badArguments);
    }

    const root = argv[1]
        ? path.resolve(cwd, argv[1])
        : findContextRoot(process.env.CLAUDE_PROJECT_DIR || cwd);

    if (!fs.existsSync(root)) {
        output.stderr("rsl-plus mcp: каталог проекта не найден: " + root);

        return Promise.resolve(RSL_CHECK_EXIT.badArguments);
    }

    const runner = new ToolRunner(root);

    return new Promise(resolve => {
        let active = 0;
        let closed = false;
        let buffer = "";

        const finish = (): void => {
            if (closed && active === 0) {
                void runner.stop().then(() => resolve(RSL_CHECK_EXIT.ok));
            }
        };
        const send = (message: object): void => {
            process.stdout.write(
                JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"
            );
        };

        const receive = async (line: string): Promise<void> => {
            let message: IRpcMessage;

            try {
                message = JSON.parse(line);
            } catch (_error) {
                send({ id: null, error: { code: -32700, message: "Parse error" } });

                return;
            }

            /* Уведомления и чужие ответы ответа не требуют. */
            if (
                typeof message?.method === "string" &&
                message.id !== undefined && message.id !== null
            ) {
                send({ id: message.id, ...await respond(message, runner) });
            }

            /* Ответ на initialize уже ушёл: прогрев его не задерживает. */
            if (message?.method === "initialize") {
                setImmediate(() => runner.warm());
            }
        };

        /* Клиент ушёл: писать некому. */
        process.stdout.on("error", () => process.exit(RSL_CHECK_EXIT.ok));
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk: string) => {
            const lines = (buffer + chunk).split("\n");

            buffer = lines.pop() || "";

            for (const line of lines.filter(item => item.trim())) {
                active++;
                void receive(line).finally(() => {
                    active--;
                    finish();
                });
            }
        });
        process.stdin.on("end", () => {
            closed = true;
            finish();
        });
    });
}

async function respond(
    { method, params = {} }: IRpcMessage,
    runner: ToolRunner
): Promise<{ result: object } | { error: object }> {
    switch (method) {
        case "initialize":
            return {
                result: {
                    protocolVersion: PROTOCOLS.includes(String(params.protocolVersion))
                        ? params.protocolVersion
                        : PROTOCOLS[0],
                    capabilities: { tools: {} },
                    serverInfo: { name: "rsl-plus", version: version() },
                    instructions: INSTRUCTIONS
                }
            };
        case "ping":
            return { result: {} };
        case "tools/list":
            return { result: { tools: RSL_MCP_TOOLS } };
        case "tools/call": {
            const name = String(params.name);

            if (!RSL_MCP_TOOLS.some(tool => tool.name === name)) {
                return {
                    error: { code: -32602, message: "Unknown tool: " + name }
                };
            }

            const answer = await runner.call(name, params.arguments || {});

            return {
                result: {
                    content: [{ type: "text", text: answer.text }],
                    isError: answer.failed
                }
            };
        }
        default:
            return { error: { code: -32601, message: "Method not found: " + method } };
    }
}

function version(): string {
    try {
        return String(JSON.parse(
            fs.readFileSync(resolveExtensionFile("package.json"), "utf8")
        ).version);
    } catch (_error) {
        return "0";
    }
}
