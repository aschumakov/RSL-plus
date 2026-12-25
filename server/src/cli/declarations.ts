/*
 * Поиск и печать объявлений для команд запросов.
 *
 * Общее у файлов cli/commands: найти объявление, учесть private, записать
 * сигнатуру строкой ответа.
 */

import * as path from "path";

import type {
    IRslDeclarationDescriptor,
    IRslHiddenDeclaration
} from "../analysis/declarationExtractor";
import {
    isRslOwner,
    rslOwnedDeclarations,
    splitRslDottedName
} from "../analysis/declarationPath";
import { normalizeIdentifier } from "../parsing/lexer";
import type { RslCliCatalog } from "../indexing/projectCatalog";
import { type IRslQueryArguments, resolveFile } from "./queryArguments";
import type { IQueryLine } from "./queryOutput";

/**
 * Объявления проекта: поиск по имени и запись строкой ответа.
 */

export interface IFoundDeclaration {
    file: string;
    declaration: IRslDeclarationDescriptor;
    container?: { name: string };
    /** Снаружи файла не видно: private, local или внутри Macro. */
    hidden?: boolean;
    /** Macro, внутри которого стоит объявление. */
    inside?: string;
}

/** Объявления файла, не видимые снаружи: см. IRslHiddenDeclaration. */
export function* hiddenDeclarations(
    file: string,
    hidden: readonly IRslHiddenDeclaration[] | undefined
): Iterable<IFoundDeclaration> {
    for (const item of hidden || []) {
        const end = item.selectionStart + item.name.length;

        yield {
            file,
            hidden: true,
            inside: item.inside,
            container: item.container ? { name: item.container } : undefined,
            declaration: {
                ...item,
                isProperty: item.kind === "variable" && !!item.container,
                start: item.selectionStart,
                end,
                selectionEnd: end,
                endLine: item.startLine,
                endCharacter: item.startCharacter + item.name.length,
                children: []
            }
        };
    }
}

/** Сколько файлов просмотрено: довод, что ответ полон. */
export function searched(catalog: RslCliCatalog): string {
    return "проверено файлов: " + catalog.files.length;
}

/**
 * Объявления, видимые снаружи файла: верхний уровень и члены классов.
 *
 * Локальные переменные макросов агенту по имени не нужны: их не
 * импортируют, и `def` по ним дал бы шум из каждого второго файла.
 */
export function* publicDeclarations(
    file: string,
    declarations: readonly IRslDeclarationDescriptor[]
): Iterable<IFoundDeclaration> {
    for (const { declaration, container, isPrivate } of
        rslOwnedDeclarations(declarations)) {
        yield {
            file,
            declaration,
            container: container ? { name: container } : undefined,
            /* Приватный член виден только наследникам класса. */
            hidden: isPrivate || undefined
        };
    }
}

/**
 * Объявления по имени: сперва видимые через Import, затем скрытые.
 *
 * С --in порядок обратный: private самого файла заслоняет одноимённое из
 * Import, а чужие private из него не видны вовсе.
 */
export function findDefinitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IFoundDeclaration[] {
    const wanted = splitRslDottedName(name);
    const own = args.inFile ? resolveFile(args.inFile, args, catalog) : undefined;
    const scope = own ? visibleFiles(catalog, own) : catalog.files;
    const matches = (item: IFoundDeclaration): boolean =>
        normalizeIdentifier(item.declaration.name) === wanted.name &&
        isRslOwner(item.container?.name, wanted) &&
        (!args.kind || item.declaration.kind === args.kind);
    const visible: IFoundDeclaration[] = [];
    const hidden: IFoundDeclaration[] = [];
    /* Приватные члены классов из Import: нужны, только если другого нет. */
    const inherited: IFoundDeclaration[] = [];

    for (const file of scope) {
        /* Файлы по Import читаются свежими: индекс им не нужен. */
        let record = catalog.record(file, !!own);

        if (!record) {
            continue;
        }

        const withHidden = !own || file === own;
        const collect = (): IFoundDeclaration[] => [
            ...publicDeclarations(file, record!.declarations),
            ...(withHidden ? hiddenDeclarations(file, record!.details?.hidden) : [])
        ].filter(matches);

        if (collect().length === 0) {
            continue;
        }

        /* Файл в ответе: запись сверяется с диском, строки обязаны быть верны. */
        record = catalog.record(file, true);

        if (record) {
            for (const item of collect()) {
                (!item.hidden ? visible : withHidden ? hidden : inherited)
                    .push(item);
            }
        }
    }

    if (!own) {
        return [...visible, ...hidden];
    }

    return hidden.length + visible.length > 0
        ? [...hidden, ...visible]
        : inherited;
}

/** Файл и всё, что он импортирует: где ищет имена код этого файла. */
export function visibleFiles(catalog: RslCliCatalog, file: string): string[] {
    const result = [file];
    const visited = new Set<string>([key(file)]);

    for (let at = 0; at < result.length; at++) {
        const record = catalog.record(result[at], true);

        for (const name of record?.imports || []) {
            for (const target of catalog.resolveModule(name)) {
                if (!visited.has(key(target))) {
                    visited.add(key(target));
                    result.push(target);
                }
            }
        }
    }

    return result;
}

export function declarationLine(
    catalog: RslCliCatalog,
    item: IFoundDeclaration
): IQueryLine {
    const { declaration, container } = item;

    return {
        file: catalog.relative(item.file),
        line: declaration.startLine + 1,
        character: declaration.startCharacter + 1,
        offset: declaration.selectionStart,
        kind: declaration.isMethod
            ? "method"
            : declaration.isProperty
                ? "property"
                : declaration.isConstant
                    ? "const"
                    : declaration.kind,
        name: declaration.name,
        container: container?.name,
        text: signature(declaration, container) +
            (item.inside ? "  (внутри macro " + item.inside + ")" : "")
    };
}

/** Сигнатура в виде, близком к RSL: по ней агенту понятен вызов. */
export function signature(
    declaration: IRslDeclarationDescriptor,
    container?: { name: string }
): string {
    const owner = container ? container.name + "." : "";
    /*
     * Одна строка на результат: параметры, разнесённые по строкам и с
     * комментариями, сводятся в одну строку без комментариев.
     */
    const parameters = declaration.parameterText !== undefined
        ? "(" + declaration.parameterText
            .replace(/\/\*[\s\S]*?\*\//gu, " ")
            .replace(/\/\/[^\r\n]*/gu, " ")
            .replace(/\s+/gu, " ")
            .trim()
            .replace(/^\(\s*|\s*\)$/gu, "")
            .replace(/\s*,\s*/gu, ", ") + ")"
        : "";

    const hidden = declaration.visibility === "private" ||
        declaration.visibility === "local"
        ? declaration.visibility + " "
        : "";

    if (declaration.kind === "macro") {
        /* Variant — тип по умолчанию: писать его значит шуметь. */
        const returnType = declaration.returnType &&
            declaration.returnType.toLowerCase() !== "variant"
            ? ": " + declaration.returnType
            : "";

        return hidden + "macro " + owner + declaration.name + parameters + returnType;
    }

    if (declaration.kind === "class") {
        return hidden + "class " +
            (declaration.baseClassName ? "(" + declaration.baseClassName + ") " : "") +
            owner + declaration.name + parameters;
    }

    const value = declaration.value && declaration.value.length <= 60
        ? " = " + declaration.value
        : "";

    return hidden + (declaration.isConstant ? "const " : "var ") + owner +
        declaration.name +
        /* Выведенный из значения тип виден по самому значению. */
        (declaration.typeName && declaration.typeIsDeclared
            ? ": " + declaration.typeName
            : "") + value;
}

export function key(file: string): string {
    const resolved = path.resolve(file);

    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
