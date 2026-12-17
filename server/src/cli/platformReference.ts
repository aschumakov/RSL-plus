import * as fs from "fs";
import * as path from "path";

import {
    RSL_STANDARD_LIBRARY,
    type IRslBuiltinDefinition
} from "../builtins/standardLibraryData";
import { resolveExtensionFile } from "../paths";

/**
 * Справка по платформе для агента: стандартная библиотека RSL и 73 модуля
 * поставки (rsd, BankInter, CommonInter…).
 *
 * В проекте этих имён нет — они в самой платформе, — и rsl_find на
 * `RsdRecordset` или `SubStr` отвечал «не найдено». Агент шёл гадать по
 * чужим вызовам. Редактор же всё это знает: подсказки, Hover и проверки
 * берут те же данные. Здесь они печатаются одним ответом — подпись,
 * описание, члены класса и Import, без которого имя не видно.
 */

interface IModuleMember {
    name: string;
    isMethod: boolean;
    signature?: string;
    typeName?: string;
    description: string;
}

interface IModuleBody {
    classes?: Array<{
        name: string;
        base?: string | string[];
        summary: string;
        members: IModuleMember[];
    }>;
    procedures?: Array<{ name: string; signature: string; description: string }>;
    constants?: Array<{ name: string; value: string; typeName?: string; description: string }>;
    variables?: Array<{ name: string; typeName?: string; description: string }>;
}

interface IModuleIndex {
    modules: Record<string, { file: string }>;
}

/** Членов класса в одном ответе: у самых больших их за сотню. */
const MEMBER_LIMIT = 60;

const lower = (value: string): string => value.toLowerCase();

const STANDARD = new Map<string, IRslBuiltinDefinition>(
    RSL_STANDARD_LIBRARY.map(item => [lower(item.name), item])
);

/* Виды CompletionItemKind: каталог хранит их числом. */
const KIND_WORD: Record<number, string> = {
    2: "метод",
    3: "процедура",
    6: "переменная",
    7: "класс",
    10: "свойство",
    21: "константа"
};

let platformDirectory: string | undefined | null = null;
let owners: Map<string, string[]> | undefined;
let index: Map<string, { name: string; file: string }> | undefined;
const bodies = new Map<string, IModuleBody | undefined>();

function directory(): string | undefined {
    if (platformDirectory === null) {
        try {
            const found = resolveExtensionFile("platform-modules");

            platformDirectory = fs.existsSync(path.join(found, "index.json"))
                ? found
                : undefined;
        } catch (_error) {
            platformDirectory = undefined;
        }
    }

    return platformDirectory;
}

function readJson<T>(file: string): T | undefined {
    try {
        return JSON.parse(fs.readFileSync(file, "utf8")) as T;
    } catch (_error) {
        return undefined;
    }
}

function loadIndex(): void {
    if (index) {
        return;
    }

    index = new Map();
    owners = new Map();

    const root = directory();

    if (!root) {
        return;
    }

    for (const [name, entry] of Object.entries(
        readJson<IModuleIndex>(path.join(root, "index.json"))?.modules || {}
    )) {
        index.set(lower(name), { name, file: entry.file });
    }

    for (const [name, modules] of Object.entries(
        readJson<{ symbols: Record<string, string[]> }>(
            path.join(root, "symbols.json")
        )?.symbols || {}
    )) {
        owners.set(lower(name), modules);
    }
}

function moduleBody(moduleName: string): { name: string; body: IModuleBody } | undefined {
    loadIndex();

    const entry = index?.get(lower(moduleName));
    const root = directory();

    if (!entry || !root) {
        return undefined;
    }

    if (!bodies.has(entry.name)) {
        bodies.set(entry.name, readJson<IModuleBody>(path.join(root, entry.file)));
    }

    const body = bodies.get(entry.name);

    return body ? { name: entry.name, body } : undefined;
}

function oneLine(text: string | undefined, width = 200): string {
    const flat = (text || "").replace(/\s+/gu, " ").trim();

    return flat.length > width ? flat.slice(0, width - 1) + "…" : flat;
}

function memberLine(member: IModuleMember): string {
    const head = member.signature ||
        (member.isMethod ? member.name + "()" : member.name) +
        (member.typeName && !member.signature ? ": " + member.typeName : "");
    const note = oneLine(member.description, 140);

    return "  " + head + (note ? " — " + note : "");
}

function standardLines(item: IRslBuiltinDefinition, member?: string): string[] {
    const kind = KIND_WORD[item.kind] || "имя";
    const lines = [
        "# встроенное в RSL, Import не нужен: " + kind + " " + item.name,
        (item.signature || item.name) +
            (item.value !== undefined ? " = " + item.value : "") +
            (item.summary ? " — " + oneLine(item.summary) : "")
    ];

    if (item.base) {
        lines.push("  наследует " + item.base);
    }

    const children = (item.children || []).filter(child =>
        !member || lower(child.name) === lower(member));

    for (const child of children.slice(0, MEMBER_LIMIT)) {
        lines.push("  " + (child.signature || child.name) +
            (child.summary ? " — " + oneLine(child.summary, 140) : ""));
    }

    if (children.length > MEMBER_LIMIT) {
        lines.push("  … и ещё членов: " + (children.length - MEMBER_LIMIT));
    }

    return lines;
}

function platformLines(moduleName: string, name: string, member?: string): string[] {
    const found = moduleBody(moduleName);

    if (!found) {
        return [];
    }

    const { body } = found;
    const header = (kind: string, title: string): string =>
        "# модуль платформы " + found.name + " (нужен Import " + found.name + "): " +
        kind + " " + title;
    const wanted = lower(name);
    const lines: string[] = [];

    for (const item of body.classes || []) {
        if (lower(item.name) !== wanted) {
            continue;
        }

        const members = item.members.filter(entry =>
            !member || lower(entry.name) === lower(member));
        const bases = item.base === undefined
            ? []
            : Array.isArray(item.base) ? item.base : [item.base];

        lines.push(
            header("класс", item.name + (member ? "." + member : "")),
            item.name + (bases.length ? " (наследует " + bases.join(", ") + ")" : "") +
                (item.summary ? " — " + oneLine(item.summary) : ""),
            ...members.slice(0, MEMBER_LIMIT).map(memberLine)
        );

        if (members.length > MEMBER_LIMIT) {
            lines.push("  … и ещё членов: " + (members.length - MEMBER_LIMIT) +
                "; один член — «" + item.name + ".Имя»");
        }

        if (member && members.length === 0) {
            lines.push("  члена " + member + " в справке нет" +
                (bases.length ? "; ищите у базового: " + bases.join(", ") : ""));
        }
    }

    if (member) {
        return lines;
    }

    for (const item of body.procedures || []) {
        if (lower(item.name) === wanted) {
            lines.push(header("процедура", item.name),
                item.signature + (item.description ? " — " + oneLine(item.description) : ""));
        }
    }

    for (const item of body.constants || []) {
        if (lower(item.name) === wanted) {
            lines.push(header("константа", item.name),
                item.name + " = " + item.value +
                (item.description ? " — " + oneLine(item.description) : ""));
        }
    }

    for (const item of body.variables || []) {
        if (lower(item.name) === wanted) {
            lines.push(header("переменная", item.name),
                item.name + (item.typeName ? ": " + item.typeName : "") +
                (item.description ? " — " + oneLine(item.description) : ""));
        }
    }

    return lines;
}

/**
 * Что знает о имени платформа. `Класс.Член` — один член класса.
 *
 * Пусто, если имя не из платформы.
 */
export function platformReference(query: string): string[] {
    const [name, member] = query.trim().split(".", 2) as [string, string | undefined];

    if (!/^[\wЀ-ӿ]+$/u.test(name) || (member !== undefined && !/^[\wЀ-ӿ]+$/u.test(member))) {
        return [];
    }

    const lines: string[] = [];
    const standard = STANDARD.get(lower(name));

    if (standard && (!member || standard.children?.some(child =>
        lower(child.name) === lower(member)))) {
        lines.push(...standardLines(standard, member));
    }

    loadIndex();

    for (const moduleName of owners?.get(lower(name)) || []) {
        lines.push(...platformLines(moduleName, name, member));
    }

    return lines;
}

/** Класс платформы для иерархии: модуль-владелец и базовые классы. */
export interface IPlatformClass {
    name: string;
    module: string;
    bases: string[];
    summary: string;
}

function basesOf(base: string | string[] | undefined): string[] {
    return base === undefined ? [] : Array.isArray(base) ? base : [base];
}

/** Класс платформы по имени, если он есть в справке. */
export function platformClass(name: string): IPlatformClass | undefined {
    loadIndex();

    for (const moduleName of owners?.get(lower(name)) || []) {
        const found = moduleBody(moduleName);
        const item = found?.body.classes?.find(entry =>
            lower(entry.name) === lower(name));

        if (found && item) {
            return {
                name: item.name,
                module: found.name,
                bases: basesOf(item.base),
                summary: oneLine(item.summary, 120)
            };
        }
    }

    return undefined;
}

/**
 * Прямые наследники класса среди классов платформы.
 *
 * Читает все модули справки — это десятки файлов, поэтому только по
 * запросу иерархии, и прочитанное остаётся в памяти процесса.
 */
export function platformChildren(name: string): IPlatformClass[] {
    loadIndex();

    const result: IPlatformClass[] = [];

    for (const entry of index?.values() || []) {
        const found = moduleBody(entry.name);

        for (const item of found?.body.classes || []) {
            const bases = basesOf(item.base);

            if (found && bases.some(base => lower(base) === lower(name))) {
                result.push({
                    name: item.name,
                    module: found.name,
                    bases,
                    summary: oneLine(item.summary, 120)
                });
            }
        }
    }

    return result;
}
