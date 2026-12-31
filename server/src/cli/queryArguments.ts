import * as fs from "fs";
import * as path from "path";

import { canonicalPath } from "../core/identity/filePath";
import { filePathKey } from "../core/identity/uriKey";
import { isInsideRslRoot } from "../core/rslFiles";
import { isRslFileName } from "../language/moduleName";
import { readEditorLibraryPaths } from "../core/editorSettingsFile";
import { readRslProjectSettings } from "../config/projectSettingsFile";
import { RSL_CHECK_EXIT } from "./cliOutput";
import type { RslCliCatalog } from "../indexing/projectCatalog";

/**
 * Аргументы команд запросов: разбор, корень проекта, библиотеки, файлы.
 */

export const RSL_QUERY_USAGE = [
    "  rsl-plus def <имя> [--kind macro|class|var] [--in <файл>] [--body] [--links] [--tree N]",
    "  rsl-plus def \"*Курс*|*Валют*\" [--in <файл>]   имена по маске, строкой на файл",
    "  rsl-plus def \"<маска>*.mac\"   файлы и строка из шапки каждого",
    "  rsl-plus symbols <подстрока> [--in <файл>] [--limit N]",
    "  rsl-plus outline <файл.mac>",
    "  rsl-plus imports <файл.mac> [--closure] [--reverse]",
    "  rsl-plus hierarchy <Класс> [--up|--down]",
    "  rsl-plus refs <имя> [--in <файл>] [--count] [--impact]",
    "  rsl-plus unused <файл.mac>",
    "  rsl-plus changes [<ревизия git>]",
    "  rsl-plus text <текст> [--word] [--regex] [--folder <каталог>] [--limit N] [--page N]",
    "  rsl-plus table <таблица> [--column <колонка>] [--folder <каталог>] [--limit N] [--page N]",
    "  rsl-plus quality <файл.mac> [ещё файлы] [--macro <Имя или Класс.Метод>] [--count] [--hide-strings]",
    "  rsl-plus index status|build|clean",
    "",
    "  Первая строка ответа, с «#», — итог: сколько найдено и где искали",
    "  (при --format jsonl она идёт в stderr).",
    "",
    "  Общие параметры: --context <корень проекта> (по умолчанию — ближайший",
    "  каталог с rsl-plus.json, иначе корень git, иначе текущий);",
    "  --format text|jsonl; --library <каталог>; --index-dir <каталог>."
];

export interface IRslQueryArguments {
    command: string;
    positional: string[];
    contextRoot: string;
    /** Корень назван явно: относительные пути — сначала от него. */
    fromRoot?: boolean;
    format: "text" | "jsonl";
    libraryPaths: string[];
    indexDirectory?: string;
    kind?: "macro" | "class" | "variable";
    inFile?: string;
    closure: boolean;
    reverse: boolean;
    up: boolean;
    down: boolean;
    limit: number;
    body: boolean;
    count: boolean;
    /**
     * Больше стольких мест — только счёт с разбивкой по каталогам.
     *
     * Для агента: ответ MCP всё равно обрезается на 16 000 символов, а
     * список из тысяч мест требует прочитать каждый файл.
     */
    listLimit?: number;
    /** Показать ссылки только из этого каталога. */
    folder?: string;
    /** text, table: которая по счёту порция из limit мест, с единицы. */
    page?: number;
    /** table: только запросы, где есть это слово, — обычно колонка. */
    column?: string;
    /** text: только целым словом. */
    word?: boolean;
    /** text: искать регулярным выражением. */
    regex?: boolean;
    /** def --links: дерево вызовов вниз на столько уровней. */
    tree?: number;
    /** def: что объявление зовёт и кто зовёт его. */
    links?: boolean;
    /** refs: кого заденет правка, с вызовами через другие процедуры. */
    impact?: boolean;
    /** quality: без значений строк и комментариев. */
    hideStrings?: boolean;
    /** quality: только этот макрос или класс. */
    macro?: string;
}

export class QueryError extends Error {
    constructor(message: string, readonly code: number = RSL_CHECK_EXIT.badArguments) {
        super(message);
    }
}

/** Сколько мест показано на прежних страницах. */
export function skippedBefore(
    { page = 1, limit }: IRslQueryArguments,
    total?: number
): number {
    const skip = (page - 1) * limit;

    if (skip > 0 && total !== undefined && skip >= total) {
        throw new QueryError("страницы " + page + " нет: мест " + total);
    }

    return skip;
}

/** Связи процедур отвечает граф, а его нет: см. withRelations. */
export class GraphMissingError extends QueryError {}

export function parseArguments(
    command: string,
    argv: readonly string[],
    cwd: string
): IRslQueryArguments {
    const result: IRslQueryArguments = {
        command,
        positional: [],
        contextRoot: "",
        format: "text",
        libraryPaths: [],
        closure: false,
        reverse: false,
        up: false,
        down: false,
        limit: 50,
        body: false,
        count: false
    };
    let context: string | undefined;

    for (let at = 0; at < argv.length; at++) {
        const item = argv[at];
        const value = (): string => {
            const next = argv[++at];

            if (next === undefined) {
                throw new QueryError("после " + item + " нужно значение");
            }

            return next;
        };

        switch (item) {
            case "--context": context = value(); break;
            case "--format": {
                const format = value();

                if (format !== "text" && format !== "jsonl") {
                    throw new QueryError("--format: text или jsonl");
                }

                result.format = format;
                break;
            }
            case "--library": result.libraryPaths.push(path.resolve(cwd, value())); break;
            case "--index-dir": result.indexDirectory = path.resolve(cwd, value()); break;
            case "--kind": {
                const kind = value().toLowerCase();
                const map: Record<string, IRslQueryArguments["kind"]> = {
                    macro: "macro",
                    class: "class",
                    var: "variable",
                    variable: "variable"
                };

                if (!map[kind]) {
                    throw new QueryError("--kind: macro, class или var");
                }

                result.kind = map[kind];
                break;
            }
            case "--in": result.inFile = value(); break;
            case "--closure": result.closure = true; break;
            case "--reverse": result.reverse = true; break;
            case "--up": result.up = true; break;
            case "--down": result.down = true; break;
            case "--body": result.body = true; break;
            case "--count": result.count = true; break;
            case "--hide-strings": result.hideStrings = true; break;
            case "--links": result.links = true; break;
            case "--impact": result.impact = true; break;
            case "--word": result.word = true; break;
            case "--regex": result.regex = true; break;
            case "--tree": {
                const depth = Number(value());

                if (!Number.isInteger(depth) || depth < 1 || depth > 5) {
                    throw new QueryError("--tree: уровней от 1 до 5");
                }

                result.tree = depth;
                result.links = true;
                break;
            }
            case "--page": {
                const page = Number(value());

                if (!Number.isInteger(page) || page < 1) {
                    throw new QueryError("--page: целое от 1");
                }

                result.page = page;
                break;
            }
            case "--column": result.column = value(); break;
            case "--folder": result.folder = value(); break;
            case "--macro": result.macro = value(); break;
            case "--limit": {
                const limit = Number(value());

                if (!Number.isInteger(limit) || limit <= 0) {
                    throw new QueryError("--limit: целое больше нуля");
                }

                result.limit = limit;
                break;
            }
            default:
                if (item.startsWith("--")) {
                    throw new QueryError("неизвестный параметр " + item);
                }

                result.positional.push(item);
        }
    }

    result.fromRoot = context !== undefined;
    result.contextRoot = canonicalPath(
        context ? path.resolve(cwd, context) : findContextRoot(cwd)
    );

    if (!fs.existsSync(result.contextRoot)) {
        throw new QueryError("каталог проекта не найден: " + result.contextRoot);
    }

    /* Библиотеки проекта — раньше заданных параметром. */
    result.libraryPaths = [
        ...projectLibraryPaths(result.contextRoot),
        ...result.libraryPaths
    ];

    return result;
}

/**
 * Библиотеки проекта: из rsl-plus.json, а нет там — из настроек VS Code.
 *
 * Так агент и команды видят ту же поставку, что и редактор, и задавать её
 * второй раз не нужно. Явный rsl-plus.json сильнее: им проект фиксирует
 * библиотеки для всех, независимо от чьих-то личных настроек.
 */
export function projectLibraryPaths(root: string): string[] {
    const settings = readRslProjectSettings(
        path.join(root, "rsl-plus.json"),
        root
    );

    return settings?.libraryPaths ?? readEditorLibraryPaths(root) ?? [];
}

/** Ближайший каталог с rsl-plus.json, иначе корень git, иначе cwd. */
export function findContextRoot(cwd: string): string {
    let git: string | undefined;
    let current = path.resolve(cwd);

    for (;;) {
        if (fs.existsSync(path.join(current, "rsl-plus.json"))) {
            return current;
        }

        if (!git && fs.existsSync(path.join(current, ".git"))) {
            git = current;
        }

        const parent = path.dirname(current);

        if (parent === current) {
            return git || path.resolve(cwd);
        }

        current = parent;
    }
}

export function requireName(args: IRslQueryArguments, what: string): string {
    const name = args.positional[0];

    if (!name) {
        throw new QueryError("не задано " + what);
    }

    return name;
}

export function requireFile(args: IRslQueryArguments, catalog: RslCliCatalog): string {
    return requireFiles(args, catalog)[0];
}

export function requireFiles(
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): string[] {
    if (args.positional.length === 0) {
        throw new QueryError("не задан файл");
    }

    return args.positional.map(name => resolveFile(name, args, catalog));
}

/**
 * Файл по пути или по имени модуля.
 *
 * С --context путь — только от корня проекта, как у check: иначе одни и те
 * же аргументы называли бы разным командам разные файлы. Без него привычнее
 * путь от текущего каталога.
 */
export function resolveFile(
    name: string,
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): string {
    const inProject = canonicalPath(args.contextRoot, name);

    for (const candidate of args.fromRoot
        ? [inProject]
        : [canonicalPath(name), inProject]
    ) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }

    return moduleFile(name, catalog);
}

/** Часть проекта, названная в folder: каталог или один файл. */
export interface IRslFolderScope {
    /** Как назвать её в ответе. */
    title: string;
    /** Путь — от корня проекта, как у RslCliCatalog.relative. */
    includes(relative: string): boolean;
    /** Файлы каталога, если он не в проекте, а в библиотеке. */
    files?: string[];
}

/** Какие файлы просматривать: названная часть или весь проект. */
export function scopeFiles(
    inside: IRslFolderScope | undefined,
    catalog: RslCliCatalog
): string[] {
    return inside
        ? inside.files || catalog.files.filter(file =>
            inside.includes(catalog.relative(file)))
        : catalog.files;
}

/** Каталога, которого нет, быть не может: «0 совпадений» был бы неправдой. */
export function folderScope(
    folder: string | undefined,
    catalog: RslCliCatalog
): IRslFolderScope | undefined {
    if (!folder) {
        return undefined;
    }

    const library = libraryScope(folder, catalog);

    if (library) {
        return library;
    }

    if (isRslFileName(folder)) {
        const file = catalog.relative(moduleFile(
            catalog.relative(canonicalPath(catalog.contextRoot, folder)), catalog
        ));

        return {
            title: "в файле " + file,
            includes: relative => relative === file
        };
    }

    const title = folder.replace(/\\/gu, "/").replace(/^\.?\/+|\/+$/gu, "") + "/";
    const prefix = title.toLowerCase();
    const includes = (relative: string): boolean =>
        relative.toLowerCase().startsWith(prefix);

    if (!catalog.files.some(file => includes(catalog.relative(file)))) {
        throw new QueryError("в проекте нет каталога с файлами .mac и .inc: " + folder);
    }

    return { title: "в каталоге " + title, includes };
}

/** Каталог или файл библиотеки, названный полным путём. */
function libraryScope(
    folder: string,
    catalog: RslCliCatalog
): IRslFolderScope | undefined {
    const wanted = canonicalPath(catalog.contextRoot, folder);

    if (
        !path.isAbsolute(folder) || isInsideRslRoot(catalog.contextRoot, wanted)
    ) {
        return undefined;
    }

    const files = catalog.libraryFiles().filter(file =>
        filePathKey(file) === filePathKey(wanted) || isInsideRslRoot(wanted, file));

    return files.length === 0 ? undefined : {
        title: "в библиотеке " + catalog.relative(wanted),
        includes: () => false,
        files
    };
}

/**
 * Файл проекта по имени модуля.
 *
 * Папка в имени — часть вопроса: на `missing/main.mac` отвечать файлом
 * `other/main.mac` нельзя, отчёт был бы о другом макросе. Но начало пути
 * писать не обязаны: `crd/plan.mac` — это `loans/crd/plan.mac`.
 *
 * Обе косые черты разделяют папки в любой системе: `path` на Linux обратную
 * считает частью имени, а в командах и ответах её пишут по привычке.
 */
export function moduleFile(name: string, catalog: RslCliCatalog): string {
    const wanted = path.posix.normalize(name.replace(/\\/gu, "/"))
        .toLowerCase();
    const named = catalog.resolveModule(path.posix.basename(wanted));
    const modules = path.posix.dirname(wanted) === "."
        ? named
        : named.filter(file => file.replace(/\\/gu, "/").toLowerCase().endsWith(
            "/" + (isRslFileName(wanted) ? wanted : wanted + ".mac")
        ));

    if (modules.length === 1) {
        return modules[0];
    }

    if (modules.length > 1) {
        throw new QueryError(
            "имя файла неоднозначно, укажите путь: " +
            modules.map(file => catalog.relative(file)).join(", ")
        );
    }

    throw new QueryError(
        "файл не найден: " + name + (named.length > 0
            ? "; с таким именем есть " +
                named.map(file => catalog.relative(file)).join(", ")
            : ""),
        RSL_CHECK_EXIT.unreadableFile
    );
}
