import { RSL_CHECK_EXIT, type IRslCheckOutput } from "./cliOutput";

/*
 * Команды грузятся по требованию: check тянет движок диагностики, запросы —
 * свой набор. Загрузить всё ради `def` значило полсекунды на каждый вызов.
 */
/* eslint-disable @typescript-eslint/no-require-imports */
const checkCommand = (): typeof import("./checkCommand") =>
    require("./checkCommand");
const queryCommands = (): typeof import("./queryCommands") =>
    require("./queryCommands");
const mcpServer = (): typeof import("./mcpServer") =>
    require("./mcpServer");
/* eslint-enable @typescript-eslint/no-require-imports */

/** Поток MCP: в bundle его входной файл — этот же. */
export function runRslMcpWorker(): void {
    mcpServer().runRslMcpWorker();
}

/** Совпадает с RSL_QUERY_COMMANDS: здесь, чтобы не грузить модуль ради списка. */
const QUERY_COMMANDS = [
    "def", "symbols", "outline", "imports", "hierarchy", "refs",
    "changes", "text", "quality", "index"
];

/**
 * Точка входа `rsl-plus`.
 *
 * В stdout уходит только результат выбранного формата. Всё остальное —
 * прогресс, предупреждения, описания сбоев — в stderr: в машинном режиме любая
 * посторонняя строка в stdout ломает разбор, и заметить это тот, кто вызывает
 * команду, сможет далеко не сразу.
 */

const USAGE = [
    "rsl-plus — анализатор RSL",
    "",
    "  rsl-plus check --context <корень проекта> <файл.mac> [ещё файлы]",
    "  rsl-plus def | symbols | outline | imports | hierarchy | refs |",
    "           changes | text | quality | index",
    "  rsl-plus mcp [--context <корень проекта>]   сервер MCP для ИИ-агентов",
    "",
    "Подробнее: rsl-plus check --help, rsl-plus def --help"
].join("\n");

export function runRslCli(
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput
): number | Promise<number> {
    const [command, ...rest] = argv;

    if (!command || command === "--help" || command === "-h") {
        output.stderr(USAGE);

        return command ? RSL_CHECK_EXIT.ok : RSL_CHECK_EXIT.badArguments;
    }

    if (QUERY_COMMANDS.includes(command)) {
        return queryCommands().runRslQuery(command, rest, cwd, output);
    }

    if (command === "mcp") {
        return mcpServer().runRslMcp(rest, cwd, output);
    }

    if (command !== "check") {
        output.stderr("rsl-plus: неизвестная команда: " + command);
        output.stderr(USAGE);

        return RSL_CHECK_EXIT.badArguments;
    }

    return checkCommand().runRslCheck(rest, cwd, output);
}

/**
 * Запуск как программы.
 *
 * Вынесено в функцию, а не в проверку require.main: запуск идёт через тонкий
 * файл в bin, и для него этот модуль главным не является.
 */
export function runRslCliProcess(): void {
    /* Читатель закрыл канал (`| head`): остаток вывода никому не нужен. */
    process.stdout.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
            throw error;
        }

        process.exit();
    });

    const result = runRslCli(process.argv.slice(2), process.cwd(), {
        stdout: line => process.stdout.write(line + "\n"),
        stderr: line => process.stderr.write(line + "\n")
    });

    if (typeof result !== "number") {
        result.then(
            code => {
                process.exitCode = code;
            },
            error => {
                process.stderr.write("rsl-plus: " + String(error) + "\n");
                process.exitCode = RSL_CHECK_EXIT.internalFailure;
            }
        );

        return;
    }

    const code = result;

    /*
     * Код ставится, но процесс не убивается.
     *
     * process.exit обрывает ещё не записанный вывод: запись в канал на Windows
     * асинхронна, и убийство процесса сразу после write теряет весь результат.
     * Держать петлю событий анализу нечем — ни таймеров сохранения, ни
     * наблюдателей за файлами он не заводит, — поэтому процесс завершается сам.
     */
    process.exitCode = code;
}
