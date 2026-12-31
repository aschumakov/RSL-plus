import * as fs from "fs";
import * as path from "path";

import { rslFileHeader } from "../../analysis/fileHeader";
import type {
    IRslDeclarationDescriptor
} from "../../analysis/declarationExtractor";
import { isRslOwner, splitRslDottedName } from "../../analysis/declarationPath";
import { addToGroup } from "../../core/groups";
import { canonicalPath } from "../../core/identity/filePath";
import { decodeRslSourceText } from "../../core/textDecoding";
import { normalizeIdentifier } from "../../parsing/lexer";
import { RSL_CHECK_EXIT } from "../cliOutput";
import {
    accessText,
    declarationLine,
    findDefinitions,
    type IUnusedLibraryAnswer,
    searchedScope,
    selectDeclarations
} from "../declarations";
import { type IFoundDeclaration, visibleFiles } from "../foundDeclarations";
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
    const where = searchedScope(args, catalog) + (unused?.searched || "");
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
    const matches = selectDeclarations(args, catalog, ({ declaration, container }) =>
        normalizeIdentifier(declaration.name).includes(wanted) &&
        isRslOwner(container?.name, dotted) &&
        (!args.kind || declaration.kind === args.kind)
    ).map(item => {
        const at = normalizeIdentifier(item.declaration.name).indexOf(wanted);
        const whole = item.declaration.name.length === wanted.length;

        return {
            rank: (whole ? 0 : at === 0 ? 1 : 2) +
                /* Скрытые и чужие — после видимых той же точности. */
                (item.hidden ? 0.5 : item.library ? 0.25 : 0),
            item
        };
    });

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
            "; " + searchedScope(args, catalog)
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

/**
 * Маска файлов, а не объявлений: в ней есть расширение или каталог.
 * `TDoc.*` — члены класса.
 */
const isFileMask = (mask: string): boolean =>
    /[\\/]|\.(?:mac|inc)$/iu.test(mask);

/** Файлы и объявления просят и одним запросом: `*Курс*|b15*.mac`. */
const maskParts = (mask: string): { files: string[]; names: string[] } => {
    const parts = mask.split("|").map(item => item.trim()).filter(item => item);

    return {
        files: parts.filter(isFileMask),
        names: parts.filter(item => !isFileMask(item))
    };
};

/** Только про файлы: состав всего проекта не нужен. */
export const asksOnlyFiles = (name: string): boolean =>
    isMask(name) && maskParts(name).names.length === 0;

/**
 * Подходит ли полное имя под одну из масок, без учёта регистра.
 *
 * Маска, в которой есть разделитель (`custom/b15*`, `TDoc.*`), сравнивается
 * с полным именем, остальные — с тем, что после разделителя. Решается для
 * каждой отдельно.
 */
function maskMatcher(
    masks: readonly string[],
    separator: "/" | "."
): (full: string) => boolean {
    const patterns = masks.map(mask => ({
        whole: mask.includes(separator),
        pattern: new RegExp("^" + mask
            .replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
            .replace(/\*+/gu, ".*") + "$", "iu")
    }));

    return full => patterns.some(({ whole, pattern }) => pattern.test(
        whole ? full : full.slice(full.lastIndexOf(separator) + 1)
    ));
}

/** Объявления и файлы проекта по маске. */
export function byMask(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    mask: string
): IQueryAnswer {
    const { files, names } = maskParts(mask);
    const answers = [
        ...names.length > 0 ? [declarationsByMask(args, catalog, names)] : [],
        ...files.length > 0 ? [filesByMask(args, catalog, files)] : []
    ];

    if (answers.length === 0) {
        throw new QueryError("пустая маска: " + mask);
    }

    return {
        summary: answers.flatMap(item => item.summary),
        lines: answers.flatMap(item => item.lines)
    };
}

/** Файлы, среди которых ищет маска: весь проект или видимые из --in. */
const maskFiles = (args: IRslQueryArguments, catalog: RslCliCatalog): string[] =>
    args.inFile
        ? visibleFiles(catalog, resolveFile(args.inFile, args, catalog))
        : catalog.files;

/** Файлы по маске (`b155*.mac`, `custom/b15*`) и о чём каждый. */
function filesByMask(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    masks: readonly string[]
): IQueryAnswer {
    /* Расширение можно не писать, но названное — это оно и есть. */
    const matches = maskMatcher(masks.flatMap(mask => {
        const slashed = mask.replace(/\\/gu, "/");

        return /\.(?:mac|inc|\*)$/iu.test(slashed)
            ? [slashed] : [slashed + ".mac", slashed + ".inc"];
    }), "/");
    const found = maskFiles(args, catalog)
        .map(file => ({ file, relative: catalog.relative(file) }))
        .filter(({ relative }) => matches(relative))
        .sort((left, right) => left.relative.localeCompare(right.relative));
    const shown = found.slice(0, MASK_LIMIT);

    return {
        summary: [
            (args.inFile ? "файлы из Import " : "файлы проекта ") +
            "«" + masks.join("|") + "»: " + found.length +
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
 * Объявления по маске имени: файл — одна строка с именами.
 *
 * Поиск текста на такой вопрос отвечает сотнями сообщений и комментариев, а
 * имена процедур показывают, где само дело сделано. Файлы с подходящим
 * именем названы тоже: у `ret_conv_scroll.mac` процедуры зовутся иначе.
 */
function declarationsByMask(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    masks: readonly string[]
): IQueryAnswer {
    const fullName = ({ declaration, container }: IFoundDeclaration): string =>
        (container?.name ? container.name + "." : "") + declaration.name;
    const matches = maskMatcher(masks, ".");
    const found = selectDeclarations(args, catalog, item => (args.kind
        ? item.declaration.kind === args.kind
        : item.declaration.kind !== "variable") && matches(fullName(item)));
    const isNamed = maskMatcher(masks, "/");
    const named = maskFiles(args, catalog)
        .filter(file => isNamed(path.parse(file).name))
        .map(file => catalog.relative(file))
        .sort((left, right) => left.localeCompare(right));
    const files = new Map<string, IFoundDeclaration[]>();

    for (const item of found) {
        addToGroup(files, item.file, item);
    }

    const rows = [...files].map(([file, items]) => ({
        relative: catalog.relative(file),
        library: items[0].library !== undefined,
        names: items
            .sort((left, right) =>
                left.declaration.startLine - right.declaration.startLine)
            .map(item => fullName(item) + ":" +
                [item.declaration.startLine + 1, accessText(item)]
                    .filter(part => part).join(" "))
    })).sort((left, right) =>
        Number(left.library) - Number(right.library) ||
        left.relative.localeCompare(right.relative));
    const shown = rows.slice(0, MASK_LIMIT);

    return {
        summary: [
            (args.kind === "variable"
                ? "переменные"
                : args.kind === "class" ? "классы" : "процедуры, методы и классы") +
            " «" + masks.join("|") + "»: " + found.length +
            " в файлах: " + rows.length +
            (shown.length < rows.length
                ? ", показано файлов " + shown.length + " — уточните маску"
                : "") +
            "; " + searchedScope(args, catalog) + "; после имени — строка",
            ...named.length > 0
                ? ["файлов с таким именем " + named.length + ": " +
                    named.slice(0, NAMED_LIMIT).join(", ") +
                    (named.length > NAMED_LIMIT
                        ? " и ещё " + (named.length - NAMED_LIMIT) : "")]
                : []
        ],
        lines: shown.map(({ relative, names, library }) => ({
            file: "", line: 0,
            text: relative + "  " + names.join(", ") +
                (library ? "  (библиотека)" : "")
        }))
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
