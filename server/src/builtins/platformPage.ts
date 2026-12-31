/**
 * Страница справки по модулю платформы: её открывает переход по имени, у
 * которого нет исходника.
 *
 * Текст написан как объявления RSL с комментариями — его раскрашивает обычная
 * подсветка языка. Данные те же, что у ответа rsl_find: см. platformReference.
 */

import { CompletionItemKind } from "vscode-languageserver";

import { getDefaults } from "../defaults";
import type { RslSymbol } from "../symbols/rslSymbol";
import { RSL_MESSAGE_GROUPS } from "../language/rslMessages";
import type {
    RslLibraryScheme, RslMessagesPage
} from "../../../shared/protocol/libraryPage";
import type { BuiltinSymbol } from "./builtinSymbol";
import {
    basesOf,
    constantHead,
    type IPlatformModuleInfo,
    memberHead,
    platformModule,
    variableHead
} from "./platformReference";

/** Страница имён, которым Import не нужен. */
export const RSL_STANDARD_PAGE = "";

const SCHEME: RslLibraryScheme = "rsl-library";
const MESSAGES: RslMessagesPage = "#messages";
const WIDTH = 78;

interface IPageLine {
    line: number;
    start: number;
    end: number;
}

export interface IRslLibraryPage {
    text: string;
    /** Где на странице имя: ключ — `имя` или `класс.член` строчными. */
    places: ReadonlyMap<string, IPageLine>;
}

/** Место на странице; форма та же, что у Location. */
export interface IRslLibraryLocation {
    uri: string;
    range: {
        start: { line: number; character: number };
        end: { line: number; character: number };
    };
}

const pages = new Map<string, IRslLibraryPage>();

/** Страница модуля; пустое имя — встроенные имена RSL. */
export function rslLibraryPage(moduleName: string): IRslLibraryPage | undefined {
    if (moduleName === MESSAGES) {
        return messagesPage();
    }

    const found = moduleName === RSL_STANDARD_PAGE
        ? undefined
        : platformModule(moduleName);

    if (moduleName !== RSL_STANDARD_PAGE && !found) {
        return undefined;
    }

    const key = found?.name || RSL_STANDARD_PAGE;
    let page = pages.get(key);

    if (!page) {
        page = found ? modulePage(found) : standardPage();
        pages.set(key, page);
    }

    return page;
}

/** Начало страницы модуля. */
export function rslLibraryLocation(
    moduleName: string
): IRslLibraryLocation | undefined {
    return locationOf(moduleName, undefined);
}

/** Строка страницы, где описано имя. */
export function rslLibrarySymbolLocation(
    moduleName: string,
    symbol: RslSymbol
): IRslLibraryLocation | undefined {
    /* Идентичность встроенного символа — путь `вид:класс/вид:член`. */
    const name = symbol.id.split("/")
        .map(part => part.slice(part.indexOf(":") + 1))
        .join(".");

    return locationOf(moduleName, name);
}

function locationOf(
    moduleName: string,
    name: string | undefined
): IRslLibraryLocation | undefined {
    const page = rslLibraryPage(moduleName);
    const place = name === undefined
        ? { line: 0, start: 0, end: 0 }
        : page?.places.get(name);

    return page && place && {
        uri: pageUri(moduleName),
        range: {
            start: { line: place.line, character: place.start },
            end: { line: place.line, character: place.end }
        }
    };
}

/* Имя файла видно на вкладке, модуль — в запросе; `.mac` включает подсветку. */
function pageUri(moduleName: string): string {
    const found = platformModule(moduleName);
    const title = found
        ? (found.library || found.name) + " (справка).mac"
        : "Встроенные имена RSL (справка).mac";

    return SCHEME + ":/" + encodeURIComponent(title) + "?" +
        encodeURIComponent(found?.name || RSL_STANDARD_PAGE);
}

class PageWriter {
    private readonly lines: string[] = [];
    private readonly places = new Map<string, IPageLine>();

    page(): IRslLibraryPage {
        return { text: this.lines.join("\n") + "\n", places: this.places };
    }

    add(...lines: string[]): void {
        this.lines.push(...lines);
    }

    /** Пояснение строками не длиннее WIDTH. */
    note(text: string, indent = ""): void {
        let line = "";

        for (const word of text.split(/\s+/u).filter(Boolean)) {
            if (line && indent.length + line.length + word.length > WIDTH - 4) {
                this.add(indent + "// " + line);
                line = "";
            }
            line += (line ? " " : "") + word;
        }

        if (line) {
            this.add(indent + "// " + line);
        }
    }

    section(title: string): void {
        this.add("", "// ===== " + title + " =====", "");
    }

    /** Объявление; head содержит имя, на нём и встаёт курсор. */
    declare(key: string, name: string, head: string, indent = ""): void {
        const flat = indent + head.replace(/\s+/gu, " ").trim();
        const start = Math.max(0,
            flat.toLowerCase().indexOf(name.toLowerCase(), indent.length));

        /* Одно имя дважды: главнее первое — класс раньше процедуры. */
        if (!this.places.has(key.toLowerCase())) {
            this.places.set(key.toLowerCase(), {
                line: this.lines.length,
                start,
                end: Math.min(flat.length, start + name.length)
            });
        }

        this.add(flat);
    }
}

function classHead(name: string, bases: readonly string[]): string {
    return "Class " + (bases.length ? "(" + bases.join(", ") + ") " : "") + name;
}

function modulePage(
    { name, library, undocumented, body }: IPlatformModuleInfo
): IRslLibraryPage {
    const page = new PageWriter();

    page.add("// " + (library
        ? "Встроенная библиотека " + library
        : "Модуль платформы " + name));
    page.note(body.summary || "");

    if (undocumented) {
        page.add("//");
        page.note("Документации у библиотеки нет: имена взяты из самого файла " +
            library + ", описания и названия параметров составлены по нему и " +
            "по макросам. Многоточие в скобках — параметры неизвестны.");
    }

    if (library) {
        page.note(`Если в проекте есть свой ${name}.mac, подключайте ` +
            `Import "${library}": имя без расширения ведёт в файл проекта.`);
    }

    page.add("", ...(body.example || "Import " + name + ";").split("\n"));

    if (body.classes?.length) {
        page.section("Классы");
    }

    for (const item of body.classes || []) {
        page.note(item.summary);
        page.declare(item.name, item.name, classHead(item.name, basesOf(item.base)));

        for (const member of item.members) {
            page.note(member.description, "    ");
            page.declare(item.name + "." + member.name, member.name,
                memberHead(member), "    ");
        }

        page.add("End;", "");
    }

    if (body.procedures?.length) {
        page.section("Процедуры");
    }

    for (const item of body.procedures || []) {
        page.note(item.description);
        page.declare(item.name, item.name, item.signature);
        page.add("");
    }

    if (body.variables?.length) {
        page.section("Переменные");
    }

    for (const item of body.variables || []) {
        page.note(item.description);
        page.declare(item.name, item.name, variableHead(item));
    }

    if (body.constants?.length) {
        page.section("Константы");
    }

    let previous = "";

    for (const item of body.constants || []) {
        /* Общее пояснение группы — один раз. */
        if (item.description !== previous) {
            page.note(item.description);
            previous = item.description;
        }

        page.declare(item.name, item.name, constantHead(item));
    }

    return page.page();
}

function messagesPage(): IRslLibraryPage {
    const page = new PageWriter();

    page.add("// Сообщения компилятора и интерпретатора RSL");
    page.note("Найдите текст ошибки через Ctrl+F. В квадратных скобках — " +
        "проверка расширения, которая находит то же до запуска.");

    for (const { title, messages } of RSL_MESSAGE_GROUPS) {
        page.section(title);

        for (const { text, help, rules } of messages) {
            page.add("// «" + text + "»");
            page.note(help + (rules ? " [" + rules.join(", ") + "]" : ""), "    ");
            page.add("");
        }
    }

    return page.page();
}

function standardPage(): IRslLibraryPage {
    const page = new PageWriter();
    const symbols = getDefaults().symbols;
    const isClass = (item: BuiltinSymbol): boolean =>
        item.kind === CompletionItemKind.Class;
    const isProcedure = (item: BuiltinSymbol): boolean =>
        item.kind === CompletionItemKind.Function;
    const section = (title: string, items: readonly BuiltinSymbol[]): void => {
        page.section(title);

        for (const item of items) {
            page.note(item.summary);
            page.declare(item.name, item.name, isClass(item)
                ? classHead(item.name, item.bases)
                : item.detail);

            for (const child of item.children) {
                page.note(child.summary, "    ");
                page.declare(item.name + "." + child.name, child.name,
                    child.detail, "    ");
            }

            page.add(...(isClass(item) ? ["End;", ""] : [""]));
        }
    };

    page.add("// Встроенные имена RSL: Import для них не нужен");
    section("Классы", symbols.filter(isClass));
    section("Процедуры", symbols.filter(isProcedure));
    section("Переменные и константы", symbols.filter(item =>
        !isClass(item) && !isProcedure(item)));

    return page.page();
}
