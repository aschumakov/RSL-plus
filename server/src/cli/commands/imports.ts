import * as path from "path";

import { pathToUri, uriToPath } from "../../core/identity/filePath";
import { isInsideRslRoot } from "../../core/rslFiles";
import { rslImportText } from "../../language/importText";
import { rslModuleBaseName } from "../../language/moduleName";
import { isRslStepEntry } from "../../language/operationSteps";
import { lexRsl, normalizeIdentifier } from "../../parsing/lexer";
import { searched } from "../declarations";
import { key } from "../foundDeclarations";
import { platformModules } from "../platformModules";
import { readFullDeclarations, type RslCliCatalog } from "../../indexing/projectCatalog";
import { lazy } from "../lazyModules";
import type { IRslQueryArguments } from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";

import { projectOf, type ReferenceSession } from "../referenceSession";

/**
 * Команда imports: что подключает файл и кто подключает его.
 */

export function imports(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string,
    session?: ReferenceSession
): IQueryAnswer {
    return args.reverse
        ? importers(args, catalog, file, session)
        : importedBy(args, catalog, file);
}

/** Что импортирует файл; с --closure — всё, до чего доходит Import. */
function importedBy(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        const record = catalog.record(current.file, true);

        for (const [index, name] of (record?.imports || []).entries()) {
            const targets = catalog.resolveModule(name);
            const base = {
                line: 0,
                name,
                importedIn: catalog.relative(current.file),
                importLine: (record!.details?.importLines[index] ?? -1) + 1,
                depth: current.depth,
                container: current.depth > 0
                    ? catalog.relative(current.file)
                    : undefined
            };

            if (targets.length === 0) {
                const platform = platformModules().knowsModule(name);

                lines.push({
                    ...base,
                    file: "",
                    text: name + (platform
                        ? "  (модуль платформы)"
                        : "  (не найден в проекте и библиотеках)"),
                    note: platform ? "platform" : "unresolved"
                });
                continue;
            }

            if (targets.length > 1) {
                lines.push({
                    ...base,
                    file: catalog.relative(targets[0]),
                    text: name + "  (неоднозначно: " +
                        targets.map(target => catalog.relative(target)).join(", ") +
                        ")",
                    note: "ambiguous"
                });
                continue;
            }

            const target = targets[0];
            const seen = visited.has(key(target));

            if (!args.closure || !seen) {
                /* Вне проекта — значит из библиотеки поставки: так и сказать. */
                const library = !isInsideRslRoot(args.contextRoot, target);

                lines.push({
                    ...base,
                    file: catalog.relative(target),
                    text: name + (library ? "  (библиотека)" : ""),
                    note: library ? "library" : undefined
                });
            }

            if (args.closure && !seen) {
                visited.add(key(target));
                queue.push({ file: target, depth: current.depth + 1 });
            }
        }

        if (!args.closure) {
            break;
        }
    }

    return {
        summary: importSummary(catalog.relative(file), lines, args.closure),
        lines
    };
}

/** Итог Import: сколько модулей каждого рода и кто зовёт ненайденные. */
function importSummary(
    file: string,
    lines: readonly IQueryLine[],
    closure: boolean
): string[] {
    const names = (note: string | undefined): string[] => [...new Set(lines
        .filter(line => line.note === note)
        .map(line => normalizeIdentifier(line.name || "")))];
    const unresolved = names("unresolved");
    const ambiguous = names("ambiguous");
    const summary = [
        file + ": " + (closure ? "всего дерева Import" : "прямых Import") +
        " — в проекте " + names(undefined).length +
        (names("library").length > 0
            ? ", библиотек " + names("library").length
            : "") +
        ", платформы " + names("platform").length +
        ", не найдено " + unresolved.length +
        (ambiguous.length > 0 ? ", неоднозначно " + ambiguous.length : "")
    ];

    if (unresolved.length > 0) {
        summary.push("не найдены: " + unresolved.map(name => {
            const from = lines.filter(line =>
                line.note === "unresolved" &&
                normalizeIdentifier(line.name || "") === name
            );

            return from[0].name + " (" + from.map(line =>
                line.importedIn + ":" + line.importLine).join(", ") + ")";
        }).join("; "));
    }

    return summary;
}

/**
 * Кто импортирует файл или запускает его через ExecMacroFile; с --closure —
 * и кто импортирует тех. Отвечает тот же вход, что и панель зависимостей.
 */
function importers(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string,
    session?: ReferenceSession
): IQueryAnswer {
    const view = new (lazy.projectView().RslProjectIndexView)(
        projectOf(args, catalog, session).index
    );
    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (const { file: current, depth } of queue) {
        for (const { uri, ambiguous } of view.dependentsOf(pathToUri(current))) {
            const source = uriToPath(uri);

            if (visited.has(key(source))) {
                continue;
            }

            visited.add(key(source));

            /* Строка Import — по сверенной записи. */
            const record = catalog.record(source, true);
            const at = (record?.imports || []).findIndex(name =>
                rslModuleBaseName(name) === catalog.moduleName(current));

            lines.push({
                file: catalog.relative(source),
                line: (record?.details?.importLines[at] ?? -1) + 1,
                depth,
                text: "Import " + rslImportText(
                    record?.imports[at] || path.basename(current)
                        .replace(/\.mac$/iu, "")
                ) +
                    (ambiguous ? "  (одноимённых файлов несколько)" : "")
            });

            if (args.closure) {
                queue.push({ file: source, depth: depth + 1 });
            }
        }
    }

    lines.sort((left, right) =>
        (left.depth || 0) - (right.depth || 0) ||
        left.file.localeCompare(right.file)
    );

    const direct = lines.filter(line => !line.depth).length;
    const launches = view.launchersOf(pathToUri(file))
        .flatMap(uri => launchLines(catalog, uriToPath(uri), file));

    return {
        summary: [
            catalog.relative(file) + ": импортируют файлов " + direct +
            (args.closure ? ", с учётом цепочек " + lines.length : "") +
            "; запускают через ExecMacroFile: мест " + launches.length +
            "; закомментированные Import не считаются; " + searched(catalog),
            ...lines.length + launches.length === 0
                ? [notInSources(catalog, file)]
                : []
        ],
        lines: [...lines, ...launches]
    };
}

/** Никто не подключает — ещё не значит, что файл не нужен. */
function notInSources(catalog: RslCliCatalog, file: string): string {
    const steps = (catalog.record(file, true)?.declarations || [])
        .map(({ name }) => name)
        .filter(isRslStepEntry);

    return steps.length > 0
        ? "есть " + steps.join(", ") + ", похоже на макрос шага операции: " +
            "его запускает ядро RS-Bank, а какой шаг — записано в базе"
        : "запуск из меню, операций и настроек RS-Bank записан в базе и " +
            "отсюда не виден";
}

/** Где файл запускают: `ExecMacroFile("имя", "Процедура")`. */
function launchLines(
    catalog: RslCliCatalog,
    source: string,
    target: string
): IQueryLine[] {
    const code = readFullDeclarations(source)?.source || "";
    const lines = code.split(/\r?\n/u);

    return lazy.macroFiles().GetMacroFileReferencesFromTokens(lexRsl(code).tokens)
        .filter(({ value }) =>
            rslModuleBaseName(value) === catalog.moduleName(target))
        .map(({ token }) => ({
            file: catalog.relative(source),
            line: token.line + 1,
            text: lines[token.line].trim()
        }));
}
