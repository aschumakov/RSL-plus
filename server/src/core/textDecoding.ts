/**
 * Декодирование исходников RSL с диска.
 *
 * Макросы RS-Bank хранятся либо в UTF-8, либо в CP866 — это OEM-кодировка DOS,
 * в которой платформа работала исторически. На реальном репозитории из 5816
 * файлов 4286 (74%) не читаются как UTF-8.
 *
 * Прежде файл всегда декодировался как UTF-8, и для этих трёх четвертей каждая
 * кириллическая буква превращалась в символ замены. Отсюда следовало всё
 * остальное: `Macro НоваяОперация` становился `Macro ????????????`, то есть
 * имя переставало быть идентификатором. Символы импортированного модуля с
 * русскими именами не находились ни переходом, ни автодополнением, ни выводом
 * типов, а компактные сводки и дисковый индекс запоминали этот мусор.
 *
 * Открытые в редакторе документы приходят от VS Code уже декодированными и
 * этого пути не касаются.
 */

/**
 * Верхняя половина CP866: байты 0x80..0xFF.
 *
 * Таблица выписана целиком, а не вычисляется арифметикой. Кириллица в CP866
 * действительно идёт подряд тремя кусками, и на них соблазнительно обойтись
 * формулой — но между ними лежат 48 символов псевдографики, порядок которых
 * произвольный. Формула давала для них другие символы: рамки в комментариях
 * и строковых литералах превращались в посторонние знаки, а проверка,
 * смотревшая только на кириллицу, этого не замечала.
 */
const CP866_HIGH: readonly number[] = Object.freeze([
    /* 0x80 */ 0x0410, 0x0411, 0x0412, 0x0413, 0x0414, 0x0415, 0x0416, 0x0417,
    /* 0x88 */ 0x0418, 0x0419, 0x041A, 0x041B, 0x041C, 0x041D, 0x041E, 0x041F,
    /* 0x90 */ 0x0420, 0x0421, 0x0422, 0x0423, 0x0424, 0x0425, 0x0426, 0x0427,
    /* 0x98 */ 0x0428, 0x0429, 0x042A, 0x042B, 0x042C, 0x042D, 0x042E, 0x042F,
    /* 0xA0 */ 0x0430, 0x0431, 0x0432, 0x0433, 0x0434, 0x0435, 0x0436, 0x0437,
    /* 0xA8 */ 0x0438, 0x0439, 0x043A, 0x043B, 0x043C, 0x043D, 0x043E, 0x043F,
    /* 0xB0 */ 0x2591, 0x2592, 0x2593, 0x2502, 0x2524, 0x2561, 0x2562, 0x2556,
    /* 0xB8 */ 0x2555, 0x2563, 0x2551, 0x2557, 0x255D, 0x255C, 0x255B, 0x2510,
    /* 0xC0 */ 0x2514, 0x2534, 0x252C, 0x251C, 0x2500, 0x253C, 0x255E, 0x255F,
    /* 0xC8 */ 0x255A, 0x2554, 0x2569, 0x2566, 0x2560, 0x2550, 0x256C, 0x2567,
    /* 0xD0 */ 0x2568, 0x2564, 0x2565, 0x2559, 0x2558, 0x2552, 0x2553, 0x256B,
    /* 0xD8 */ 0x256A, 0x2518, 0x250C, 0x2588, 0x2584, 0x258C, 0x2590, 0x2580,
    /* 0xE0 */ 0x0440, 0x0441, 0x0442, 0x0443, 0x0444, 0x0445, 0x0446, 0x0447,
    /* 0xE8 */ 0x0448, 0x0449, 0x044A, 0x044B, 0x044C, 0x044D, 0x044E, 0x044F,
    /* 0xF0 */ 0x0401, 0x0451, 0x0404, 0x0454, 0x0407, 0x0457, 0x040E, 0x045E,
    /* 0xF8 */ 0x00B0, 0x2219, 0x00B7, 0x221A, 0x2116, 0x00A4, 0x25A0, 0x00A0
]);

export type RslSourceEncoding = "utf8" | "cp866" | "utf16";

export interface IRslDecodedSource {
    text: string;
    encoding: RslSourceEncoding;
}

function decodeCp866(buffer: Buffer): string {
    let first = 0;

    while (first < buffer.length && buffer[first] < 0x80) {
        first++;
    }

    /* Только латиница: строка остаётся однобайтовой и вдвое легче. */
    if (first === buffer.length) {
        return buffer.toString("latin1");
    }

    /*
     * Один байт — один символ: на этом держится совпадение смещений.
     *
     * Символы пишутся сразу в UTF-16, а не собираются из строк по одному:
     * поиск ссылок читает весь проект, и сборка занимала в нём 2,2 с из 6.
     */
    const units = Buffer.allocUnsafe(buffer.length * 2);

    for (let index = 0; index < buffer.length; index++) {
        const byte = buffer[index];
        const code = byte < 0x80 ? byte : CP866_HIGH[byte - 0x80];

        units[index * 2] = code & 0xFF;
        units[index * 2 + 1] = code >> 8;
    }

    return units.toString("utf16le");
}

let cp866Bytes: Map<number, number> | undefined;

/** Байт CP866 для символа; undefined — в этой кодировке его нет. */
export function cp866ByteOf(code: number): number | undefined {
    if (code < 0x80) {
        return code;
    }

    if (!cp866Bytes) {
        cp866Bytes = new Map(CP866_HIGH.map((unit, at) => [unit, at + 0x80]));
    }

    return cp866Bytes.get(code);
}

/**
 * Текст файла в UTF-16 по его BOM.
 *
 * Такие макросы встречаются: в проверенном репозитории их 10 из 5825. Без этого
 * файл читался побайтно — между буквами оказывались нулевые символы, и
 * содержимое не разбиралось вовсе: ни подсветка, ни подсказки, ни Problems по
 * нему не работали.
 */
function decodeUtf16(buffer: Buffer): string | undefined {
    if (buffer.length < 2) {
        return undefined;
    }

    const littleEndian = buffer[0] === 0xFF && buffer[1] === 0xFE;
    const bigEndian = buffer[0] === 0xFE && buffer[1] === 0xFF;

    if (!littleEndian && !bigEndian) {
        return undefined;
    }

    /*
     * Последний символ может быть оборван: файл записан не до конца или испорчен.
     * Неполная пара байтов отбрасывается — иначе swap16 бросает RangeError, и
     * вместе с чтением файла срывается индексация всего модуля.
     */
    const body = buffer.subarray(2, buffer.length - (buffer.length % 2));

    if (littleEndian) {
        return body.toString("utf16le");
    }

    /* Big-endian: Node умеет только LE, поэтому байты меняются местами. */
    const swapped = Buffer.from(body);
    swapped.swap16();

    return swapped.toString("utf16le");
}

/**
 * Исходник и кодировка, в которой он оказался записан.
 *
 * Правило простое и совпадает с принятым в репозитории банка: есть BOM —
 * читаем по нему, нет BOM — CP866. Прежде файл без BOM сначала проверялся на
 * корректный UTF-8, и такая догадка меняла смысл: файл без BOM, случайно
 * оказавшийся корректным UTF-8, читался как UTF-8, хотя по соглашению он
 * CP866.
 */
export function decodeRslSource(buffer: Buffer): IRslDecodedSource {
    /* BOM снимается: иначе он попадёт в текст первым символом. */
    if (
        buffer.length >= 3 &&
        buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF
    ) {
        return {
            text: buffer.toString("utf8", 3),
            encoding: "utf8"
        };
    }

    /*
     * BOM UTF-16 — тоже BOM. По соглашению таких файлов быть не должно, но в
     * проверенном репозитории их 10, и прочитанные как CP866 они дают
     * бессмыслицу: между буквами стоят нулевые символы.
     */
    const utf16 = decodeUtf16(buffer);

    if (utf16 !== undefined) {
        return { text: utf16, encoding: "utf16" };
    }

    return { text: decodeCp866(buffer), encoding: "cp866" };
}

/** Текст без сведений о кодировке — для мест, которым она безразлична. */
export function decodeRslSourceText(buffer: Buffer): string {
    return decodeRslSource(buffer).text;
}

/** Русская буква UTF-8, прочитанная как CP866: «Р» и «С» становятся рамкой. */
const UTF8_READ_AS_CP866 = /[\u2568\u2564][^\u0000-\u007F]/gu;

/**
 * Где в тексте буквы UTF-8, прочитанные как CP866; undefined — их нет.
 *
 * Решает весь файл, а не одна пара знаков: рамки в отчётах рисуют теми же
 * символами. Если каждый знак вне ASCII складывается в верный UTF-8, это не
 * совпадение: в тексте CP866 ломает его уже первая русская буква.
 */
export function utf8ReadAsCp866(text: string): number[] | undefined {
    const places = [...text.matchAll(UTF8_READ_AS_CP866)].map(match => match.index);

    if (places.length < 2) {
        return undefined;
    }

    let left = 0;

    for (let at = 0; at < text.length; at++) {
        const code = text.charCodeAt(at);

        if (code < 0x80 && left === 0) {
            continue;
        }

        const byte = cp866ByteOf(code);

        if (byte === undefined || (byte & 0xC0) === 0x80 !== left > 0) {
            return undefined;
        }

        left = left > 0
            ? left - 1
            : byte >= 0xF0 ? 3 : byte >= 0xE0 ? 2 : byte >= 0xC2 ? 1 : 0;
    }

    return left === 0 ? places : undefined;
}

/**
 * Похож ли текст на двоичные данные, а не на исходник макроса.
 *
 * В рабочем проекте лежит XLSX с расширением `.mac`: разобранный как текст,
 * он давал 78 ошибок разбора. Признак — сигнатура архива или документа в
 * начале файла либо доля нулевых символов выше 1 %.
 *
 * Просто «есть нулевой символ» не годится: в трёх рабочих макросах проекта
 * встречается по одному нулевому байту (0,01 % файла), у XLSX их 11 %.
 * Файлы UTF-16 нулей после декодирования не содержат.
 */
export function isRslBinaryText(text: string): boolean {
    if (
        text.startsWith("PK\u0003\u0004") ||
        text.startsWith("%PDF-")
    ) {
        return true;
    }

    const sample = Math.min(text.length, 65536);

    if (sample === 0) {
        return false;
    }

    let zeros = 0;

    for (let at = 0; at < sample; at++) {
        if (text.charCodeAt(at) === 0) {
            zeros++;
        }
    }

    return zeros / sample > 0.01;
}
