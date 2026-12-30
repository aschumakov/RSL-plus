/**
 * Справка по платформе: стандартная библиотека RSL и модули поставки (rsd,
 * BankInter, osfile.d32…).
 *
 * В проекте этих имён нет — они в самой платформе. Здесь их читают ответ
 * rsl_find и страница, которую открывает переход (platformPage): подпись,
 * описание, члены класса и Import, без которого имя не видно.
 */

import * as fs from "fs";
import * as path from "path";

import { rslImportText } from "../language/importText";
import { resolveExtensionFile } from "../paths";
import { platformImportName } from "./platformModuleCatalog";
import type {
    IPlatformModuleClass,
    IPlatformModuleConstant,
    IPlatformModuleMember,
    IPlatformModuleProcedure,
    IPlatformModuleVariable
} from "./platformModuleCatalog";
import {
    RSL_STANDARD_LIBRARY,
    type IRslBuiltinDefinition
} from "./standardLibraryData";

export interface IPlatformModuleText {
    /** Зачем нужен модуль. */
    summary?: string;
    /** Пример кода. */
    example?: string;
    /** Классы модуля, описанные в стандартной библиотеке. */
    standardClasses?: readonly string[];
    classes?: readonly IPlatformModuleClass[];
    procedures?: readonly IPlatformModuleProcedure[];
    constants?: readonly IPlatformModuleConstant[];
    variables?: readonly IPlatformModuleVariable[];
}

export interface IPlatformModuleInfo {
    name: string;
    /** Файл библиотеки: `osfile.d32`. */
    library?: string;
    /** Состав извлечён из файла библиотеки, документации у неё нет. */
    undocumented?: boolean;
    body: IPlatformModuleText;
}

interface IModuleEntry {
    name: string;
    file: string;
    library?: string;
    undocumented?: boolean;
}

interface IModuleIndex {
    modules: Record<string, Omit<IModuleEntry, "name">>;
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
let index: Map<string, IModuleEntry> | undefined;
const bodies = new Map<string, IPlatformModuleText | undefined>();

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
        index.set(lower(name), { ...entry, name });
    }

    for (const [name, modules] of Object.entries(
        readJson<{ symbols: Record<string, string[]> }>(
            path.join(root, "symbols.json")
        )?.symbols || {}
    )) {
        owners.set(lower(name), modules);
    }
}

/** Модуль по имени; библиотеку называют и с расширением. */
export function platformModule(moduleName: string): IPlatformModuleInfo | undefined {
    loadIndex();

    const key = lower(moduleName);
    const library = index?.get(key.replace(/\.d32$/u, ""));
    const entry = index?.get(key) || (library?.library ? library : undefined);
    const root = directory();

    if (!entry || !root) {
        return undefined;
    }

    if (!bodies.has(entry.name)) {
        bodies.set(entry.name, readJson<IPlatformModuleText>(path.join(root, entry.file)));
    }

    const body = bodies.get(entry.name);

    return body
        ? {
            name: entry.name,
            library: entry.library,
            undocumented: entry.undocumented,
            body
        }
        : undefined;
}

function oneLine(text: string | undefined, width = 200): string {
    const flat = (text || "").replace(/\s+/gu, " ").trim();

    return flat.length > width ? flat.slice(0, width - 1) + "…" : flat;
}

/** Подпись члена: `MoveNext(): Bool`, `Value: Variant`. */
export function memberHead(member: IPlatformModuleMember): string {
    return member.signature ||
        (member.isMethod ? member.name + "()" : member.name) +
        (member.typeName ? ": " + member.typeName : "");
}

/** `RSB_EV_MOUSE = 2`; значение известно не всегда. */
export function constantHead(item: IPlatformModuleConstant): string {
    return item.name + (item.value ? " = " + item.value : "");
}

export function variableHead(item: IPlatformModuleVariable): string {
    return item.name + (item.typeName ? ": " + item.typeName : "");
}

export function basesOf(
    base: string | readonly string[] | undefined
): readonly string[] {
    return base === undefined ? [] : typeof base === "string" ? [base] : base;
}

function memberLine(member: IPlatformModuleMember): string {
    const note = oneLine(member.description, 140);

    return "  " + memberHead(member) + (note ? " — " + note : "");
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

/** Есть ли в проекте файл с таким именем: он главнее библиотеки. */
export type RslHasProjectFile = (moduleName: string) => boolean;

/** Каким Import подключить модуль: `osfile` — или `"prnfrm.d32"`, если занято. */
function importOf(
    { name, library }: IPlatformModuleInfo, hasFile: RslHasProjectFile
): string {
    return "Import " + rslImportText(platformImportName(name, library, hasFile));
}

const GUESSED = "  документации у библиотеки нет: имена взяты из её файла, " +
    "параметры и описания предположительны, «...» — параметры неизвестны";

function platformLines(
    moduleName: string,
    name: string,
    hasFile: RslHasProjectFile,
    member?: string
): string[] {
    const found = platformModule(moduleName);

    if (!found) {
        return [];
    }

    const { body } = found;
    const header = (kind: string, title: string): string =>
        "# модуль платформы " + found.name + " (нужен " +
        importOf(found, hasFile) + "): " + kind + " " + title +
        (found.undocumented ? "\n" + GUESSED : "");
    const wanted = lower(name);
    const lines: string[] = [];

    for (const item of body.classes || []) {
        if (lower(item.name) !== wanted) {
            continue;
        }

        const members = item.members.filter(entry =>
            !member || lower(entry.name) === lower(member));
        const bases = basesOf(item.base);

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
                constantHead(item) +
                (item.description ? " — " + oneLine(item.description) : ""));
        }
    }

    for (const item of body.variables || []) {
        if (lower(item.name) === wanted) {
            lines.push(header("переменная", item.name),
                variableHead(item) +
                (item.description ? " — " + oneLine(item.description) : ""));
        }
    }

    return lines;
}

/** Коротко о модуле целиком: зачем он и какие имена даёт. */
function moduleLines(
    found: IPlatformModuleInfo, hasFile: RslHasProjectFile
): string[] {
    const { name, library, body } = found;
    const lines = [
        "# модуль платформы " + name + " (нужен " + importOf(found, hasFile) +
            ")" + (library ? ": библиотека " + library : ""),
        ...(found.undocumented ? [GUESSED] : []),
        ...(body.summary ? [body.summary] : [])
    ];
    const section = (title: string, items: readonly string[]): void => {
        if (items.length > 0) {
            lines.push(title + ":", ...items.slice(0, MEMBER_LIMIT));
        }
        if (items.length > MEMBER_LIMIT) {
            lines.push("  … и ещё: " + (items.length - MEMBER_LIMIT));
        }
    };
    const line = (head: string, note: string): string =>
        "  " + head + (note ? " — " + oneLine(note, 140) : "");

    section("Классы, члены — по имени класса", [
        ...(body.standardClasses || []),
        ...(body.classes || []).map(item => line(item.name, item.summary))
    ].map(item => "  " + item.trim()));
    section("Процедуры", (body.procedures || []).map(item =>
        line(item.signature, item.description)));
    section("Переменные", (body.variables || []).map(item =>
        line(variableHead(item), item.description)));
    section("Константы", (body.constants || []).map(item =>
        line(constantHead(item), item.description)));

    if (body.example) {
        lines.push("Пример:", ...body.example.split("\n").map((item, at) =>
            item && "  " + (at === 0 && /^import\b/iu.test(item)
                ? importOf(found, hasFile) + ";" : item)));
    }

    return lines;
}

/**
 * Что знает о имени платформа. `Класс.Член` — один член класса, имя модуля
 * (`osfile`, `osfile.d32`) — его состав.
 *
 * Пусто, если имя не из платформы.
 */
export function platformReference(
    query: string, hasFile: RslHasProjectFile = () => false
): string[] {
    const wanted = platformModule(query.trim());
    const [name, member] = query.trim().split(".", 2) as [string, string | undefined];

    if (!/^[\wЀ-ӿ]+$/u.test(name) || (member !== undefined && !/^[\wЀ-ӿ]+$/u.test(member))) {
        return [];
    }

    const lines: string[] = wanted ? moduleLines(wanted, hasFile) : [];
    const standard = STANDARD.get(lower(name));

    if (standard && (!member || standard.children?.some(child =>
        lower(child.name) === lower(member)))) {
        lines.push(...standardLines(standard, member));
    }

    loadIndex();

    for (const moduleName of owners?.get(lower(name)) || []) {
        lines.push(...platformLines(moduleName, name, hasFile, member));
    }

    return lines;
}

/** Класс платформы для иерархии: модуль-владелец и базовые классы. */
export interface IPlatformClass {
    name: string;
    module: string;
    bases: readonly string[];
    summary: string;
}

/** Класс платформы по имени, если он есть в справке. */
export function platformClass(name: string): IPlatformClass | undefined {
    loadIndex();

    for (const moduleName of owners?.get(lower(name)) || []) {
        const found = platformModule(moduleName);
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
        const found = platformModule(entry.name);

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
