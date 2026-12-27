import * as fs from "fs";
import * as path from "path";

import { cutBefore, HIDDEN_NUMBER, hideNumbers } from "../core/accountNumbers";
import { errorMessage } from "../core/errorText";
import { canonicalPath } from "../core/identity/filePath";
import { relativeRslPath } from "../core/rslFiles";
import { decodeRslSourceText } from "../core/textDecoding";
import type { IRslDeclarationDescriptor } from "../analysis/declarationExtractor";
import {
    createRslMacFile,
    editRslMacFile,
    loadRslMacFile,
    type IRslMacFile
} from "../core/macFile";
import { isRslOwner, splitRslDottedName } from "../analysis/declarationPath";
import { normalizeIdentifier } from "../parsing/lexer";
import { runRslCheck } from "./checkCommand";
import { flatten } from "./commands/definitions";
import { RslEditReview } from "./editReview";
import { readDeclarationsOf, readFullDeclarations } from "../indexing/projectCatalog";
import { hidesNumbers } from "./hiddenNumbers";
import { RslQuerySession } from "./querySession";

/**
 * Инструменты MCP: четыре действия вместо команд со своими ключами.
 *
 * Модель видит только имена, описания и схемы, поэтому всё, что ей надо
 * знать, сказано здесь, а лишнего нет: описания входят в каждый запрос.
 */

/** Длиннее ответ делится на страницы: page — следующая. */
const ANSWER_LIMIT = 16_000;
/** Столько найденных мест на странице: столько в неё и входит. */
const SEARCH_PAGE = 40;
/**
 * Больше стольких мест rsl_usages отвечает счётом по каталогам: список
 * всё равно не влезет в ANSWER_LIMIT, а собрать его — прочитать тысячи
 * файлов.
 */
const USAGES_LIST_LIMIT = 1000;
/** Файл длиннее показывается составом, если не попросили конкретное место. */
const WHOLE_FILE_LINES = 300;

const PAGE = { type: "integer", minimum: 1 };
const FILE = {
    type: "string",
    description: "Путь от корня или имя модуля (и из поставки)"
};

export const RSL_MCP_TOOLS = [
    {
        name: "rsl_find",
        description:
            "Где объявлено имя RSL (макрос, класс, метод, переменная в " +
            ".mac): место, параметры; в проекте, включая private, и в " +
            "библиотеках; нет точного — похожие. Единственный макрос — сразу " +
            "с текстом, кого зовёт и кто зовёт его. Имена платформы " +
            "(SubStr, RsdRecordset) — с подписью, членами и Import. Ответ полон, " +
            "grep не нужен. text вместо name — где есть текст (сообщение, SQL) " +
            "и в каком макросе. table — кто меняет и кто читает таблицу. " +
            "page — следующая часть ответа.",
        inputSchema: {
            type: "object",
            properties: {
                name: {
                    type: "string",
                    description: "Имя или Класс.Член"
                },
                text: {
                    type: "string",
                    description: "Текст; с table — колонка в её запросах"
                },
                table: { type: "string", description: "dparty_dbt" },
                word: { type: "boolean", description: "Целым словом" },
                regex: { type: "boolean", description: "text — выражение" },
                folder: {
                    type: "string",
                    description: "Каталог, файл; библиотека — полным путём"
                },
                body: {
                    type: "boolean",
                    description: "false — только место"
                },
                visible_from: {
                    type: "string",
                    description: "Файл: что видно из него"
                },
                hierarchy: {
                    type: "boolean",
                    description: "Предки, наследники"
                },
                tree: {
                    type: "integer",
                    minimum: 1,
                    maximum: 5,
                    description: "Дерево вызовов на N уровней"
                },
                page: PAGE
            }
        },
        annotations: { title: "RSL: найти объявление", readOnlyHint: true }
    },
    {
        name: "rsl_usages",
        description:
            "Кто вызывает макрос или использует имя RSL (и через " +
            "ExecMacroFile); для файла «X.mac» — кто его импортирует и запускает. " +
            "Одноимённые не смешиваются, первые строки — полный счёт. " +
            "impact — что сломает правка. " +
            "changed_since вместо name — что изменено в git, кого задело и " +
            "какие новые ошибки появились («проверь мои изменения»).",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Имя или файл X.mac" },
                declared_in: {
                    type: "string",
                    description: "Файл объявления"
                },
                folder: { type: "string", description: "Только этот каталог, файл" },
                count_only: { type: "boolean", description: "Только счёт" },
                impact: {
                    type: "boolean",
                    description: "Прямые и косвенные вызовы"
                },
                changed_since: {
                    type: "string",
                    description: "HEAD, origin/master"
                },
                page: PAGE
            }
        },
        annotations: { title: "RSL: кто использует", readOnlyHint: true }
    },
    {
        name: "rsl_file",
        description:
            "Прочитать файл .mac в верной кодировке (CP866, UTF-8, UTF-16): " +
            "весь, одну процедуру (macro) или строки from–to. Длинный файл " +
            "вернёт свой состав. view: outline — состав, imports — прямые " +
            "Import, import_tree — всё дерево, check — сообщения " +
            "проверок, quality — дефекты и что упростить, unused — " +
            "процедуры, которые никто не вызывает.",
        inputSchema: {
            type: "object",
            properties: {
                file: FILE,
                macro: {
                    type: "string",
                    description: "Имя, класс или Класс.Метод"
                },
                from: { type: "integer", minimum: 1 },
                to: { type: "integer", minimum: 1 },
                view: {
                    type: "string",
                    enum: [
                        "text", "outline", "imports", "import_tree", "check",
                        "quality", "unused"
                    ]
                },
                page: PAGE
            },
            required: ["file"]
        },
        annotations: { title: "RSL: прочитать файл", readOnlyHint: true }
    },
    {
        name: "rsl_edit",
        description:
            "Заменить текст в .mac, сохранив кодировку и концы строк " +
            "(обычные правки портят CP866). old — точный текст без номеров " +
            "строк, ровно одно место; или macro вместо old — процедура " +
            "целиком. В ответе новые строки, внесённые ошибки, вызовы со " +
            "старыми параметрами: отдельно не проверяйте. " +
            "Без old и macro создаёт файл.",
        inputSchema: {
            type: "object",
            properties: {
                file: FILE,
                old: { type: "string", description: "Прежний текст" },
                macro: {
                    type: "string",
                    description: "Имя или Класс.Метод; new — от Macro до End"
                },
                new: { type: "string", description: "Новый текст" },
                count: {
                    type: "integer",
                    minimum: 1,
                    description: "Сколько мест заменить"
                }
            },
            required: ["file", "new"]
        },
        annotations: {
            title: "RSL: править файл",
            readOnlyHint: false,
            destructiveHint: true,
            openWorldHint: false
        }
    }
] as const;

type ToolArguments = Record<string, unknown>;

/** Весь ответ и какую его страницу показать. */
interface IToolAnswer {
    lines: string[];
    page: number;
    /** Чем ещё сократить ответ, кроме page. */
    hint?: string;
}

export class RslMcpTools {
    private readonly session: RslQuerySession;
    private readonly review: RslEditReview;

    constructor(contextRoot: string) {
        this.session = new RslQuerySession(contextRoot);
        this.review = new RslEditReview(this.session);
    }

    /** Прогрев: см. RslQuerySession.warm. */
    warm(stage: "catalog" | "references"): Promise<void> {
        return this.session.warm(stage);
    }

    async call(name: string, args: ToolArguments): Promise<string> {
        /*
         * Номера скрываются до деления на страницы, и в отказе тоже: он
         * повторяет имя или текст из запроса.
         */
        const shown = hidesNumbers(this.session.contextRoot)
            ? hideNumbers
            : (text: string): string => text;

        try {
            const { lines, page, hint } = await this.answer(name, args);

            return name === "rsl_edit"
                ? firstPage(lines.map(shown))
                : pageOf(lines.map(shown), page, hint);
        } catch (error) {
            throw new Error(shown(errorMessage(error)));
        }
    }

    private async answer(name: string, args: ToolArguments): Promise<IToolAnswer> {
        const page = optionalNumber(args, "page") || 1;

        switch (name) {
            case "rsl_find": {
                const found = this.session.reading(() =>
                    this.search(args, page) || this.find(args));

                return {
                    lines: await found,
                    page: isSearch(args) ? 1 : page,
                    hint: "сузьте folder"
                };
            }
            case "rsl_usages":
                return {
                    lines: await this.session.reading(() => this.usages(args)),
                    page,
                    hint: "сузьте folder или возьмите count_only"
                };
            case "rsl_file":
                return this.session.reading(() => this.file(args, page));
            case "rsl_edit":
                /* Повтор вызова ради страницы сделал бы правку второй раз. */
                if (page > 1) {
                    throw new Error(
                        "у rsl_edit нет page: повтор снова изменил бы файл. " +
                        "Файл не изменён"
                    );
                }

                return { lines: await this.edit(args), page };
            default:
                throw new Error("неизвестный инструмент: " + name);
        }
    }

    /**
     * Поиск текста и таблицы: страницу набирает сама команда — собрать все
     * места ради первых сорока значит разобрать сотни файлов.
     */
    private search(
        args: ToolArguments,
        page: number
    ): Promise<string[]> | undefined {
        if (!isSearch(args)) {
            return undefined;
        }

        const words = optionalText(args, "text");
        const table = optionalText(args, "table");

        return this.session.query(table ? "table" : "text", table || words || "", {
            word: args.word === true,
            regex: args.regex === true,
            folder: optionalText(args, "folder"),
            column: table && words,
            limit: SEARCH_PAGE,
            page
        });
    }

    private async find(args: ToolArguments): Promise<string[]> {
        const name = text(args, "name");
        const from = optionalText(args, "visible_from");

        if (args.hierarchy === true) {
            return this.session.query("hierarchy", name);
        }

        const inFile = from && await this.session.resolveFile(from);
        const depth = optionalNumber(args, "tree");

        if (depth !== undefined) {
            if (!Number.isInteger(depth) || depth < 1 || depth > 5) {
                throw new Error("tree: уровней от 1 до 5");
            }

            return this.session.query("def", name, {
                inFile, body: true, links: true, tree: depth
            });
        }

        const full = { inFile, body: true, links: true };
        let found = await this.session.query(
            "def", name, args.body === true ? full : { inFile }
        );

        /*
         * Единственный макрос или единственный видимый среди чужих private:
         * следующим вопросом всё равно был бы его текст.
         */
        if (
            args.body === undefined &&
            /^\S+:\d+ {2}(?:private |local )?macro /u.test(found[1] || "") &&
            found.slice(2).every(line =>
                /^\S+:\d+ {2}(?:private|local) /u.test(line))
        ) {
            found = await this.session.query("def", name, full);
        }

        /* Одна строка — только итог «не найдено»: имя могли помнить неточно. */
        return found.length > 1 || from
            ? found
            : [
                ...found,
                ...await this.moduleHint(name),
                ...await this.session.query("symbols", name)
            ];
    }

    /**
     * Имя — это файл модуля, а не объявление: `likepy` или `likepy.mac`.
     *
     * Агент на «что может likepy.mac» спрашивает rsl_find, получает «не
     * найдено» и сдаётся, хотя файл лежит в библиотеке поставки. Где он и
     * чем его открыть — сказать прямо.
     */
    private async moduleHint(name: string): Promise<string[]> {
        if (!/^[\w\u0400-\u04FF./\\-]+$/u.test(name)) {
            return [];
        }

        try {
            const file = await this.session.resolveFile(
                /\.mac$/iu.test(name) ? name : name + ".mac"
            );

            return [
                "# это имя файла модуля: " + file.split(path.sep).join("/") +
                " — состав покажет rsl_file с view: \"outline\""
            ];
        } catch (_error) {
            return [];
        }
    }

    private async usages(args: ToolArguments): Promise<string[]> {
        const revision = optionalText(args, "changed_since");

        if (revision) {
            return this.session.query("changes", revision);
        }

        const name = text(args, "name");

        if (/\.mac$/iu.test(name)) {
            return this.session.query(
                "imports",
                await this.session.resolveFile(name),
                { reverse: true, count: args.count_only === true }
            );
        }

        const declared = optionalText(args, "declared_in");

        return this.session.query("refs", name, {
            inFile: declared && await this.session.resolveFile(declared),
            folder: optionalText(args, "folder"),
            count: args.count_only === true,
            impact: args.impact === true,
            listLimit: USAGES_LIST_LIMIT
        });
    }

    private async file(args: ToolArguments, page: number): Promise<IToolAnswer> {
        const file = await this.session.resolveFile(text(args, "file"));
        const view = optionalText(args, "view") || "text";
        const limited = (lines: string[], hint?: string): IToolAnswer =>
            ({ lines, page, hint });

        switch (view) {
            case "outline":
                return limited(await this.session.query("outline", file));
            case "unused":
                return limited(await this.session.query("unused", file));
            case "imports":
                return limited(await this.session.query("imports", file));
            case "import_tree":
                return limited(
                    await this.session.query("imports", file, { closure: true })
                );
            case "check":
                return limited(await this.check(file));
            case "quality":
                return limited(
                    await this.session.query("quality", file, {
                        macro: optionalText(args, "macro")
                    }),
                    "один макрос — macro"
                );
            case "text":
                return limited(await this.read(file, args), "другое место — from/to");
            default:
                throw new Error("неизвестный view: " + view);
        }
    }

    private async read(file: string, args: ToolArguments): Promise<string[]> {
        const loaded = loadRslMacFile(file);
        const lines = loaded.text.split(/\r?\n/u);
        const macro = optionalText(args, "macro");
        let from = optionalNumber(args, "from");
        let to = optionalNumber(args, "to");

        if (macro) {
            const found = findMacro(
                readFullDeclarations(file)?.declarations || [],
                macro,
                true
            );

            if (!found) {
                throw new Error(
                    "в " + this.relative(file) + " нет процедуры и класса " + macro
                );
            }

            /* startLine и endLine — строки имени, а нужна вся процедура. */
            const lineAt = (offset: number): number =>
                loaded.text.slice(0, offset).split("\n").length;

            from = lineAt(found.start);
            to = lineAt(found.end);
        }

        const title = "# " + this.relative(file) + ", строк " + lines.length +
            ", " + describeEncoding(loaded);

        if (from === undefined && to === undefined && lines.length > WHOLE_FILE_LINES) {
            return [
                title + ". Файл длинный, вот его состав; текст — macro или from/to",
                ...await this.session.query("outline", file)
            ];
        }

        const first = Math.max(1, from ?? 1);

        if (first > lines.length) {
            throw new Error("в файле строк: " + lines.length);
        }

        return [title, ...numbered(lines, first, to ?? lines.length)];
    }

    private async edit(args: ToolArguments): Promise<string[]> {
        const name = text(args, "file");
        const macro = optionalText(args, "macro");
        const old = args.old === undefined && !macro
            ? ""
            : macro ? "" : text(args, "old", true);
        const next = text(args, "new", true);

        /* Скрытый номер в правке стёр бы настоящий. */
        if ((old + next).includes(HIDDEN_NUMBER)) {
            throw new Error(
                "в тексте правки «" + HIDDEN_NUMBER + "»: настоящий номер из " +
                "файла не показан. Замените соседние строки без него. " +
                "Файл не изменён"
            );
        }

        const target = canonicalPath(this.session.contextRoot, name);

        if (!old && !macro && !fs.existsSync(target)) {
            this.requireProjectFile(target);

            const created = createRslMacFile(target, next);

            return [
                "# создан " + this.relative(target) + ", " +
                    describeEncoding(created),
                ...await this.review.lines(target, created.text)
            ];
        }

        if (!old && !macro) {
            throw new Error("old пуст, а файл уже есть: укажите заменяемый текст");
        }

        const file = await this.session.resolveFile(name);

        this.requireProjectFile(file);

        const result = editRslMacFile(file, {
            old,
            new: macro ? wholeMacro(next) : next,
            count: macro ? undefined : optionalNumber(args, "count"),
            place: macro
                ? source => macroPlace(source, macro, this.relative(file), next)
                : undefined
        });

        return [
            "# " + this.relative(file) + ": заменено " + result.replaced +
                ", " + describeEncoding(result.file) + " сохранена",
            /* Что получилось, с соседними строками: файл не перечитывать. */
            ...numbered(
                result.file.text.split(/\r?\n/u),
                Math.max(1, result.line - 1),
                result.line + Math.min(result.lines, 20)
            ),
            ...await this.review.lines(file, result.file.text, result.before)
        ];
    }

    private async check(file: string): Promise<string[]> {
        const answer: string[] = [];
        const problems: string[] = [];
        const code = runRslCheck(
            [
                "--context", this.session.contextRoot,
                /* Неверный путь в чьих-то настройках не отменяет проверку. */
                ...this.session.libraryPaths
                    .filter(item => isDirectory(item))
                    .flatMap(item => ["--library", item]),
                file
            ],
            this.session.contextRoot,
            {
                stdout: line => answer.push(line),
                stderr: line => problems.push(line)
            },
            /* Кто что подключает, спрашивают только об Import файла. */
            /\bimport\b/iu.test(decodeRslSourceText(fs.readFileSync(file)))
                ? await this.session.openedCatalog()
                : undefined
        );

        return code === 0
            ? answer
            : ["Итого: проверка не выполнена: " + problems.join("; ")];
    }

    /** Писать можно только .mac внутри проекта, в том числе через ссылки. */
    private requireProjectFile(file: string): void {
        const folder = path.dirname(file);

        if (!fs.existsSync(folder)) {
            throw new Error("нет каталога " + folder);
        }

        const real = fs.existsSync(file)
            ? fs.realpathSync(file)
            : path.join(fs.realpathSync(folder), path.basename(file));
        const relative = path.relative(
            fs.realpathSync(this.session.contextRoot),
            real
        );

        if (
            relative.startsWith("..") || path.isAbsolute(relative) ||
            !/\.mac$/iu.test(real)
        ) {
            throw new Error("править можно только .mac внутри проекта");
        }
    }

    private relative(file: string): string {
        return relativeRslPath(this.session.contextRoot, file);
    }
}

function describeEncoding(file: IRslMacFile): string {
    const name = { cp866: "CP866", utf8: "UTF-8 с BOM", utf16: "UTF-16" };

    return name[file.encoding] + " " + (file.eol === "\n" ? "LF" : "CRLF");
}

/** Новый текст процедуры: от её начала, без пустых краёв. */
function wholeMacro(value: string): string {
    const trimmed = value.trim();

    /* Обрывок вместо процедуры молча стёр бы остальное её тело. */
    if (
        !/^(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*(?:private\s+|local\s+)?macro\s/iu
            .test(trimmed) ||
        !/\bend\s*;?\s*(?:\/\/[^\n]*|\/\*[^]*?\*\/|\s)*$/iu.test(trimmed)
    ) {
        throw new Error(
            "с macro параметр new — процедура целиком, от Macro до End. " +
            "Файл не изменён"
        );
    }

    return trimmed;
}

/** Где в файле стоит процедура: с private перед ней и «;» после End. */
function macroPlace(
    source: string,
    name: string,
    file: string,
    next: string
): { start: number; end: number } {
    const found = findMacro(readDeclarationsOf(source)?.declarations || [], name);

    if (!found) {
        throw new Error("в " + file + " нет процедуры " + name + ". Файл не изменён");
    }

    const modifier = /(?:private|local)\s+$/iu
        .exec(source.slice(0, found.start));
    const semicolon = /^\s*;/u.exec(source.slice(found.end));
    /* Забытое в новом тексте private остаётся, как и «;» в файле. */
    const named = /^(?:\s|\/\/[^\n]*|\/\*[^]*?\*\/)*(?:private|local)\s/iu.test(next);
    const closed = /;\s*(?:(?:\/\/[^\n]*|\/\*[^]*?\*\/)\s*)?$/u.test(next.trim());

    /* Комментарий после End есть и в новом тексте: прежний заменяется. */
    const tail = /;?[^\S\n]*(?:\/\/|\/\*)[^\n]*$/u.test(next.trim().split("\n").pop() || "")
        ? /^[^\S\n]*(?:\/\/[^\r\n]*|\/\*[^\r\n]*\*\/)/u.exec(
            source.slice(found.end + (semicolon ? semicolon[0].length : 0))
        )
        : null;

    return {
        start: found.start - (modifier && named ? modifier[0].length : 0),
        end: found.end + (semicolon && closed ? semicolon[0].length : 0) +
            (tail && closed ? tail[0].length : 0)
    };
}

/** Процедура по имени или «Класс.Метод», на любой глубине; можно и класс. */
function findMacro(
    declarations: readonly IRslDeclarationDescriptor[],
    name: string,
    orClass = false
): IRslDeclarationDescriptor | undefined {
    const wanted = splitRslDottedName(name);

    return flatten(declarations).find(({ declaration, path: full }) =>
        (declaration.kind === "macro" ||
            orClass && declaration.kind === "class") &&
        normalizeIdentifier(declaration.name) === wanted.name &&
        isRslOwner(full.slice(0, -declaration.name.length - 1), wanted)
    )?.declaration;
}

function numbered(lines: readonly string[], from: number, to: number): string[] {
    const result: string[] = [];

    for (let at = from; at <= Math.min(to, lines.length); at++) {
        result.push(at + "\t" + lines[at - 1]);
    }

    return result;
}

/** Одна страница ответа: остальные получают тем же запросом с page. */
function pageOf(
    lines: readonly string[],
    page: number,
    hint?: string
): string {
    const pages = splitPages(lines);

    if (page > pages.length) {
        throw new Error("страниц в ответе: " + pages.length);
    }

    return [
        ...pages[page - 1],
        ...page < pages.length
            ? ["… страница " + page + " из " + pages.length +
                ", дальше — page: " + (page + 1) + (hint ? "; или " + hint : "")]
            : []
    ].join("\n");
}

/** Ответ на правку: по страницам его не спросишь, повтор — новая правка. */
function firstPage(lines: readonly string[]): string {
    const [first, ...rest] = splitPages(lines);

    return [
        ...first,
        ...rest.length > 0
            ? ["… ответ обрезан, а правка сделана — не повторяйте её; " +
                "остальное: rsl_file с view: \"check\", " +
                "rsl_usages с changed_since: \"HEAD\""]
            : []
    ].join("\n");
}

/** По строкам; строка длиннее страницы — список мест — делится по запятым. */
function splitPages(lines: readonly string[]): string[][] {
    const pages: string[][] = [[]];
    let size = 0;

    for (const line of lines) {
        for (const part of splitLine(line)) {
            if (size + part.length + 1 > ANSWER_LIMIT) {
                pages.push([]);
                size = 0;
            }

            pages[pages.length - 1].push(part);
            size += part.length + 1;
        }
    }

    return pages;
}

function splitLine(line: string): string[] {
    const parts: string[] = [];
    let rest = line;

    while (rest.length >= ANSWER_LIMIT) {
        const comma = rest.lastIndexOf(", ", ANSWER_LIMIT - 4);
        const end = comma > 0 ? comma + 2 : cutBefore(rest, ANSWER_LIMIT - 2);

        parts.push(rest.slice(0, end));
        rest = rest.slice(end);
    }

    return [...parts, rest];
}

/** Ищут текст или таблицу, а не объявление. */
function isSearch(args: ToolArguments): boolean {
    return args.name === undefined &&
        (optionalText(args, "table") ?? optionalText(args, "text")) !== undefined;
}

function text(args: ToolArguments, name: string, allowEmpty = false): string {
    const value = args[name];

    if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
        throw new Error("нужен параметр " + name + " (строка)");
    }

    return allowEmpty ? value : value.trim();
}

function optionalText(args: ToolArguments, name: string): string | undefined {
    return args[name] === undefined || args[name] === null || args[name] === ""
        ? undefined
        : text(args, name);
}

function optionalNumber(args: ToolArguments, name: string): number | undefined {
    const value = args[name];

    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
        throw new Error(name + " — целое число от 1");
    }

    return value;
}

function isDirectory(item: string): boolean {
    try {
        return fs.statSync(item).isDirectory();
    } catch (_error) {
        return false;
    }
}
