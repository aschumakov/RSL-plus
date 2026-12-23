import * as fs from "fs";

import { uriToPath } from "../core/identity/filePath";
import { decodeRslSource } from "../core/textDecoding";

/**
 * Текст с диска вместо присланного клиентом с символами замены.
 *
 * Только если файл на диске не в UTF-8 и в нём столько же строк: иначе
 * клиент прислал правку, которой на диске ещё нет, и она важнее.
 */
export function textFromDiskIfMangled(
    uri: string,
    text: string,
    log: (message: string) => void
): string {
    if (!text.includes("\uFFFD")) {
        return text;
    }

    try {
        const decoded = decodeRslSource(fs.readFileSync(uriToPath(uri)));
        const lines = (value: string): number => value.split(/\r\n|\r|\n/u).length;

        if (decoded.encoding !== "utf8" && lines(decoded.text) === lines(text)) {
            log(
                "Клиент прислал " + uri + " как UTF-8, файл в " +
                decoded.encoding.toUpperCase() + ": текст взят с диска"
            );

            return decoded.text;
        }
    } catch (_error) {
        /* Файла на диске нет — сравнивать не с чем. */
    }

    return text;
}

/**
 * Текст пришёл не в той кодировке.
 *
 * Клиент, не знающий о CP866, читает файл как UTF-8, и кириллица
 * приходит знаками замены U+FFFD. Подменить текст сервер не может: позиции
 * клиента считаются в его строке, а она короче — тройка байт CP866 бывает
 * корректной последовательностью UTF-8 и становится одним символом. Поэтому
 * об этом говорится в журнале: имена с кириллицей такой клиент не найдёт.
 */
export function reportClientEncoding(
    uri: string,
    text: string,
    log: (message: string) => void
): void {
    if (text.includes("\uFFFD")) {
        log(
            "Клиент прислал " + uri + " с символами замены, текст с диска " +
            "не подошёл. Имена с кириллицей в нём не найдутся"
        );
    }
}
