
import * as path from "path";

import { isWrittenAt } from "../../analysis/flow/wordUse";
import { clip } from "../../core/accountNumbers";
import { pathToUri, uriToPath } from "../../core/identity/filePath";
import { isRslStepEntry, STEP_ENTRY_NOTE } from "../../language/operationSteps";
import {
    lexRsl,
    lowerBoundTokenIndex,
    syntaxTokens,
    type IRslToken
} from "../../parsing/lexer";
import {
    declarationLine,
    findDefinitions,
    findUnusedLibraryDefinitions,
    searched
} from "../declarations";
import { type IFoundDeclaration, key } from "../foundDeclarations";
import { readFullDeclarations, type RslCliCatalog } from "../../indexing/projectCatalog";
import {
    folderScope,
    type IRslFolderScope,
    type IRslQueryArguments,
    QueryError,
    resolveFile
} from "../queryArguments";
import { type IQueryAnswer, type IQueryLine, textLine } from "../queryOutput";
import {
    type ReferenceSession,
    withReferences,
    withRelations
} from "../referenceSession";
import { memberMentions, orphanCalls } from "../orphanCalls";
import { flatten, type INestedDeclaration } from "./definitions";

/**
 * Команда refs: где используют имя и что заденет его правка.
 */

/** Длина строки кода в ответе refs. */
const CODE_WIDTH = 160;

export async function references(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    const found = findDefinitions(args, catalog, name);
    const describe = (item: IFoundDeclaration): string => {
        const line = declarationLine(catalog, item);

        return line.file + ":" + line.line + "  " + line.text;
    };

    let looked = "";

    if (found.length === 0 && !args.inFile) {
        const unused = await findUnusedLibraryDefinitions(args, catalog, name);

        found.push(...unused.found);
        looked = unused.searched;
    }

    if (found.length === 0) {
        throw new QueryError(
            "объявление не найдено: " + name + looked + "; где встречается само имя, " +
            "покажет поиск текста целым словом (text, word)", 1
        );
    }

    /*
     * Какое из одноимённых: с --in — первое видимое (своё заслоняет
     * импортированное), без него — единственное видимое через Import. Своё в
     * проекте сильнее библиотечного: спрашивают почти всегда о нём.
     */
    const own = args.inFile && resolveFile(args.inFile, args, catalog);
    const inOwn = found.filter(item => item.file === own);
    const shown = found.filter(item => !item.hidden);
    const inProject = shown.filter(item => !item.library);
    const visible = inProject.length === 1 ? inProject : shown;
    const targets = inOwn.length > 0
        ? inOwn
        : visible.length > 0 ? visible : found;

    if (targets.length > 1) {
        throw new QueryError(
            "имя объявлено в нескольких местах, укажите файл объявления " +
            "(declared_in, в командной строке --in):\n" +
            targets.map(item => "  " + describe(item)).join("\n")
        );
    }

    const { declaration, file: absolute } = targets[0];
    const inside = folderScope(args.folder, catalog);

    if (inside?.files) {
        throw new QueryError(
            "использования считаются только в проекте, folder — каталог проекта"
        );
    }

    const others = found.filter(item => item !== targets[0]);

    if (args.impact) {
        return withRelations(args, catalog, session, async relations => {
            const { summary, lines } = relations.impact(
                absolute, declaration, args.limit, inside
            );

            return {
                summary: [describe(targets[0]), ...summary],
                lines: lines.map(textLine)
            };
        });
    }

    return withReferences(args, catalog, session, async search => {
        const project = search.project();
        const locations = (await project.findReferences(
            absolute,
            declaration.selectionStart,
            search.referenceIndex,
            search.shards
        )).filter(item => !inside ||
            inside.includes(catalog.relative(uriToPath(item.uri))));
        const result = referenceAnswer(
            catalog,
            targets[0],
            describe(targets[0]),
            others,
            locations,
            inside,
            args.count,
            args.listLimit
        );

        const graph = declaration.kind === "variable"
            ? undefined
            : await search.completeGraph();

        if (graph) {
            const links = project.links(graph);

            result.summary.push(...targets[0].container
                ? memberMentions(
                    catalog, links, pathToUri(absolute), declaration.name,
                    locations.map(item => item.uri), inside
                )
                : orphanCalls(catalog, links, declaration.name, inside));
        }

        return result;
    });
}

/** Найденные места строками, без самого объявления и повторов. */
function referenceAnswer(
    catalog: RslCliCatalog,
    target: IFoundDeclaration,
    title: string,
    others: readonly IFoundDeclaration[],
    locations: readonly import("vscode-languageserver").Location[],
    inside?: IRslFolderScope,
    /*
     * Нужен только счёт: файлы не читаются. Текст строки и вызывающий
     * макрос требуют разобрать каждый файл — у execSQLselect это 3057
     * файлов и 8 секунд ради одного числа.
     */
    countOnly = false,
    listLimit?: number
): IQueryAnswer {
    const tooMany = !countOnly && listLimit !== undefined &&
        locations.length > listLimit;

    countOnly = countOnly || tooMany;

    const files = new Map<string, {
        lines: string[];
        starts: number[];
        callers: INestedDeclaration[];
        /** Только у переменной: по ним видно, где в неё пишут. */
        tokens: readonly IRslToken[];
    }>();
    const variable = target.declaration.kind === "variable";
    let written = 0;
    const seen = new Set<string>();
    const counted = new Set<string>();
    const lines: IQueryLine[] = [];

    for (const location of locations) {
        const file = uriToPath(location.uri);
        const { line, character } = location.range.start;
        const place = key(file) + ":" + line + ":" + character;

        if (
            seen.has(place) ||
            (key(file) === key(target.file) &&
                line === target.declaration.startLine &&
                character === target.declaration.startCharacter)
        ) {
            continue;
        }

        seen.add(place);

        if (countOnly) {
            counted.add(key(file));
            lines.push({
                file: catalog.relative(file),
                line: line + 1,
                text: ""
            });
            continue;
        }

        let facts = files.get(file);

        if (!facts) {
            const full = readFullDeclarations(file);
            const text = full?.source || "";
            const starts = [0];

            for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) {
                starts.push(at + 1);
            }

            facts = {
                lines: text.split(/\r?\n/u),
                starts,
                callers: flatten(full?.declarations || [])
                    .filter(item => item.declaration.kind === "macro"),
                tokens: variable ? syntaxTokens(lexRsl(text).tokens) : []
            };
            files.set(file, facts);
        }

        const offset = (facts.starts[line] || 0) + character;
        const text = (facts.lines[line] || "").trim().replace(/\s+/gu, " ");
        const writes = variable && isWrittenAt(
            facts.tokens, lowerBoundTokenIndex(facts.tokens, offset)
        );

        written += Number(writes);

        lines.push({
            file: catalog.relative(file),
            line: line + 1,
            character: character + 1,
            name: target.declaration.name,
            /* Последний объемлющий в порядке обхода — самый вложенный. */
            caller: facts.callers.filter(({ declaration }) =>
                declaration.start <= offset && offset < declaration.end
            ).pop()?.path,
            text: (writes ? "запись  " : "") +
                clip(text, CODE_WIDTH)
        });
    }

    const folders = new Map<string, number>();

    for (const line of lines) {
        const folder = path.isAbsolute(line.file)
            ? "библиотеки"
            : line.file.includes("/") ? line.file.split("/")[0] : ".";

        folders.set(folder, (folders.get(folder) || 0) + 1);
    }

    const summary = [
        title,
        (inside ? inside.title + " " : "") +
        "использований " + lines.length + " в файлах: " +
        (countOnly ? counted.size : files.size) +
        (folders.size > 1
            ? " (" + [...folders].sort((left, right) => right[1] - left[1])
                .map(([folder, count]) => folder + " " + count).join(", ") + ")"
            : "") +
        "; объявление, комментарии и строки не считаются, вызовы через " +
        "ExecMacroFile считаются; " + searched(catalog)
    ];

    if (
        lines.length === 0 && !inside && !target.container &&
        target.declaration.kind === "macro" &&
        isRslStepEntry(target.declaration.name)
    ) {
        summary.push(STEP_ENTRY_NOTE);
    }

    if (variable && !countOnly) {
        summary.push(
            "пишут в неё мест: " + written + ", они помечены «запись»; " +
            "изменить её может и вызов, куда она передана"
        );
    }

    if (tooMany) {
        summary.push(
            "мест больше " + listLimit + ": список не печатается — сузьте " +
            "folder по разбивке выше"
        );
    }

    if (others.length > 0) {
        summary.push(
            "другие объявления с этим именем, их вызовы не учтены: " +
            others.map(item => catalog.relative(item.file) + ":" +
                (item.declaration.startLine + 1)).join(", ")
        );
    }

    return { summary, lines };
}
