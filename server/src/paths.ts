import * as fs from "fs";
import * as path from "path";

/*
 * Пути к файлам, которые сервер читает в runtime.
 *
 * Раскладок на диске две:
 *   1) сборка tsc      — server/out/<подкаталог>/<модуль>.js
 *   2) bundle для VSIX — весь сервер в одном server/out/server.js
 *
 * У модуля в подкаталоге __dirname в этих раскладках разный, поэтому
 * фиксированное "../.." из features/ верно только в одной из них: в bundle
 * оно уезжает на уровень выше и файл молча не находится.
 *
 * Этот модуль лежит в корне server/src, то есть компилируется в
 * server/out/paths.js, а при сборке bundle его код попадает в
 * server/out/server.js — в обоих случаях __dirname равен server/out. Это и
 * есть инвариант, на который здесь опираются вычисления путей. Bundle обязан
 * складывать server.js именно в server/out (см. build/bundle.js).
 */

/*
 * Третья раскладка — bundle командной строки bin/rsl-plus-cli.js. Там
 * __dirname равен bin, и корень расширения на уровень выше, а не на два:
 * с "../.." каталог модулей платформы искался рядом с расширением и в
 * опубликованной команде не находился.
 */
const EXTENSION_ROOT = path.basename(__dirname) === "bin"
    ? path.resolve(__dirname, "..")
    : path.resolve(__dirname, "..", "..");

/** Корень расширения: там лежат package.json и standard-handlers.json. */
export function resolveExtensionFile(relativePath: string): string {
    return path.resolve(EXTENSION_ROOT, relativePath);
}

/**
 * Файл рядом с выходом сервера — например скрипт worker'а.
 *
 * Bundle обязан складывать worker по тому же относительному пути, что и tsc
 * (build/bundle.js: server/out/indexing/compactModuleWorker.js), иначе здесь
 * пришлось бы угадывать раскладку проверками существования файла.
 */
export function resolveServerOutFile(relativePath: string): string {
    return path.join(__dirname, relativePath);
}

/** Версия расширения из package.json; пустая, если файл не читается. */
export function readPluginVersion(): string {
    try {
        return String(JSON.parse(fs.readFileSync(
            resolveExtensionFile("package.json"),
            "utf8"
        )).version || "");
    } catch (_error) {
        return "";
    }
}
