/*
 * Запуск команд запросов: выбор команды, индекс, общий ответ.
 *
 * answer выбирает команду, сами они лежат в cli/commands. Те же ответы
 * получает MCP — через querySession.
 */

import { readRslProjectConfig } from "../config/projectConfig";
import { errorMessage } from "../core/errorText";
import { resolveRslIndexDirectory } from "../core/indexDirectory";
import { type IRslCheckOutput, RSL_CHECK_EXIT } from "./cliOutput";
import {
    declarationsByMask,
    definitions,
    filesByMask,
    isFileMask,
    isMask,
    outline,
    symbols,
    withLinks
} from "./commands/definitions";
import { hierarchy } from "./commands/hierarchy";
import { imports } from "./commands/imports";
import { runIndexCommand } from "./commands/indexCommand";
import { quality } from "./commands/quality";
import { references } from "./commands/references";
import { tableUses } from "./commands/table";
import { textMatches } from "./commands/text";
import { unused } from "./commands/unused";
import { changedFiles } from "./changedFiles";
import { findUnusedLibraryDefinitions } from "./declarations";
import { outputFor } from "./hiddenNumbers";
import { platformReference } from "../builtins/platformReference";
import { findRslMessage, type IRslMessage } from "../language/rslMessages";
import { RslCliCatalog, SILENT_UNINDEXED } from "../indexing/projectCatalog";
import {
    type IRslQueryArguments,
    parseArguments,
    QueryError,
    requireFile,
    requireName,
    RSL_QUERY_USAGE
} from "./queryArguments";
import { format, type IQueryAnswer, renderText, textLine } from "./queryOutput";
import { type ReferenceSession, withRelations } from "./referenceSession";

export async function runRslQuery(
    command: string,
    argv: readonly string[],
    cwd: string,
    output: IRslCheckOutput
): Promise<number> {
    let args: IRslQueryArguments;

    if (argv.includes("--help") || argv.includes("-h")) {
        output.stderr(["rsl-plus — запросы к проекту RSL", "", ...RSL_QUERY_USAGE]
            .join("\n"));

        return RSL_CHECK_EXIT.ok;
    }

    try {
        args = parseArguments(command, argv, cwd);
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + errorMessage(error));

        return RSL_CHECK_EXIT.badArguments;
    }

    output = outputFor(args.contextRoot, output);

    const indexDirectory = resolveRslIndexDirectory(
        args.contextRoot,
        args.indexDirectory
    );

    const composition = readRslProjectConfig([args.contextRoot]);

    for (const problem of composition.problems) {
        output.stderr("rsl-plus: " + composition.filePath + ": " + problem);
    }

    try {
        if (command === "index") {
            return await runIndexCommand(args, indexDirectory, output);
        }

        const catalog = new RslCliCatalog({
            contextRoot: args.contextRoot,
            indexDirectory,
            libraryPaths: args.libraryPaths
        });
        /* Счёт грузит индекс: только там, где он и так нужен. */
        const unindexed = needsWholeProject(args) ? catalog.unindexedCount : 0;

        if (unindexed > SILENT_UNINDEXED) {
            output.stderr(
                catalog.indexed
                    ? "rsl-plus: в индексе нет " + unindexed +
                        " файлов, они читаются сейчас"
                    : "rsl-plus: индекса нет (" + indexDirectory + "), " +
                        "читается весь проект: " + unindexed + " файлов. " +
                        "Построить заранее: rsl-plus index build"
            );
        }

        const left = needsWholeProject(args) ? await catalog.verifyAll() : 0;
        const result = await answer(args, catalog);
        const { summary } = result;

        if (left > 0) {
            summary.push(
                "ВНИМАНИЕ: после построения индекса изменилось файлов: " + left +
                "; ответ может быть неполным, выполните index build"
            );
        }

        if (args.format === "jsonl") {
            /* Итог — в stderr: stdout остаётся чистым для разбора. */
            summary.forEach(line => output.stderr("# " + line));
            (args.count ? [] : result.lines)
                .forEach(line => output.stdout(format(line, "jsonl")));
        } else {
            renderText(args, result).forEach(line => output.stdout(line));
        }

        if (catalog.refreshed > 0) {
            output.stderr(
                "rsl-plus: устаревших записей индекса пересчитано: " +
                catalog.refreshed
            );
        }

        return RSL_CHECK_EXIT.ok;
    } catch (error) {
        output.stderr("rsl-plus " + command + ": " + errorMessage(error));

        return error instanceof QueryError
            ? error.code
            : RSL_CHECK_EXIT.internalFailure;
    }
}

/** Команды, которым нужен состав всего проекта, а не одного файла. */
function needsWholeProject(args: IRslQueryArguments): boolean {
    /* text и table читают файлы сами, а сверяют только те, где нашлось. */
    if (["outline", "text", "table", "quality"].includes(args.command)) {
        return false;
    }

    if (args.command === "imports") {
        return args.reverse;
    }

    return !(args.command === "def" && (
        args.inFile || messageAnswer(args) || args.positional.some(isFileMask)
    ));
}

/**
 * Ответ, если через def спросили про сообщение RS-Bank, а не про имя.
 *
 * В имени пробела не бывает, поэтому искать такое в проекте незачем: ответ —
 * одно пояснение, и без индекса он не ждёт чтения всех файлов.
 */
export function messageAnswer(
    args: IRslQueryArguments
): IQueryAnswer | undefined {
    const text = args.positional.join(" ").trim();
    const message = args.command === "def" && /\s/u.test(text)
        ? findRslMessage(text)
        : undefined;

    return message && { summary: [messageLine(message)], lines: [] };
}

function messageLine({ text, help, rules }: IRslMessage): string {
    return "ошибка RSL «" + text + "»: " + help +
        (rules ? " Проверки: " + rules.join(", ") + "." : "");
}

export async function answer(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    const asked = messageAnswer(args);

    if (asked) {
        return asked;
    }

    const found = await commandAnswer(args, catalog, session);
    /* Ищут текст ошибки в макросах — заодно и что он значит. */
    const message = args.command === "text"
        ? findRslMessage(args.positional.join(" "))
        : undefined;

    return message
        ? { ...found, summary: [messageLine(message), ...found.summary] }
        : found;
}

async function commandAnswer(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    switch (args.command) {
        case "def": {
            const name = requireName(args, "имя");

            if (isFileMask(name)) {
                return filesByMask(catalog, name);
            }

            if (isMask(name)) {
                return declarationsByMask(args, catalog, name);
            }

            let found = definitions(args, catalog, name);
            /*
             * Справка по платформе — только если в проекте имени нет:
             * объявленное в проекте заслоняет встроенное (свой Open).
             * Найденное только в библиотеке справку не отменяет, как и член
             * класса: GetParm — встроенная функция, хотя у какого-то класса
             * есть и свой getParm.
             */
            const shadowed = found.lines.some(line =>
                line.note !== "library" &&
                (!line.container || name.includes(".")));
            const platform = shadowed ? [] : platformReference(
                name, module => catalog.resolveModule(module).length > 0
            );

            if (
                found.lines.length === 0 && platform.length === 0 &&
                !args.inFile
            ) {
                found = definitions(
                    args, catalog, name,
                    await findUnusedLibraryDefinitions(args, catalog, name)
                );
            }

            const result = args.links
                ? await withLinks(args, catalog, found, session)
                : found;

            return platform.length === 0
                ? result
                : {
                    summary: result.summary.map((line, at) => at > 0
                        ? line
                        : line.replace(": не найдено;", ": в проекте не объявлено — имя платформы, справка ниже;")),
                    lines: [
                        ...result.lines,
                        ...platform.map(text => ({ file: "", line: 0, text }))
                    ]
                };
        }
        case "symbols":
            return symbols(args, catalog, requireName(args, "подстрока"));
        case "outline":
            return outline(catalog, requireFile(args, catalog));
        case "quality":
            return quality(args, catalog);
        case "imports":
            return imports(args, catalog, requireFile(args, catalog), session);
        case "hierarchy":
            return hierarchy(args, catalog, requireName(args, "имя класса"));
        case "refs":
            return references(args, catalog, requireName(args, "имя"), session);
        case "text":
            return textMatches(args, catalog, requireName(args, "текст"));
        case "table":
            return tableUses(args, catalog, requireName(args, "имя таблицы"));
        case "unused":
            return unused(args, catalog, requireFile(args, catalog), session);
        case "changes": {
            const revision = args.positional[0] || "HEAD";
            const changed = await changedFiles(catalog, revision);

            /* Графа ради пустого ответа не загружают: это три секунды. */
            if (changed.length === 0) {
                return {
                    summary: ["относительно " + revision +
                        " изменено файлов .mac и .inc: 0"],
                    lines: []
                };
            }

            return withRelations(args, catalog, session, async relations => {
                const { summary, lines } = relations.changes(revision, changed);

                return { summary, lines: lines.map(textLine) };
            });
        }
        default:
            throw new QueryError("неизвестная команда");
    }
}
