import * as path from "path";

import { normalizeIdentifier } from "../../parsing/lexer";
import { key, searched } from "../declarations";
import { platformModules } from "../platformModules";
import type { RslCliCatalog } from "../../indexing/projectCatalog";
import type { IRslQueryArguments } from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";

/**
 * Команда imports.
 */

export function imports(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
    return args.reverse
        ? importers(args, catalog, file)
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
                const library = outsideRoot(args.contextRoot, target);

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

/** Файл вне корня проекта: библиотека поставки. */
function outsideRoot(root: string, file: string): boolean {
    const relative = path.relative(root, file);

    return relative.startsWith("..") || path.isAbsolute(relative);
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

/** Кто импортирует файл; с --closure — и кто импортирует тех. */
function importers(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string
): IQueryAnswer {
    const byModule = new Map<string, string[]>();

    for (const { file: source, record } of catalog.allRecords()) {
        for (const name of record.imports) {
            const module = normalizeIdentifier(name.replace(/\.mac$/iu, ""));
            const list = byModule.get(module) || [];

            list.push(source);
            byModule.set(module, list);
        }
    }

    const lines: IQueryLine[] = [];
    const visited = new Set<string>([key(file)]);
    const queue: Array<{ file: string; depth: number }> = [{ file, depth: 0 }];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        /*
         * Import идёт по имени, и у одноимённых файлов в разных каталогах
         * импортёры общие. Неоднозначное имя честно отдаёт всех.
         */
        const resolved = catalog.resolveModule(catalog.moduleName(current.file));

        if (!resolved.some(target => key(target) === key(current.file))) {
            continue;
        }

        for (const source of byModule.get(catalog.moduleName(current.file)) || []) {
            if (visited.has(key(source))) {
                continue;
            }

            visited.add(key(source));

            /* Строка Import — по сверенной записи. */
            const record = catalog.record(source, true);
            const at = (record?.imports || []).findIndex(name =>
                normalizeIdentifier(name.replace(/\.mac$/iu, "")) ===
                    catalog.moduleName(current.file)
            );

            lines.push({
                file: catalog.relative(source),
                line: (record?.details?.importLines[at] ?? -1) + 1,
                depth: current.depth,
                text: "Import " + path.basename(current.file, path.extname(current.file))
            });

            if (args.closure) {
                queue.push({ file: source, depth: current.depth + 1 });
            }
        }

        if (!args.closure) {
            break;
        }
    }

    lines.sort((left, right) =>
        (left.depth || 0) - (right.depth || 0) ||
        left.file.localeCompare(right.file)
    );

    const direct = lines.filter(line => !line.depth).length;

    return {
        summary: [
            catalog.relative(file) + ": импортируют файлов " + direct +
            (args.closure ? ", с учётом цепочек " + lines.length : "") +
            "; закомментированные Import не считаются; " + searched(catalog)
        ],
        lines
    };
}
