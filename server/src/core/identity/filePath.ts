import * as fs from "fs";
import * as path from "path";
import { fileURLToPath, pathToFileURL } from "url";

/**
 * Единственное место, где путь входит в плагин и становится URI.
 *
 * Windows считает `D:\Mac\a.mac`, `d:/mac/A.MAC` и `d:\Mac\.\a.mac` одним
 * файлом, а ключи индекса, отпечатки замечаний и пути в отчётах — строки, и
 * для них это три разных файла. Поэтому написание приводится один раз, на
 * входе, и дальше строка у файла одна:
 *
 *   canonicalPath — путь, пришедший снаружи: параметр команды, корень
 *                   проекта, имя файла от агента;
 *   absolutePath  — путь, составленный из уже приведённого: диск не читает;
 *   pathToUri, uriToPath — перевод туда и обратно.
 *
 * Вызывать pathToFileURL и fileURLToPath в обход них нельзя: за этим следит
 * tests/source-hygiene. Сравнивать файлы — по-прежнему через uriKey.
 */

const windows = process.platform === "win32";

/** Буква диска — малая, как у VS Code: его сохранённые индексы остаются годны. */
function lowerDrive(value: string): string {
    return windows && /^[A-Z]:/u.test(value)
        ? value[0].toLowerCase() + value.slice(1)
        : value;
}

/** Полный путь без «.», «..» и с одной буквой диска. */
export function absolutePath(...parts: string[]): string {
    return lowerDrive(path.resolve(...parts));
}

/**
 * Полный путь в том написании, в каком он лежит на диске.
 *
 * От настоящего пути берётся только регистр. Если путь ведёт через ссылку или
 * подключённый диск, остаётся написанный: `h:\Mac` не должен превратиться в
 * сетевой адрес. Файла нет — путь тоже остаётся как есть.
 */
export function canonicalPath(...parts: string[]): string {
    const written = absolutePath(...parts);

    if (!windows) {
        return written;
    }

    try {
        const real = lowerDrive(fs.realpathSync.native(written));

        return real.toLowerCase() === written.toLowerCase() ? real : written;
    } catch (_error) {
        return written;
    }
}

export function pathToUri(file: string): string {
    return pathToFileURL(lowerDrive(file)).toString();
}

/** Путь файла по его URI; не file: — исключение, как у fileURLToPath. */
export function uriToPath(uri: string): string {
    return lowerDrive(fileURLToPath(uri));
}

/** То же для любого URI: у untitled: и испорченного пути нет. */
export function filePathOfUri(uri: string): string | undefined {
    try {
        return uriToPath(uri);
    } catch (_error) {
        return undefined;
    }
}
