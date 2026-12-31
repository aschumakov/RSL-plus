/*
 * Вызовы, которые нельзя приписать объявлению: что о них ответить.
 *
 * Вместо «использований 0» называет файлы, где имя есть: процедуру там не
 * видно через Import или тип объекта неизвестен.
 */

import { uriToPath } from "../core/identity/filePath";
import { uriKey } from "../core/identity/uriKey";
import { normalizeIdentifier } from "../parsing/lexer";
import type { RslProjectLinks } from "../analysis/projectLinks";
import type { RslCliCatalog } from "../indexing/projectCatalog";
import type { IRslFolderScope } from "./queryArguments";
import { addToGroup } from "../core/groups";

const SHOWN = 10;

/** Строка ответа о вызовах, которые нельзя приписать объявлению. */
export function orphanCalls(
    catalog: RslCliCatalog,
    links: RslProjectLinks,
    name: string,
    inside?: IRslFolderScope
): string[] {
    const files = new Map<string, number[]>();
    let count = 0;

    for (const { uri, line } of links.orphans(name)) {
        const file = catalog.relative(uriToPath(uri));

        if (!inside || inside.includes(file)) {
            addToGroup(files, file, line + 1);
            count++;
        }
    }

    if (count === 0) {
        return [];
    }

    return [
        "не учтены вызовы " + name + " из файлов, где его не видно ни через " +
        "Import, ни через подключающий файл (имя даёт запустившая их " +
        "программа): мест " + count + ", файлов " + files.size + " — " +
        [...files].slice(0, SHOWN)
            .map(([file, lines]) => file + ":" + lines.slice(0, 3).join(",") +
                (lines.length > 3 ? ",…" : "")).join(" ") +
        (files.size > SHOWN ? " …" : "")
    ];
}

/**
 * Строка ответа о методе: `doc.cl.Check()` у объекта, чей тип по коду не
 * узнать, в найденное не попадает, и «использований 0» было бы неправдой.
 */
export function memberMentions(
    catalog: RslCliCatalog,
    { graph }: RslProjectLinks,
    uri: string,
    name: string,
    /** Файлы, вызовы из которых уже в ответе. */
    known: Iterable<string>,
    inside?: IRslFolderScope
): string[] {
    const skip = new Set([...known].map(uriKey));
    const files = graph.filesMentioning(uri, normalizeIdentifier(name))
        .filter(item => !skip.has(uriKey(item)))
        .map(item => catalog.relative(uriToPath(item)))
        .filter(file => !inside || inside.includes(file));

    return files.length === 0 ? [] : [
        "вызов у объекта, чей тип по коду не узнать, сюда не попал; имя " +
        name + " есть ещё в файлах: " + files.length + " — " +
        files.slice(0, SHOWN).join(" ") + (files.length > SHOWN ? " …" : "")
    ];
}
