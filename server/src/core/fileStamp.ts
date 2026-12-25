import * as fs from "fs";

import { uriToPath } from "./identity/filePath";

/** Время изменения и размер файла. */
export interface IRslFileStamp {
    mtimeMs: number;
    size: number;
}

/** Сколько раз перечитывать файл, который меняют прямо сейчас. */
const READ_ATTEMPTS = 3;

export function isSameFileStamp(
    left: IRslFileStamp,
    right: IRslFileStamp
): boolean {
    return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

/**
 * Файл вместе с отметкой именно этого содержимого.
 *
 * Отметка, спрошенная позже, может оказаться от следующей правки: старый
 * состав с новой датой ничем не отличить от верного. Поэтому она снимается до
 * и после чтения. stamp нет — файл меняют без остановки, и сохранять
 * прочитанное нельзя.
 *
 * @param before отметка, если её только что сняли.
 */
export async function readStampedFile(
    filePath: string,
    before?: IRslFileStamp
): Promise<{ content: Buffer; stamp?: IRslFileStamp }> {
    let known = before || await fs.promises.stat(filePath);

    for (let attempt = 1; ; attempt++) {
        const content = await fs.promises.readFile(filePath);
        const after = await fs.promises.stat(filePath);

        if (isSameFileStamp(known, after)) {
            return {
                content, stamp: { mtimeMs: after.mtimeMs, size: after.size }
            };
        }

        if (attempt === READ_ATTEMPTS) {
            return { content };
        }

        known = after;
    }
}

/**
 * Отметка файла на диске: время изменения и размер.
 *
 * По ней каталог и хранилище ссылок решают, годится ли сохранённая запись.
 * Нет файла или URI не файловый — undefined. К уже прочитанному тексту её не
 * прикладывают: см. readStampedFile.
 */
export async function readFileStamp(
    uri: string
): Promise<IRslFileStamp | undefined> {
    let filePath: string;

    try {
        filePath = uriToPath(uri);
    } catch {
        return undefined;
    }

    try {
        const stat = await fs.promises.stat(filePath);

        return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
        return undefined;
    }
}

/**
 * Номер корзины для ключа: FNV-1a по символам.
 *
 * Раскладка записей по файлам корзин на диске зависит от этой формулы —
 * менять её нельзя без смены версии хранилища. Граф ссылок считает свою
 * корзину чуть иначе (без знака) и потому этой функцией не пользуется.
 */
export function stableBucket(key: string, buckets: number): number {
    let hash = 2166136261;

    for (let at = 0; at < key.length; at++) {
        hash ^= key.charCodeAt(at);
        hash = Math.imul(hash, 16777619);
    }

    return Math.abs(hash) % buckets;
}
