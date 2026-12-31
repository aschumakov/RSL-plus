/*
 * Объявления файла в том виде, в каком с ними работают команды запросов, и
 * файлы, которые видны из данного через Import.
 */

import * as path from "path";

import type {
    IRslDeclarationDescriptor,
    IRslHiddenDeclaration
} from "../analysis/declarationExtractor";
import { rslOwnedDeclarations } from "../analysis/declarationPath";
import type { RslCliCatalog } from "../indexing/projectCatalog";

export interface IFoundDeclaration {
    file: string;
    declaration: IRslDeclarationDescriptor;
    container?: { name: string };
    /** Место класса, членом которого объявлено: одноимённых классов много. */
    ownerStart?: number;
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
    for (const { declaration, container, owner, isPrivate } of
        rslOwnedDeclarations(declarations)) {
        yield {
            file,
            declaration,
            container: container ? { name: container } : undefined,
            ownerStart: owner?.selectionStart,
            /* Приватный член виден только наследникам класса. */
            hidden: isPrivate || undefined
        };
    }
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

export function key(file: string): string {
    const resolved = path.resolve(file);

    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Объявление по файлу и месту: имени мало, одноимённых сотни. */
export const placeKey = (file: string, start: number | undefined): string =>
    key(file) + "|" + start;
