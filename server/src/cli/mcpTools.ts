import * as fs from "fs";
import * as path from "path";

import type { IRslDeclarationDescriptor } from "../analysis/declarationExtractor";
import {
    createRslMacFile,
    editRslMacFile,
    loadRslMacFile,
    type IRslMacFile
} from "../core/macFile";
import { runRslCheck } from "./checkCommand";
import { readFullDeclarations } from "./projectCatalog";
import { RslQuerySession } from "./queryCommands";

/**
 * Инструменты MCP: четыре действия вместо команд со своими ключами.
 *
 * Модель видит только имена, описания и схемы, поэтому всё, что ей надо
 * знать, сказано здесь, а лишнего нет: описания входят в каждый запрос.
 */

/** Дальше ответ обрезается по строкам, с подсказкой, как получить остальное. */
const ANSWER_LIMIT = 16_000;
/** Файл длиннее показывается составом, если не попросили конкретное место. */
const WHOLE_FILE_LINES = 300;

const FILE = {
    type: "string",
    description: "Путь от корня проекта или имя модуля"
};

export const RSL_MCP_TOOLS = [
    {
        name: "rsl_find",
        description:
            "Где объявлен макрос, класс, метод, константа или переменная RSL " +
            "(файлы .mac): файл, строка, параметры. Ищет во всём проекте, " +
            "включая private; нет точного имени — покажет похожие. " +
            "Ответ полон, grep не нужен.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Имя, регистр не важен" },
                body: { type: "boolean", description: "Вернуть и текст объявления" },
                visible_from: {
                    type: "string",
                    description: "Файл: какое из одноимённых видно из него через Import"
                },
                hierarchy: {
                    type: "boolean",
                    description: "Для класса: предки и наследники"
                }
            },
            required: ["name"]
        },
        annotations: { title: "RSL: найти объявление", readOnlyHint: true }
    },
    {
        name: "rsl_usages",
        description:
            "Кто вызывает макрос или использует имя RSL (и через " +
            "ExecMacroFile); для имени файла «X.mac» — кто его импортирует. " +
            "Комментарии и строки не считаются, одноимённые не смешиваются. " +
            "Первые строки — полный счёт.",
        inputSchema: {
            type: "object",
            properties: {
                name: { type: "string", description: "Имя или файл X.mac" },
                declared_in: {
                    type: "string",
                    description: "Файл объявления, если одноимённых несколько"
                },
                folder: {
                    type: "string",
                    description: "Показать только этот каталог, например loans/crd"
                },
                count_only: { type: "boolean", description: "Только счёт" }
            },
            required: ["name"]
        },
        annotations: { title: "RSL: кто использует", readOnlyHint: true }
    },
    {
        name: "rsl_file",
        description:
            "Прочитать файл .mac в верной кодировке (CP866, UTF-8, UTF-16): " +
            "весь, одну процедуру (macro) или строки from–to. Длинный файл без " +
            "уточнения вернёт свой состав. view: outline — состав, imports — " +
            "прямые Import, import_tree — всё дерево Import, check — ошибки " +
            "и предупреждения анализатора.",
        inputSchema: {
            type: "object",
            properties: {
                file: FILE,
                macro: {
                    type: "string",
                    description: "Имя процедуры или Класс.Метод"
                },
                from: { type: "integer", minimum: 1 },
                to: { type: "integer", minimum: 1 },
                view: {
                    type: "string",
                    enum: ["text", "outline", "imports", "import_tree", "check"]
                }
            },
            required: ["file"]
        },
        annotations: { title: "RSL: прочитать файл", readOnlyHint: true }
    },
    {
        name: "rsl_edit",
        description:
            "Заменить текст в файле .mac, сохранив кодировку и концы строк " +
            "(обычные инструменты правки портят CP866). old — точный текст " +
            "без номеров строк, ровно одно место в файле. Возвращает новые " +
            "строки и ошибки анализатора. Пустой old создаёт новый файл.",
        inputSchema: {
            type: "object",
            properties: {
                file: FILE,
                old: { type: "string", description: "Прежний текст" },
                new: { type: "string", description: "Новый текст" },
                count: {
                    type: "integer",
                    minimum: 1,
                    description: "Сколько мест заменить, если больше одного"
                }
            },
            required: ["file", "old", "new"]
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

export class RslMcpTools {
    private readonly session: RslQuerySession;

    constructor(contextRoot: string) {
        this.session = new RslQuerySession(contextRoot);
    }

    async call(name: string, args: ToolArguments): Promise<string> {
        switch (name) {
            case "rsl_find":
                return limited(await this.find(args));
            case "rsl_usages":
                return limited(
                    await this.usages(args),
                    "сузьте folder или возьмите count_only"
                );
            case "rsl_file":
                return this.file(args);
            case "rsl_edit":
                return limited(await this.edit(args));
            default:
                throw new Error("неизвестный инструмент: " + name);
        }
    }

    private async find(args: ToolArguments): Promise<string[]> {
        const name = text(args, "name");
        const from = optionalText(args, "visible_from");

        if (args.hierarchy === true) {
            return this.session.query("hierarchy", name);
        }

        const found = await this.session.query("def", name, {
            body: args.body === true,
            inFile: from && await this.session.resolveFile(from)
        });

        /* Одна строка — только итог «не найдено»: имя могли помнить неточно. */
        return found.length > 1 || from
            ? found
            : [...found, ...await this.session.query("symbols", name)];
    }

    private async usages(args: ToolArguments): Promise<string[]> {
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
            count: args.count_only === true
        });
    }

    private async file(args: ToolArguments): Promise<string> {
        const file = await this.session.resolveFile(text(args, "file"));
        const view = optionalText(args, "view") || "text";

        switch (view) {
            case "outline":
                return limited(await this.session.query("outline", file));
            case "imports":
                return limited(await this.session.query("imports", file));
            case "import_tree":
                return limited(
                    await this.session.query("imports", file, { closure: true })
                );
            case "check":
                return limited(this.check(file));
            case "text":
                return this.read(file, args);
            default:
                throw new Error("неизвестный view: " + view);
        }
    }

    private async read(file: string, args: ToolArguments): Promise<string> {
        const loaded = loadRslMacFile(file);
        const lines = loaded.text.split(/\r?\n/u);
        const macro = optionalText(args, "macro");
        let from = optionalNumber(args, "from");
        let to = optionalNumber(args, "to");

        if (macro) {
            const found = findMacro(
                readFullDeclarations(file)?.declarations || [],
                macro
            );

            if (!found) {
                throw new Error(
                    "в " + this.relative(file) + " нет процедуры " + macro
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
            return limited([
                title + ". Файл длинный, вот его состав; текст — macro или from/to",
                ...await this.session.query("outline", file)
            ]);
        }

        const first = Math.max(1, from ?? 1);

        if (first > lines.length) {
            throw new Error("в файле строк: " + lines.length);
        }

        return limited(
            [title, ...numbered(lines, first, to ?? lines.length)],
            "продолжение — from/to"
        );
    }

    private async edit(args: ToolArguments): Promise<string[]> {
        const name = text(args, "file");
        const old = text(args, "old", true);
        const next = text(args, "new", true);
        const target = path.resolve(this.session.contextRoot, name);

        if (!old && !fs.existsSync(target)) {
            this.requireProjectFile(target);

            const created = createRslMacFile(target, next);

            return [
                "# создан " + this.relative(target) + ", " +
                    describeEncoding(created),
                ...this.errorsOf(target)
            ];
        }

        if (!old) {
            throw new Error("old пуст, а файл уже есть: укажите заменяемый текст");
        }

        const file = await this.session.resolveFile(name);

        this.requireProjectFile(file);

        const result = editRslMacFile(file, {
            old,
            new: next,
            count: optionalNumber(args, "count")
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
            ...this.errorsOf(file)
        ];
    }

    /** После правки важны только ошибки и итог. */
    private errorsOf(file: string): string[] {
        return this.check(file).filter(line =>
            /^ +\d+:\d+-\d+:\d+ E /u.test(line) || line.startsWith("Итого")
        );
    }

    private check(file: string): string[] {
        const answer: string[] = [];
        const problems: string[] = [];
        const code = runRslCheck(
            ["--context", this.session.contextRoot, file],
            this.session.contextRoot,
            {
                stdout: line => answer.push(line),
                stderr: line => problems.push(line)
            }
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
        return path.relative(this.session.contextRoot, file).replace(/\\/gu, "/");
    }
}

function describeEncoding(file: IRslMacFile): string {
    const name = { cp866: "CP866", utf8: "UTF-8 с BOM", utf16: "UTF-16" };

    return name[file.encoding] + " " + (file.eol === "\n" ? "LF" : "CRLF");
}

/** Процедура по имени или «Класс.Метод», на любой глубине. */
function findMacro(
    declarations: readonly IRslDeclarationDescriptor[],
    name: string
): IRslDeclarationDescriptor | undefined {
    const [last, owner] = name.toLowerCase().split(".").reverse();
    const visit = (
        items: readonly IRslDeclarationDescriptor[],
        parent: string
    ): IRslDeclarationDescriptor | undefined => {
        for (const item of items) {
            const own = item.name.toLowerCase();

            if (
                item.kind === "macro" && own === last &&
                (!owner || owner === parent)
            ) {
                return item;
            }

            const inner = visit(item.children, own);

            if (inner) {
                return inner;
            }
        }

        return undefined;
    };

    return visit(declarations, "");
}

function numbered(lines: readonly string[], from: number, to: number): string[] {
    const result: string[] = [];

    for (let at = from; at <= Math.min(to, lines.length); at++) {
        result.push(at + "\t" + lines[at - 1]);
    }

    return result;
}

/** Обрезка по строкам: начало ответа с итогом видно всегда. */
function limited(lines: readonly string[], hint = "уточните запрос"): string {
    let size = 0;

    for (let at = 0; at < lines.length; at++) {
        size += lines[at].length + 1;

        if (size > ANSWER_LIMIT) {
            return [
                ...lines.slice(0, at),
                /* Одна строка длиннее предела: список мест одного вызова. */
                lines[at].slice(0, ANSWER_LIMIT - size + lines[at].length + 1) + "…",
                "… показано строк " + (at + 1) + " из " + lines.length + ": " + hint
            ].join("\n");
        }
    }

    return lines.join("\n");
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
