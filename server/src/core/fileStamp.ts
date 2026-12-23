import * as fs from "fs";

import { uriToPath } from "./identity/filePath";

/**
 * Отметка файла на диске: время изменения и размер.
 *
 * По ней каталог и хранилище ссылок решают, годится ли сохранённая запись.
 * Нет файла или URI не файловый — undefined.
 */
export async function readFileStamp(
    uri: string
): Promise<{ mtimeMs: number; size: number } | undefined> {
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
