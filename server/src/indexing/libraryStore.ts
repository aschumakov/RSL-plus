/*
 * Что известно о модулях библиотек между запусками командной строки.
 *
 * Поставка меняется раз в несколько месяцев, а читалась в каждом запросе:
 * 550 подключённых модулей — секунда, поиск имени по всей поставке — пять
 * секунд, и то лишь по её части. Записи сверяются по дате и размеру файла.
 */

import * as fs from "fs";
import * as path from "path";

import { rslOwnedDeclarations } from "../analysis/declarationPath";
import type { IRslDottedName } from "../analysis/declarationPath";
import { type IRslFileStamp, isSameFileStamp, readStampedFile } from "../core/fileStamp";
import { pathToUri } from "../core/identity/filePath";
import { readRslIndexManifest, RSL_INDEX_FILES } from "../core/indexDirectory";
import { readRslAhead } from "../core/readAhead";
import { normalizeIdentifier } from "../parsing/lexer";
import { RSL_CATALOG_STORE_VERSION, type IRslCatalogRecord } from "./catalogStore";

/** Меняется и вместе с составом записи: он тот же, что у файлов проекта. */
const VERSION = RSL_CATALOG_STORE_VERSION + ":1";
const STAT_BATCH = 256;

/** Состав модулей, до которых проект доходит через Import. */
export function readLibraryRecords(indexDirectory: string): IRslCatalogRecord[] {
    return load<IRslCatalogRecord>(indexDirectory, RSL_INDEX_FILES.libraryRecords);
}

export function saveLibraryRecords(
    indexDirectory: string,
    records: readonly IRslCatalogRecord[]
): void {
    save(indexDirectory, RSL_INDEX_FILES.libraryRecords, records);
}

interface INamedFile {
    uri: string;
    stamp: IRslFileStamp;
    /** Имена по одному в строке: «имя» или «класс.член». */
    names: string;
}

export interface ILibraryNameAnswer {
    /** Файлы, где имя, похоже, объявлено: ответ сверяют по составу файла. */
    files: string[];
    /** Сколько файлов известно; меньше всех — библиотека просмотрена частью. */
    known: number;
}

/**
 * Объявленные имена всех файлов библиотек: указатель растёт с каждым вопросом.
 *
 * Читать поставку целиком ради одного ответа долго, поэтому за один раз
 * читается сколько успевается, а прочитанное остаётся на диске.
 */
export class RslLibraryNames {
    private known: Map<string, INamedFile> | undefined;

    constructor(
        private readonly indexDirectory: string,
        private readonly recordOf: (
            file: string, stamp: IRslFileStamp, content: Buffer
        ) => IRslCatalogRecord
    ) {}

    async find(
        files: readonly string[],
        wanted: IRslDottedName,
        budgetMs: number
    ): Promise<ILibraryNameAnswer> {
        const fresh = await this.refresh(files, budgetMs);
        const line = wanted.owner
            ? wanted.owner + "." + wanted.name + "\n"
            : "\n" + wanted.name + "\n";

        return {
            files: files.filter(file =>
                this.known?.get(pathToUri(file))?.names.includes(line)),
            known: fresh
        };
    }

    /** Сверить и дочитать, сколько успеется; ответ — сколько файлов известно. */
    private async refresh(files: readonly string[], budgetMs: number): Promise<number> {
        const known = this.known ??= new Map(
            load<INamedFile>(this.indexDirectory, RSL_INDEX_FILES.libraryNames)
                .map(item => [item.uri, item])
        );
        const deadline = Date.now() + budgetMs;
        const unknown: string[] = [];
        let fresh = 0;

        for (
            let at = 0;
            at < files.length && Date.now() < deadline;
            at += STAT_BATCH
        ) {
            await Promise.all(files.slice(at, at + STAT_BATCH).map(async file => {
                const saved = known.get(pathToUri(file));
                const stamp = saved &&
                    await fs.promises.stat(file).catch(() => undefined);

                if (stamp && isSameFileStamp(stamp, saved!.stamp)) {
                    fresh++;
                } else {
                    unknown.push(file);
                }
            }));
        }

        let read = 0;

        for await (const { item: file, value } of readRslAhead(
            unknown, name => readStampedFile(name).catch(() => undefined)
        )) {
            /* Нечитаемый файл просмотрен: ответить по нему нечего. */
            fresh++;

            if (value?.stamp) {
                read++;
                known.set(pathToUri(file), {
                    uri: pathToUri(file),
                    stamp: value.stamp,
                    names: namesOf(this.recordOf(file, value.stamp, value.content))
                });
            } else {
                known.delete(pathToUri(file));
            }

            if (Date.now() > deadline) {
                break;
            }
        }

        if (read > 0) {
            save(this.indexDirectory, RSL_INDEX_FILES.libraryNames, [...known.values()]);
        }

        return fresh;
    }
}

/** Переменных верхнего уровня нет: о них по библиотекам не отвечают. */
function namesOf(record: IRslCatalogRecord): string {
    const names = new Set<string>();

    for (const { declaration, container, isPrivate } of
        rslOwnedDeclarations(record.declarations)) {
        if (!isPrivate && (container || declaration.kind !== "variable")) {
            names.add(normalizeIdentifier(
                (container && container + ".") + declaration.name
            ));
        }
    }

    return "\n" + [...names].join("\n") + "\n";
}

function load<T>(indexDirectory: string, name: string): T[] {
    try {
        const saved = JSON.parse(
            fs.readFileSync(path.join(indexDirectory, name), "utf8")
        ) as { version?: string; items?: T[] };

        return saved.version === VERSION && Array.isArray(saved.items)
            ? saved.items : [];
    } catch (_error) {
        return [];
    }
}

/**
 * Записать, если у проекта есть индекс.
 *
 * Блокировка индекса не нужна: сервер редактора держит её всё время, а этих
 * файлов не пишет. Две командные строки пишут каждая свой временный файл.
 */
function save(indexDirectory: string, name: string, items: readonly unknown[]): void {
    if (!readRslIndexManifest(indexDirectory)) {
        return;
    }

    const target = path.join(indexDirectory, name);
    const temporary = target + "." + process.pid + ".tmp";

    try {
        fs.writeFileSync(temporary, JSON.stringify({ version: VERSION, items }));
        fs.renameSync(temporary, target);
    } catch (_error) {
        /* Не сохранилось — следующий запуск прочитает файлы сам. */
        fs.rmSync(temporary, { force: true });
    }
}
