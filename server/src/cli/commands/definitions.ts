import * as fs from "fs";
import * as path from "path";

import { rslFileHeader } from "../../analysis/fileHeader";
import type {
    IRslDeclarationDescriptor
} from "../../analysis/declarationExtractor";
import { isRslOwner, splitRslDottedName } from "../../analysis/declarationPath";
import { canonicalPath } from "../../core/identity/filePath";
import { decodeRslSourceText } from "../../core/textDecoding";
import { normalizeIdentifier } from "../../parsing/lexer";
import { RSL_CHECK_EXIT } from "../cliOutput";
import {
    declarationLine,
    findDefinitions,
    type IUnusedLibraryAnswer,
    hiddenDeclarations,
    type IFoundDeclaration,
    publicDeclarations,
    searched
} from "../declarations";
import { readFullDeclarations, type RslCliCatalog } from "../../indexing/projectCatalog";
import {
    type IRslQueryArguments,
    QueryError,
    resolveFile
} from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";
import { type ReferenceSession, withRelations } from "../referenceSession";

/**
 * Команды def, symbols и outline.
 */

/** Сколько строк тела печатает def --body на одно объявление. */
const BODY_LIMIT = 80;
/**
 * Скольким одноимённым объявлениям def показывает текст и связи: у
 * CheckBackout рабочего проекта 17 private-копий, и их тексты заняли бы 34 КБ.
 */
const DETAILED_DECLARATIONS = 3;

export function definitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string,
    /** Поиск по всем библиотекам: когда в проекте и его Import имени нет. */
    unused?: IUnusedLibraryAnswer
): IQueryAnswer {
    const found = unused?.found || findDefinitions(args, catalog, name);
    const hidden = found.filter(item => item.hidden).length;
    const where = args.inFile
        ? "видно из " + catalog.relative(resolveFile(args.inFile, args, catalog)) +
            " (сам файл и его Import)"
        : searched(catalog, true) + ", включая private и вложенные" +
            (unused?.searched || "");
    /* Скрипту, который разбирает jsonl, нужны все. */
    const detailed = args.format === "jsonl"
        ? found.length
        : DETAILED_DECLARATIONS;

    return {
        summary: [
            name + ": " + (found.length === 0
                ? "не найдено"
                : "объявлений " + found.length +
                    (hidden > 0 ? ", из них не видны через Import: " + hidden : "")) +
            "; " + where +
            (args.body && found.length > detailed
                ? "; тексты — у первых " + detailed
                : "")
        ],
        lines: found.map((item, at) => ({
            ...declarationLine(catalog, item),
            body: args.body && at < detailed ? bodyOf(item) : undefined
        }))
    };
}

/** Текст объявления с номерами строк: чтобы не читать файл вторым шагом. */
function bodyOf(item: IFoundDeclaration): string[] {
    const full = readFullDeclarations(item.file);

    if (!full) {
        return [];
    }

    const all = flatten(full.declarations);
    const own = all.find(entry =>
        entry.declaration.selectionStart === item.declaration.selectionStart
    )?.declaration;
    const lines = full.source.split(/\r?\n/u);
    const first = item.declaration.startLine;
    const last = own
        ? full.source.slice(0, own.end).split(/\r?\n/u).length - 1
        : first;
    const shown = Math.min(last, first + BODY_LIMIT - 1);
    const result: string[] = [];

    for (let at = first; at <= shown; at++) {
        result.push((at + 1) + "\t" + lines[at]);
    }

    if (shown < last) {
        result.push("… ещё строк: " + (last - shown) + ", до " + (last + 1));
    }

    return result;
}

export interface INestedDeclaration {
    declaration: IRslDeclarationDescriptor;
    path: string;
}

/** Дерево объявлений списком; путь — `Класс.Метод`. */
export function flatten(
    declarations: readonly IRslDeclarationDescriptor[],
    prefix = ""
): INestedDeclaration[] {
    return declarations.flatMap(declaration => [
        { declaration, path: prefix + declaration.name },
        ...flatten(declaration.children, prefix + declaration.name + ".")
    ]);
}

export function symbols(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    query: string
): IQueryAnswer {
    const dotted = splitRslDottedName(query);
    const wanted = dotted.name;
    const matches: Array<{ rank: number; item: IFoundDeclaration }> = [];

    const project = new Set(catalog.files);

    for (const { file, record } of [
        ...catalog.allRecords(), ...catalog.libraryRecords()
    ]) {
        const own = project.has(file);

        for (const item of [
            ...publicDeclarations(file, record.declarations),
            ...(own ? hiddenDeclarations(file, record.details?.hidden) : [])
        ]) {
            const name = normalizeIdentifier(item.declaration.name);
            const at = name.indexOf(wanted);

            if (at < 0 || !isRslOwner(item.container?.name, dotted) ||
                (args.kind && item.declaration.kind !== args.kind)) {
                continue;
            }

            matches.push({
                rank: (name === wanted ? 0 : at === 0 ? 1 : 2) +
                    /* Скрытые и чужие — после видимых той же точности. */
                    (item.hidden ? 0.5 : own ? 0 : 0.25),
                item: own ? item : { ...item, library: "used" }
            });
        }
    }

    matches.sort((left, right) =>
        left.rank - right.rank ||
        left.item.declaration.name.localeCompare(right.item.declaration.name) ||
        left.item.file.localeCompare(right.item.file)
    );

    const shown = matches.slice(0, args.limit);

    return {
        summary: [
            "«" + query + "»: найдено " + matches.length +
            (shown.length < matches.length
                ? ", показано " + shown.length + " — уточните имя"
                : "") +
            "; " + searched(catalog, true) + ", включая private"
        ],
        lines: shown.map(({ item }) => declarationLine(catalog, item))
    };
}

/** Больше файлов по маске не показываем: шапку читают из каждого. */
const MASK_LIMIT = 300;
/** Столько файлов названо в ответе об объявлениях. */
const NAMED_LIMIT = 60;

/** `*` и `|` в имени RSL не бывает: это маска, `*Конверт*|*Валют*`. */
export const isMask = (name: string): boolean => /[*|]/u.test(name);

/** Маска файлов, а не объявлений: в ней есть расширение или каталог. */
export const isFileMask = (name: string): boolean =>
    isMask(name) && /[\\/]|\.(?:mac|inc|\*)(?:$|\|)/iu.test(name);

/** Любой из вариантов через `|`, без учёта регистра. */
const maskPattern = (mask: string, tail = ""): RegExp =>
    new RegExp("^(?:" + mask.split("|")
        .map(item => item.trim())
        .filter(item => item)
        .map(item => item
            .replace(/[.+?^${}()[\]\\]/gu, "\\$&")
            .replace(/\*+/gu, ".*"))
        .join("|") + ")" + tail + "$", "iu");

/** Файлы проекта по маске (`b155*.mac`, `custom/b15*`) и о чём каждый. */
export function filesByMask(
    catalog: RslCliCatalog,
    mask: string
): IQueryAnswer {
    const pattern = maskPattern(mask.replace(/\\/gu, "/"), "(?:\\.\\w+)?");
    const whole = /[\\/]/u.test(mask);
    const found = catalog.files.map(file => ({
        file, relative: catalog.relative(file)
    })).filter(({ relative }) => pattern.test(whole
        ? relative
        : relative.slice(relative.lastIndexOf("/") + 1)))
        .sort((left, right) => left.relative.localeCompare(right.relative));
    const shown = found.slice(0, MASK_LIMIT);

    return {
        summary: [
            "файлы проекта «" + mask + "»: " + found.length +
            (shown.length < found.length
                ? ", показано " + shown.length + " — уточните маску"
                : "") +
            (shown.length > 0 ? "; после имени — строка из шапки файла" : "")
        ],
        lines: shown.map(({ file, relative }) => ({
            file: relative, line: 1, text: headerText(file)
        }))
    };
}

/**
 * Объявления проекта по маске имени: файл — одна строка с именами.
 *
 * Поиск текста на такой вопрос отвечает сотнями сообщений и комментариев, а
 * имена процедур показывают, где само дело сделано. Файлы с подходящим
 * именем названы тоже: у `ret_conv_scroll.mac` процедуры зовутся иначе.
 */
export function declarationsByMask(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    mask: string
): IQueryAnswer {
    const pattern = maskPattern(mask);
    const named = catalog.files
        .filter(file => pattern.test(path.parse(file).name))
        .map(file => catalog.relative(file))
        .sort((left, right) => left.localeCompare(right));
    const files: Array<{ relative: string; names: string[] }> = [];
    let total = 0;

    for (const { file, record } of catalog.allRecords()) {
        const names = [
            ...publicDeclarations(file, record.declarations),
            ...hiddenDeclarations(file, record.details?.hidden)
        ].filter(({ declaration }) => (args.kind
            ? declaration.kind === args.kind
            : declaration.kind === "macro" || declaration.kind === "class") &&
            pattern.test(declaration.name))
            .sort((left, right) =>
                left.declaration.startLine - right.declaration.startLine)
            .map(({ declaration, container }) =>
                (container?.name ? container.name + "." : "") +
                declaration.name + ":" + (declaration.startLine + 1));

        if (names.length > 0) {
            total += names.length;
            files.push({ relative: catalog.relative(file), names });
        }
    }

    files.sort((left, right) => left.relative.localeCompare(right.relative));

    const shown = files.slice(0, MASK_LIMIT);

    return {
        summary: [
            (args.kind === "variable"
                ? "переменные"
                : args.kind === "class" ? "классы" : "процедуры, методы и классы") +
            " «" + mask + "»: " + total + " в файлах: " + files.length +
            (shown.length < files.length
                ? ", показано файлов " + shown.length + " — уточните маску"
                : "") +
            "; " + searched(catalog) + ", включая private; после имени — строка",
            ...named.length > 0
                ? ["файлов с таким именем " + named.length + ": " +
                    named.slice(0, NAMED_LIMIT).join(", ") +
                    (named.length > NAMED_LIMIT
                        ? " и ещё " + (named.length - NAMED_LIMIT) : "")]
                : []
        ],
        lines: shown.map(({ relative, names }) =>
            ({ file: "", line: 0, text: relative + "  " + names.join(", ") }))
    };
}

function headerText(file: string): string {
    try {
        return rslFileHeader(
            decodeRslSourceText(fs.readFileSync(file))
        )?.text || "";
    } catch (_error) {
        return "";
    }
}

export function outline(catalog: RslCliCatalog, file: string): IQueryAnswer {
    const full = readFullDeclarations(file);

    if (!full) {
        throw new QueryError("файл не прочитан: " + file, RSL_CHECK_EXIT.unreadableFile);
    }

    const lines: IQueryLine[] = [];
    const walk = (
        declarations: readonly IRslDeclarationDescriptor[],
        depth: number,
        container?: IRslDeclarationDescriptor
    ): void => {
        for (const declaration of declarations) {
            lines.push({
                ...declarationLine(catalog, {
                    file,
                    declaration,
                    /* Владелец — только класс: у вложенного в Macro своего имени мало. */
                    container: container?.kind === "class" ? container : undefined
                }),
                depth
            });
            walk(declaration.children, depth + 1, declaration);
        }
    };

    walk(full.declarations, 0);

    const header = rslFileHeader(full.source);

    return {
        summary: [
            catalog.relative(file) + ": строк " +
            full.source.split(/\r?\n/u).length + ", объявлений " + lines.length,
            ...header ? ["шапка: " + header.text] : []
        ],
        lines
    };
}

/** def --links: к каждому объявлению — его связи; первым трём, чтобы не шуметь. */
export async function withLinks(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    found: IQueryAnswer,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    if (!found.lines.some(line => line.kind !== "variable")) {
        return found;
    }

    return withRelations(args, catalog, session, async relations => {
        for (const line of found.lines.slice(0, DETAILED_DECLARATIONS)) {
            if (line.offset !== undefined && line.kind !== "variable") {
                /* У файла библиотеки путь в ответе полный. */
                const file = canonicalPath(catalog.contextRoot, line.file);

                line.body = [
                    ...(line.body || []),
                    ...(args.tree
                        ? relations.tree(file, line.offset, args.tree)
                        : relations.around(file, line.offset))
                ];
            }
        }

        return found;
    });
}
