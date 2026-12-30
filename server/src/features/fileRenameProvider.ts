/*
 * Переименование файла: правка Import и имён в строках по проекту.
 *
 * Меняются только ссылки, которые однозначно ведут к этому файлу. Если имя
 * носит ещё один файл, такие места не трогаются.
 */

import * as fs from "fs/promises";
import * as path from "path";

import { TextEdit, type WorkspaceEdit } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";

import { isRslOwnCall } from "../analysis/callSiteResolution";
import { uriToPath } from "../core/identity/filePath";
import { decodeRslSourceText } from "../core/textDecoding";
import {
    GetImportDefinitionTargetsFromTokens,
    GetMacroFileReferenceNamesFromTokens,
    GetMacroFileReferencesFromTokens,
    type IImportDefinitionTarget,
    type IRslMacroFileReference
} from "../execMacroDefinition";
import { isPlainModuleName, rslImportText } from "../language/importText";
import { lexRsl, type IRslToken } from "../parsing/lexer";
import { rangeAtOffsets } from "../core/documentPosition";
import {
    decodeRslModulePath,
    isRslFileName,
    normalizeModuleName
} from "../language/moduleName";
import { resolveByModuleName } from "../indexing/moduleNames";
import { sameUri, uriPathKey } from "../core/identity/uriKey";
import { uriFileName } from "../core/uriFileName";
import { RslScopeResolver } from "../scopeResolver";
import type { WorkspaceIndex } from "../workspaceIndex";

/** Текст файла и, если они уже есть, токены и начала строк той же версии. */
interface IRenameSource {
    text: string;
    tokens?: readonly IRslToken[];
    lineStarts?: readonly number[];
}

/**
 * Переименование и перенос macro-файла: правки ссылок на него.
 *
 * Меняются только однозначно разрешённые ссылки:
 *
 *   Import lib;                     — имя модуля;
 *   ExecMacroFile("lib.mac", …)     — имя файла строкой.
 *
 * Ссылка разрешается в файл тем же способом, что и везде: одноимённый файл из
 * другого каталога — другой файл, и ссылки на него не трогаются. Имя, которое
 * подходит нескольким файлам, тоже остаётся как есть: чья это ссылка, неизвестно.
 * То же с новым именем: если его уже носит другой файл, правка молча увела бы
 * ссылку туда. Ссылка на пропавший файл видна сразу, а на чужой — нет.
 *
 * Динамически собранная строка не трогается: её значение известно только во
 * время выполнения, и подставлять туда новое имя — гадание.
 *
 * Файлы-кандидаты берутся из постоянного каталога проекта: он помнит и Import
 * каждого модуля, и упомянутые в нём имена macro-файлов. Поэтому ответ не
 * требует обхода тысяч файлов на диске — читаются только те, что действительно
 * ссылаются на переименованный.
 */

export interface IRslFileRename {
    oldUri: string;
    newUri: string;
}

export interface IRslRenameEnvironment {
    index: WorkspaceIndex;
    resolver?: RslScopeResolver;
    /** Открытые документы: их текст берётся из редактора, а не с диска. */
    getDocument(uri: string): TextDocument | undefined;
    log?(message: string): void;
    /** Сообщить пользователю, что часть ссылок не исправлена. */
    warn?(message: string): void;
}

/** Переименование вместе с тем, что для правки ссылок нужно выяснить раз. */
interface IRenameTask extends IRslFileRename {
    /** Другие файлы, у которых сейчас такое же имя. */
    homonyms: readonly string[];
    /** Другие файлы, у которых после всех переименований будет это же имя. */
    namesakes: readonly string[];
    /** Сколько ссылок осталось без правки из-за них. */
    skipped: number;
}

export async function buildRslFileRenameEdit(
    environment: IRslRenameEnvironment,
    renames: readonly IRslFileRename[],
    isCancelled: () => boolean = () => false
): Promise<WorkspaceEdit | null> {
    const changes: Record<string, TextEdit[]> = {};
    const done: string[] = [];
    const resolver = environment.resolver ||
        new RslScopeResolver(environment.index);

    for (const rename of renames) {
        const oldName = moduleNameOf(rename.oldUri);
        const newName = moduleNameOf(rename.newUri);

        if (!oldName || !newName || rename.oldUri === rename.newUri ||
            done.some(uri => sameUri(uri, rename.oldUri))) {
            continue;
        }

        done.push(rename.oldUri);

        const task: IRenameTask = {
            ...rename,
            homonyms: homonymsOf(environment.index, rename, renames),
            namesakes: namesakesOf(environment.index, rename, renames),
            skipped: 0
        };
        const uris = candidateUris(environment, oldName);

        for (let from = 0; from < uris.length; from += READ_BATCH) {
            const batch = uris.slice(from, from + READ_BATCH);
            const sources = await Promise.all(
                batch.map(uri => readSource(environment, uri))
            );

            if (isCancelled()) {
                return null;
            }

            sources.forEach((source, at) => {
                const edits = source
                    ? renameEditsIn(source, environment.index, task, offset =>
                        isOwnCallIn(
                            environment.index, resolver, batch[at],
                            source.text, offset
                        ))
                    : [];

                if (edits.length > 0) {
                    const uri = batch[at];

                    changes[uri] = (changes[uri] || []).concat(edits);
                }
            });
        }

        if (task.skipped > 0) {
            environment.warn?.(
                `Ссылки на ${uriFileName(rename.oldUri)} не исправлены ` +
                    `(${task.skipped}): имя ${uriFileName(rename.newUri)} носит и ` +
                    `${task.namesakes.map(decodedPath).join(", ")}`
            );
        }
    }

    return Object.keys(changes).length > 0 ? { changes } : null;
}

/**
 * Кто ещё носит старое имя: известные файлы проекта и файлы, которые
 * переименовывают вместе с этим, — их индекс может ещё не знать.
 */
function homonymsOf(
    index: WorkspaceIndex,
    { oldUri }: IRslFileRename,
    renames: readonly IRslFileRename[]
): string[] {
    const oldName = moduleNameOf(oldUri);

    return [
        ...projectFilesNamed(index, oldName),
        ...renames.map(item => item.oldUri).filter(uri =>
            moduleNameOf(uri).toLowerCase() === oldName.toLowerCase())
    ].filter(uri => !sameUri(uri, oldUri));
}

/** Одноимённый файл поставки сюда не входит: проект ищется первым. */
function projectFilesNamed(index: WorkspaceIndex, name: string): string[] {
    const found = index.resolveWorkspaceFile(name);
    const uris = found.kind === "ambiguous"
        ? found.candidates
        : found.kind === "resolved" ? [found.value] : [];

    return uris.filter(uri => index.hasWorkspaceFile(uri));
}

/**
 * Кто ещё будет носить новое имя, когда переименуется всё выбранное: файлы
 * проекта, которые остаются на месте, и другие переименованные вместе с этим.
 */
function namesakesOf(
    index: WorkspaceIndex,
    { newUri }: IRslFileRename,
    renames: readonly IRslFileRename[]
): string[] {
    const newName = moduleNameOf(newUri);
    const staying = projectFilesNamed(index, newName).filter(uri =>
        !renames.some(item =>
            sameUri(uri, item.oldUri) || sameUri(uri, item.newUri)));
    const arriving = renames.map(item => item.newUri).filter(uri =>
        moduleNameOf(uri).toLowerCase() === newName.toLowerCase() &&
        !sameUri(uri, newUri));

    return [...staying, ...arriving];
}

function decodedPath(uri: string): string {
    return uriToPath(uri);
}

/* Файлы-кандидаты читаются пачками, чтобы не открывать тысячи сразу. */
const READ_BATCH = 16;

/**
 * Файлы, которые стоит проверить.
 *
 * Каталог знает и кто импортирует модуль, и кто упоминает его файл строкой:
 * `ExecMacroFile("lib.mac")`. Строковые ссылки в каталог складывает фоновая
 * достройка, которая читает файл целиком, — поэтому отвечает он и про файлы,
 * которые ни разу не открывались.
 *
 * Загруженные модели просматриваются всё равно: файл, правленный в редакторе,
 * мог получить новую ссылку уже после того, как его прочитала достройка.
 */
function candidateUris(
    environment: IRslRenameEnvironment,
    oldName: string
): string[] {
    const result = new Set(
        environment.index.catalog.importersByBaseName(oldName)
            .flatMap(([, uris]) => uris)
    );
    /* В строке имя пишут и с расширением, и без него. */
    const names = [oldName.toLowerCase(), oldName.toLowerCase() + ".mac"];

    for (const uri of names.flatMap(name =>
        environment.index.catalog.modulesMentioningFile(name))) {
        result.add(uri);
    }

    for (const module of environment.index.getIndexedModules()) {
        if (result.has(module.uri)) {
            continue;
        }

        for (const token of module.lex?.tokens || []) {
            if (token.kind !== "string") {
                continue;
            }

            /*
             * Сравнивается имя файла, а не вся строка.
             *
             * `Import "sub/lib.mac";` ссылается на тот же файл, что и
             * `Import "lib.mac";`, но по целой строке не совпадал — и такой
             * файл в кандидаты не попадал вовсе.
             */
            const written = token.raw.slice(1, -1).trim().toLowerCase();
            const separator = Math.max(
                written.lastIndexOf("/"),
                written.lastIndexOf("\\")
            );

            if (names.includes(written.slice(separator + 1))) {
                result.add(module.uri);
                break;
            }
        }

        /* Открытый файл правят: `"lib" + ".mac"` каталог ещё не видел. */
        if (module.isOpen && GetMacroFileReferenceNamesFromTokens(
            module.lex.tokens
        ).some(name => names.includes(name))) {
            result.add(module.uri);
        }
    }

    return [...result].sort();
}

/** Имя модуля — имя файла без `.mac`; у `.inc` расширение входит в имя. */
function moduleNameOf(uri: string): string {
    try {
        const name = path.basename(uriToPath(uri));

        return isRslFileName(name) ? name.replace(/\.mac$/iu, "") : "";
    } catch (_error) {
        return "";
    }
}

/**
 * Текст файла и токены ТОЙ ЖЕ версии, если они уже есть.
 *
 * Открытый документ обычно уже разобран, и его поток токенов лежит в
 * модели. Лексировать тот же текст заново незачем: на файле 700 КБ это
 * несколько миллисекунд на каждый переименованный файл.
 *
 * Токены берутся только к своему тексту: модель отстающей версии сюда не
 * годится, поэтому сравнивается сам текст, а не номер версии.
 */
async function readSource(
    environment: IRslRenameEnvironment,
    uri: string
): Promise<IRenameSource | undefined> {
    const document = environment.getDocument(uri);
    const module = environment.index.getModule(uri);

    if (document) {
        const text = document.getText();

        return module?.source === text
            ? { text, tokens: module.lex.tokens, lineStarts: module.lex.lineStarts }
            : { text };
    }

    if (module?.source) {
        return {
            text: module.source,
            tokens: module.lex.tokens,
            lineStarts: module.lex.lineStarts
        };
    }

    try {
        return {
            text: decodeRslSourceText(await fs.readFile(uriToPath(uri)))
        };
    } catch (error) {
        environment.log?.(
            `Не удалось прочитать ${uri} для переименования: ${String(error)}`
        );

        return undefined;
    }
}

/**
 * Правки в одном файле.
 *
 * Правится ровно два вида ссылок: имя модуля внутри `Import` и первый
 * аргумент `ExecMacroFile`. Всё остальное — не ссылка: `MsgBox("lib.mac")`
 * это текст сообщения, а `library` — другое имя, и трогать их значило бы
 * менять работающий код при переименовании файла.
 */
function renameEditsIn(
    source: IRenameSource,
    index: WorkspaceIndex,
    rename: IRenameTask,
    /** Своя ли это процедура с именем ExecMacroFile. */
    isOwnCall: (offset: number) => boolean
): TextEdit[] {
    /* Готовые токены той же версии, иначе — лексируем сами. */
    const lex = source.tokens && source.lineStarts
        ? undefined
        : lexRsl(source.text, { includeTrivia: true });
    const tokens = source.tokens || lex!.tokens;
    const lineStarts = source.lineStarts || lex!.lineStarts;
    const edits: TextEdit[] = [];

    /* Строковые ссылки: только первый аргумент ExecMacroFile. */
    for (const reference of GetMacroFileReferencesFromTokens(
        tokens as IRslToken[]
    )) {
        const edit = fileReferenceEdit(reference, lineStarts, index, rename);

        if (edit && !isOwnCall(reference.callee.start)) {
            edits.push(edit);
        }
    }

    /*
     * Директивы Import разбирает общий механизм.
     *
     * Здесь была своя упрощённая машина состояний: «встретили слово
     * import — до точки с запятой правим совпавшие идентификаторы». Она
     * не видела строковую форму `Import "lib.mac";` и не знала про пути,
     * а поддерживаемый синтаксис Import с тех пор ушёл вперёд.
     */
    for (const target of GetImportDefinitionTargetsFromTokens(
        tokens as IRslToken[]
    )) {
        const edit = importNameEdit(
            source.text,
            lineStarts,
            target,
            index,
            rename
        );

        if (edit) {
            edits.push(edit);
        }
    }

    return edits;
}

/** Правка имени модуля в директиве Import: кавычки остаются как написаны. */
function importNameEdit(
    text: string,
    lineStarts: readonly number[],
    target: IImportDefinitionTarget,
    index: WorkspaceIndex,
    rename: IRenameTask
): TextEdit | undefined {
    const written = text.slice(target.nameStart, target.nameEnd);
    const next = renamedReference(written, index, rename);

    if (next === undefined) {
        return undefined;
    }

    const quoted = /["']/u.test(text.charAt(target.nameStart - 1));
    /* `Import lib;` → `Import "my-lib.mac";`: без кавычек такое не прочтётся. */
    const needsQuotes = !quoted &&
        isPlainModuleName(moduleNameOf(rename.oldUri)) &&
        !isPlainModuleName(moduleNameOf(rename.newUri));

    return TextEdit.replace(
        rangeAtOffsets(lineStarts, target.nameStart, target.nameEnd),
        needsQuotes ? rslImportText(next) : next
    );
}

/**
 * Своя процедура `Private Macro ExecMacroFile(s, t)` вправе делать со строкой
 * что угодно: это уже не имя файла.
 */
function isOwnCallIn(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    uri: string,
    text: string,
    offset: number
): boolean {
    const known = index.getModule(uri);

    return known?.isOpen && known.source === text
        ? isRslOwnCall(known, resolver, offset)
        : index.withTransientOpenModule(uri, text, module =>
            isRslOwnCall(module, resolver, offset));
}

/** Правка строковой ссылки на файл. */
function fileReferenceEdit(
    reference: IRslMacroFileReference,
    lineStarts: readonly number[],
    index: WorkspaceIndex,
    rename: IRenameTask
): TextEdit | undefined {
    const { written, start, end, token } = reference;
    const next = renamedReference(written, index, rename);

    /* `"lib" + ".mac"` становится одной строкой. */
    return next === undefined
        ? undefined
        : TextEdit.replace(
            rangeAtOffsets(lineStarts, start, end),
            token.raw[0] + next + token.raw[0]
        );
}

/**
 * Ссылка в новом написании; undefined — она не про этот файл или уже верна.
 *
 * Меняются имя и та часть записанного пути, которая совпадает с каталогом
 * файла. Разделители, расширение и начало пути остаются как написаны: в
 * `"..\\user\\loans\\x.mac"` начало — путь установки, в проекте его нет.
 */
function renamedReference(
    written: string,
    index: WorkspaceIndex,
    rename: IRenameTask
): string | undefined {
    const oldName = moduleNameOf(rename.oldUri);
    const newName = moduleNameOf(rename.newUri);

    /*
     * Пока состав проекта не обойдён, другой файл с этим именем может быть
     * ещё неизвестен: записанный путь обязан сойтись целиком.
     */
    if (!leadsTo(written, rename.oldUri, rename.homonyms) ||
        !index.workspaceFilesReady && !fitsWrittenPath(written, rename.oldUri)) {
        return undefined;
    }

    const at = Math.max(written.lastIndexOf("/"), written.lastIndexOf("\\")) + 1;
    /* `lib.mac` → `lib.inc`: новое расширение уже в имени. */
    const extension = oldName !== newName && isRslFileName(newName)
        ? ""
        : /\.mac\s*$/iu.exec(written)?.[0] || "";
    const next = movedDirectory(written.slice(0, at), rename) + (
        /* Файл только перенесли: имя остаётся как написано. */
        oldName === newName
            ? written.slice(at, written.length - extension.length)
            : newName
    ) + extension;

    if (next === written) {
        return undefined;
    }

    if (!leadsTo(next, rename.newUri, rename.namesakes)) {
        rename.skipped++;
        return undefined;
    }

    return next;
}

/**
 * Лежит ли файл по пути, записанному в ссылке; `..` в начале не в счёт.
 *
 * Сравниваются все каталоги: `b/common/lib` и `a/common/lib` — разные файлы.
 */
function fitsWrittenPath(written: string, uri: string): boolean {
    const target = normalizeModuleName(decodeRslModulePath(written))
        .replace(/^(?:\.*\/)+/u, "");

    return uriPathKey(uri).endsWith("/" + target);
}

/**
 * Ведёт ли ссылка именно к этому файлу, когда рядом есть одноимённые.
 *
 * Правила те же, что у настоящего Import, но список файлов свой: до
 * переименования или после него.
 */
function leadsTo(
    written: string,
    uri: string,
    others: readonly string[]
): boolean {
    const found = resolveByModuleName(
        written,
        new Map([[
            normalizeModuleName(moduleNameOf(uri)),
            new Set([uri, ...others])
        ]]),
        item => item
    );

    return found.kind === "resolved" && found.value === uri;
}

/** Записанный каталог ссылки после переноса файла. */
function movedDirectory(written: string, rename: IRslFileRename): string {
    const names = written.split(/[\\/]+/u).slice(0, -1);
    const oldPath = directoriesOf(rename.oldUri);
    const newPath = directoriesOf(rename.newUri);
    let matched = 0;

    while (
        matched < names.length &&
        matched < oldPath.length &&
        names[names.length - 1 - matched].toLowerCase() ===
            oldPath[oldPath.length - 1 - matched].toLowerCase()
    ) {
        matched++;
    }

    if (matched === 0) {
        return written;
    }

    const base = oldPath.slice(0, oldPath.length - matched);
    const inside = base.every((name, at) =>
        name.toLowerCase() === newPath[at]?.toLowerCase());
    const moved = inside
        ? newPath.slice(base.length)
        /* Файл ушёл из общего каталога: пишется столько же уровней. */
        : newPath.slice(-matched);

    if (moved.join("/").toLowerCase() ===
        names.slice(-matched).join("/").toLowerCase()) {
        return written;
    }

    const separator = /[\\/]+/u.exec(written)?.[0] || "/";

    return [...names.slice(0, -matched), ...moved]
        .map(name => name + separator)
        .join("");
}

/** Каталоги файла от корня диска. */
function directoriesOf(uri: string): string[] {
    return path.dirname(uriToPath(uri)).split(/[\\/]+/u).filter(Boolean);
}
