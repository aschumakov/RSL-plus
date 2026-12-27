import * as fs from "fs";

import { clip } from "../../core/accountNumbers";
import { decodeRslSourceText } from "../../core/textDecoding";
import {
    lexRsl,
    lowerBoundTokenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { searched } from "../declarations";
import { readFullDeclarations, type RslCliCatalog } from "../../indexing/projectCatalog";
import {
    folderScope, type IRslQueryArguments, QueryError, scopeFiles, skippedBefore
} from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";
import {
    searchRslPattern,
    searchRslText,
    type IRslTextHit
} from "../textSearch";
import { flatten } from "./definitions";

/**
 * Команда text: поиск текста в файлах проекта.
 */

/**
 * Текст в файлах проекта: сообщения, SQL, комментарии — в кодировке файла.
 *
 * У каждой строки — макрос, в теле которого она стоит: агенту это и нужно
 * («где выводится сообщение» — это вопрос про процедуру, а не про строку).
 */
export function textMatches(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    query: string
): IQueryAnswer {
    if (query.trim().length < 3) {
        throw new QueryError("текст для поиска — не короче трёх знаков");
    }

    const inside = folderScope(args.folder, catalog);
    const files = scopeFiles(inside, catalog);
    const skip = skippedBefore(args);
    const found = args.regex
        ? searchRslPattern(files, query, args.limit, args.word, skip)
        : searchRslText(files, query, args.limit, args.word, skip);

    if (!found) {
        throw new QueryError("выражение с ошибкой: " + query);
    }

    skippedBefore(args, found.total);

    const parsed = new Map<string, Array<{ start: number; end: number; path: string }>>();
    const last = skip + found.hits.length;
    const tokens = new Map<string, IFileTokens | undefined>();
    const lines: IQueryLine[] = found.hits.map(hit => ({
        file: catalog.relative(hit.file),
        line: hit.line,
        text: placeKind(tokens, hit) +
            clip(hit.text, 160),
        caller: enclosingMacro(parsed, hit.file, hit.line - 1)
    }));
    const where = (inside ? " " + inside.title : "") +
        (args.word ? ", целым словом" : "") + (args.regex ? ", выражение" : "");
    const summary = [
        "«" + query + "»" + where + ": совпадений " + found.total +
        " в файлах: " + found.perFile.size +
        (found.total > lines.length
            ? ", показаны " + (skip + 1) + "–" + last
            : "") +
        "; " + (inside ? "просмотрено файлов: " + files.length : searched(catalog)) +
        ", без учёта регистра; перед строкой — где в ней найдено: " +
        "код, строка или комментарий"
    ];

    if (found.total > lines.length) {
        const shown = new Set(found.hits.map(hit => hit.file));
        const rest = [...found.perFile]
            .filter(([file]) => !shown.has(file))
            .sort((left, right) => right[1] - left[1]);

        if (rest.length > 0) {
            summary.push("ещё в файлах: " + rest.slice(0, 30)
                .map(([file, count]) => catalog.relative(file) + " (" + count + ")")
                .join(", ") + (rest.length > 30 ? " и ещё " + (rest.length - 30) : ""));
        }
    }

    return {
        summary, lines, next: last < found.total ? (args.page || 1) + 1 : undefined
    };
}

interface IFileTokens {
    tokens: IRslToken[];
    lineStarts: number[];
}

/**
 * Где найдено: в комментарии, в строке (там же SQL и печать `[ … ]`) или в
 * самом коде. Совпадений в строке бывает несколько: код важнее строки, а
 * строка — комментария.
 */
function placeKind(
    known: Map<string, IFileTokens | undefined>,
    hit: IRslTextHit
): string {
    if (!known.has(hit.file)) {
        known.set(hit.file, tokensOf(hit.file));
    }

    const file = known.get(hit.file);

    if (!file) {
        return "";
    }

    const kinds = new Set(hit.places.map(place => {
        const offset = file.lineStarts[hit.line - 1] + place;
        const token = file.tokens[
            lowerBoundTokenIndex(file.tokens, offset + 1) - 1
        ];

        return !token || token.end <= offset ? "code" : token.kind;
    }));

    return kinds.size === 1 && kinds.has("comment")
        ? "комментарий  "
        : [...kinds].every(kind =>
            kind === "comment" || kind === "string" || kind === "square")
            ? "строка  "
            : "код  ";
}

function tokensOf(file: string): IFileTokens | undefined {
    try {
        const source = decodeRslSourceText(fs.readFileSync(file));

        return {
            tokens: lexRsl(source).tokens,
            lineStarts: [0, ...[...source.matchAll(/\r\n|\r|\n/gu)]
                .map(({ index, 0: { length } }) => index + length)]
        };
    } catch (_error) {
        return undefined;
    }
}

/**
 * Макрос, в теле которого стоит строка (с нуля): как у refs, по полному
 * разбору файла. У записи индекса конец объявления не хранится.
 */
export function enclosingMacro(
    cache: Map<string, Array<{ start: number; end: number; path: string }>>,
    file: string,
    line: number
): string | undefined {
    let macros = cache.get(file);

    if (!macros) {
        const full = readFullDeclarations(file);
        const source = full?.source || "";
        /* Смещение -> строка: у компактных объявлений надёжны только смещения. */
        const starts = [0];

        for (let at = source.indexOf("\n"); at >= 0; at = source.indexOf("\n", at + 1)) {
            starts.push(at + 1);
        }

        const lineOf = (offset: number): number => {
            let low = 0;
            let high = starts.length - 1;

            while (low < high) {
                const middle = (low + high + 1) >> 1;

                if (starts[middle] <= offset) {
                    low = middle;
                } else {
                    high = middle - 1;
                }
            }

            return low;
        };

        macros = flatten(full?.declarations || [])
            .filter(item => item.declaration.kind === "macro")
            .map(item => ({
                start: lineOf(item.declaration.start),
                end: lineOf(Math.max(item.declaration.start, item.declaration.end - 1)),
                path: item.path
            }));
        cache.set(file, macros);
    }

    /* Последний объемлющий в порядке обхода — самый вложенный. */
    return macros.filter(item => item.start <= line && line <= item.end).pop()?.path;
}
