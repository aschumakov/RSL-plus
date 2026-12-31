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
import type { IRslCatalogRecord } from "../indexing/catalogStore";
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
    /**
     * Не видно оттуда, откуда смотрят: private, local или внутри Macro.
     * С --in приватный член, доступный наследнику, сюда не относится.
     */
    hidden?: boolean;
    /** Macro, внутри которого стоит объявление. */
    inside?: string;
    /** Файл библиотеки; unused — проект до него через Import не доходит. */
    library?: "used" | "unused";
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
export function searched(catalog: RslCliCatalog, withLibraries = false): string {
    const libraries = withLibraries ? catalog.libraryRecords().length : 0;

    return "проверено файлов: " + catalog.files.length +
        (libraries > 0 ? " и модулей библиотек " + libraries : "");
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

/** Объявления с этим именем: где искать, решает selectDeclarations. */
export function findDefinitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IFoundDeclaration[] {
    return selectDeclarations(args, catalog, declarationFilter(args, name));
}

/** Где искала selectDeclarations: для итога ответа. */
export function searchedScope(
    args: IRslQueryArguments,
    catalog: RslCliCatalog
): string {
    return args.inFile
        ? "видно из " + catalog.relative(resolveFile(args.inFile, args, catalog)) +
            " (сам файл и его Import)"
        : searched(catalog, true) + ", включая private и вложенные";
}

/**
 * Подходящие объявления: сперва видимые через Import, затем скрытые.
 *
 * С --in порядок обратный: private самого файла заслоняет одноимённое из
 * Import. Из чужих private видны только члены классов, от которых файл
 * наследует, — и каждый сам по себе, что бы ещё ни нашлось. Поставка всегда
 * помечена и идёт после проекта.
 *
 * Какие файлы и какие private смотреть, решается только здесь: точное имя,
 * часть имени и маска отличаются лишь тем, как сравнивают имя.
 */
export function selectDeclarations(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    matches: (item: IFoundDeclaration) => boolean
): IFoundDeclaration[] {
    const own = args.inFile ? resolveFile(args.inFile, args, catalog) : undefined;
    const scope = own ? visibleFiles(catalog, own) : catalog.files;
    const visible: IFoundDeclaration[] = [];
    const hidden: IFoundDeclaration[] = [];
    const supplied: IFoundDeclaration[] = [];
    /* Предки классов файла: считаются, только если нашёлся чужой private. */
    let bases: Set<string> | undefined;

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

        if (!record) {
            continue;
        }

        const library = own && catalog.isLibraryFile(file)
            ? "used" as const : undefined;

        for (const found of collect()) {
            const item = library ? { ...found, library } : found;

            if (item.hidden && withHidden) {
                hidden.push(item);
            } else if (!item.hidden) {
                (library ? supplied : visible).push(item);
            } else if (own) {
                bases ??= inheritedClasses(catalog, scope, own);

                if (bases.has(classKey(file, item.container?.name))) {
                    (library ? supplied : visible)
                        .push({ ...item, hidden: undefined });
                }
            }
        }
    }

    if (!own) {
        const library = catalog.libraryRecords().flatMap(({ file, record }) =>
            libraryDeclarations(file, record, matches, "used"));

        return [...visible, ...hidden, ...library];
    }

    return [...hidden, ...visible, ...supplied];
}

const classKey = (file: string, name = ""): string =>
    key(file) + "|" + normalizeIdentifier(name);

/** Классы файла, в том числе private и объявленные внутри Macro. */
function* fileClasses(
    file: string,
    record: IRslCatalogRecord
): Iterable<IFoundDeclaration> {
    for (const item of [
        ...publicDeclarations(file, record.declarations),
        ...hiddenDeclarations(file, record.details?.hidden)
    ]) {
        if (item.declaration.kind === "class") {
            yield item;
        }
    }
}

/** Все предки классов файла: их приватные члены ему доступны. */
function inheritedClasses(
    catalog: RslCliCatalog,
    scope: readonly string[],
    own: string
): Set<string> {
    const classes = scope.flatMap(file => {
        const record = catalog.record(file, true);

        return record ? [...fileClasses(file, record)] : [];
    });
    const result = new Set<string>();
    const pending = classes.filter(item => item.file === own);

    for (const { declaration, file } of pending) {
        const base = declaration.baseClassName &&
            pickClass(catalog, classes, declaration.baseClassName, file);

        if (base && !result.has(classKey(base.file, base.declaration.name))) {
            result.add(classKey(base.file, base.declaration.name));
            /* for…of дойдёт и до добавленного: предки предков. */
            pending.push(base);
        }
    }

    return result;
}

/**
 * Класс, который назван предком в этом файле: свой, видимый через Import,
 * затем любой. Чужой private-класс предком быть не может.
 */
export function pickClass(
    catalog: RslCliCatalog,
    classes: readonly IFoundDeclaration[],
    name: string,
    fromFile: string
): IFoundDeclaration | undefined {
    const wanted = normalizeIdentifier(name);
    const candidates = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === wanted &&
        (!item.hidden || item.file === fromFile)
    );

    if (candidates.length <= 1) {
        return candidates[0];
    }

    const visible = new Set(visibleFiles(catalog, fromFile).map(key));

    return candidates.find(item => item.file === fromFile) ||
        candidates.find(item => visible.has(key(item.file))) ||
        candidates[0];
}

/** Дольше ответа не ждут: библиотека бывает и на сетевом диске. */
const LIBRARY_SCAN_MS = 5000;

export interface IUnusedLibraryAnswer {
    found: IFoundDeclaration[];
    /** Что просмотрено: продолжение строки searched. */
    searched: string;
}

/**
 * Объявления в библиотеках, которых проект не подключает.
 *
 * Спрашивают, когда больше нигде имени нет: «не найдено» о функции поставки
 * заставляло агента искать её grep-ом. Имена поставки лежат в индексе; пока
 * он не полон, файлы дочитываются здесь, и ответ говорит, что просмотрено не
 * всё.
 *
 * Переменные и члены классов — только с названным владельцем: свойство Help
 * чужого класса на вопрос о Help не отвечает, а похожие имена проекта — да.
 */
export async function findUnusedLibraryDefinitions(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): Promise<IUnusedLibraryAnswer> {
    const wanted = splitRslDottedName(name);
    const named = declarationFilter(args, name);
    const matches = (item: IFoundDeclaration): boolean => named(item) &&
        (!!wanted.owner ||
            !item.container && item.declaration.kind !== "variable");
    const files = catalog.libraryFiles();
    const { files: candidates, known: read } = files.length === 0
        ? { files: [], known: 0 }
        : await catalog.findLibraryName(files, wanted, LIBRARY_SCAN_MS);
    const found = candidates.flatMap(file => {
        const record = catalog.record(file, true);

        return record
            ? libraryDeclarations(file, record, matches, "unused") : [];
    });

    return {
        found,
        searched: files.length === 0
            ? ""
            : read < files.length
                ? "; библиотеки просмотрены не целиком, файлов " + read +
                    " из " + files.length
                : "; библиотеки просмотрены целиком, файлов " + read
    };
}

function declarationFilter(
    args: IRslQueryArguments,
    name: string
): (item: IFoundDeclaration) => boolean {
    const wanted = splitRslDottedName(name);

    return item =>
        normalizeIdentifier(item.declaration.name) === wanted.name &&
        isRslOwner(item.container?.name, wanted) &&
        (!args.kind || item.declaration.kind === args.kind);
}

/** Приватное в чужой поставке не вызвать: его здесь нет. */
function libraryDeclarations(
    file: string,
    record: IRslCatalogRecord,
    matches: (item: IFoundDeclaration) => boolean,
    library: "used" | "unused"
): IFoundDeclaration[] {
    return [...publicDeclarations(file, record.declarations)]
        .filter(item => !item.hidden && matches(item))
        .map(item => ({ ...item, library }));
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

const LIBRARY_TITLES = {
    used: "  (библиотека)",
    unused: "  (библиотека, проект этот файл не подключает)"
};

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
        note: item.library && "library",
        text: signature(declaration, container) +
            (placeText(item) && "  " + placeText(item)) +
            (item.library ? LIBRARY_TITLES[item.library] : "")
    };
}

/** Чем закрыто объявление, у которого самого private не написано. */
const placeText = ({ declaration, container, hidden, inside }: IFoundDeclaration): string =>
    inside
        ? "(внутри macro " + inside + ")"
        : hidden && container && declaration.visibility === "public"
            ? "(класс private)" : "";

/** Почему объявление не видно всем: `private`, `local` или место, где стоит. */
export const accessText = (item: IFoundDeclaration): string => [
    item.declaration.visibility === "public" ? "" : item.declaration.visibility,
    placeText(item)
].filter(text => text).join(" ");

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
