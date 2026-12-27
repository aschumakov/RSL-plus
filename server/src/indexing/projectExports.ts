/*
 * Публичные имена проекта: что объявляет файл и кто объявляет имя.
 *
 * Два источника с одним ответом: каталог у редактора и записи индекса у
 * командной строки.
 */

import { CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
import type { WorkspaceCatalog } from "./workspaceCatalog";

/** Публичные имена файлов и файлы, где они объявлены. */
export interface IRslProjectExports {
    of(uri: string): ReadonlySet<string>;
    who(name: string): ReadonlySet<string>;
    /** Из них те, где это процедура или класс, а не переменная. */
    callable(name: string): ReadonlySet<string>;
}

/** Запись файла из индекса командной строки. */
export interface IRslExportRecord {
    uri: string;
    declarations?: ReadonlyArray<{ name: string; visibility?: string; kind?: string }>;
}

const NONE: ReadonlySet<string> = new Set();

/** Ответ каталога: редактор держит в нём весь проект. */
export function catalogExports(catalog: WorkspaceCatalog): IRslProjectExports {
    return {
        of: uri => catalog.exportsOf(uri) || NONE,
        who: name => catalog.exportersOf(name) || NONE,
        callable: name => new Set(catalog.findByName(name)
            .filter(item => !item.container && !item.isPrivate &&
                item.kind !== CompletionItemKind.Variable &&
                item.kind !== CompletionItemKind.Constant)
            .map(item => item.uri))
    };
}

/**
 * Ответ по записям индекса.
 *
 * Командная строка держит в каталоге только проверяемый файл с его Import.
 * Дописать туда весь проект нельзя: по каталогу подбирают недостающие Import,
 * и ответ зависел бы от того, спросили ли об именах раньше.
 */
export function recordExports(
    records: Iterable<IRslExportRecord>,
    rest: IRslProjectExports
): IRslProjectExports {
    const names = new Map<string, ReadonlySet<string>>();
    const owners = new Map<string, Set<string>>();
    /** Имя и файл, где оно переменная: их меньше, чем процедур. */
    const variables = new Set<string>();

    for (const { uri, declarations } of records) {
        const own = new Set<string>();

        for (const { name, visibility, kind } of declarations || []) {
            if (visibility === "private") {
                continue;
            }

            const key = normalizeIdentifier(name);
            const known = owners.get(key);

            own.add(key);

            if (kind === "variable") {
                variables.add(key + " " + uri);
            }

            if (known) {
                known.add(uri);
            } else {
                owners.set(key, new Set([uri]));
            }
        }

        names.set(uri, own);
    }

    return {
        of: uri => names.get(uri) || rest.of(uri),
        who: name => owners.get(name) || rest.who(name),
        callable: name => {
            const known = owners.get(name);

            return known
                ? new Set([...known].filter(uri =>
                    !variables.has(name + " " + uri)))
                : rest.callable(name);
        }
    };
}
