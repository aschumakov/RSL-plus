import * as path from "path";

import { uriToPath } from "./identity/filePath";

/**
 * Имя файла по URI, раскодированное: `bs card.mac`, а не `bs%20card.mac`.
 *
 * Прежде у каждого места была своя копия, и одни раскодировали имя, а
 * другие — нет: имя модуля с пробелом или кириллицей не совпадало с
 * именем в Import.
 */
export function uriFileName(uri: string): string {
    try {
        return path.basename(uriToPath(uri));
    } catch {
        let text = uri.split(/[?#]/u)[0];

        try {
            text = decodeURIComponent(text);
        } catch {
            /* Битая кодировка: оставляем как есть. */
        }

        return path.posix.basename(text.replace(/\\/gu, "/"));
    }
}

/** Имя модуля по URI: имя файла без расширения. */
export function uriModuleName(uri: string): string {
    const name = uriFileName(uri);
    const dot = name.lastIndexOf(".");

    return dot <= 0 ? name : name.slice(0, dot);
}
