import * as fs from "fs";

import { clip } from "./accountNumbers";
import {
    cp866ByteOf,
    decodeRslSource,
    isRslBinaryText,
    type RslSourceEncoding
} from "./textDecoding";

/**
 * Чтение и правка файла .mac в его собственной кодировке.
 *
 * Правка пишет файл так же, как он был записан: та же кодировка, тот же BOM,
 * те же концы строк. Кодировка определяется так же, как у анализатора, —
 * агент видит ровно тот текст, по которому отвечает индекс.
 */

export interface IRslMacFile {
    text: string;
    encoding: RslSourceEncoding;
    /** BOM как он лежит в файле: UTF-16 бывает и big-endian. */
    bom: Buffer;
    eol: "\r\n" | "\n";
}

export interface IRslMacEdit {
    old: string;
    new: string;
    /** Сколько раз old обязан встретиться; по умолчанию один. */
    count?: number;
    /** Место вместо old: например, процедура целиком; text — вместо new. */
    place?: (text: string) => { start: number; end: number; text: string };
}

export interface IRslMacEditResult {
    file: IRslMacFile;
    /** Текст до правки. */
    before: string;
    /** Строка первой замены, с 1. */
    line: number;
    /** Сколько строк занял новый текст. */
    lines: number;
    replaced: number;
}

export function loadRslMacFile(path: string): IRslMacFile {
    const bytes = fs.readFileSync(path);
    const { text, encoding } = decodeRslSource(bytes);

    if (isRslBinaryText(text)) {
        throw new Error("файл двоичный, это не исходник RSL");
    }

    const crlf = (text.match(/\r\n/gu) || []).length;
    const lf = (text.match(/\n/gu) || []).length - crlf;

    return {
        text,
        encoding,
        bom: Buffer.from(bytes.subarray(
            0,
            encoding === "cp866" ? 0 : encoding === "utf8" ? 3 : 2
        )),
        eol: crlf >= lf ? "\r\n" : "\n"
    };
}

/** Текст в байты той же кодировки; символ, которого в ней нет, — ошибка. */
export function encodeRslMacText(
    text: string,
    file: Pick<IRslMacFile, "encoding" | "bom">
): Buffer {
    if (file.encoding === "utf8") {
        return Buffer.concat([file.bom, Buffer.from(text, "utf8")]);
    }

    if (file.encoding === "utf16") {
        const body = Buffer.from(text, "utf16le");

        return Buffer.concat([
            file.bom,
            file.bom[0] === 0xFE ? body.swap16() : body
        ]);
    }

    const bytes = Buffer.allocUnsafe(text.length);

    for (let at = 0; at < text.length; at++) {
        const byte = cp866ByteOf(text.charCodeAt(at));

        if (byte === undefined) {
            throw new Error(
                "символ «" + String.fromCodePoint(text.codePointAt(at) || 0) +
                "» нельзя записать в CP866, файл не изменён"
            );
        }

        bytes[at] = byte;
    }

    return bytes;
}

/**
 * Строки файла с самым редким словом из old — чтобы агент поправил old
 * сразу, а не перечитывал файл. Частый случай: old взят из сигнатуры,
 * которую показал поиск (`const X = ""`), а в файле это строка списка.
 */
function similarLines(text: string, old: string): string {
    const lines = text.split(/\r?\n/u);
    const words = [...new Set(old.match(/[\p{L}_][\p{L}\p{N}_]{3,}/gu) || [])];
    let best: number[] | undefined;
    let bestWord = "";

    /* Реже — лучше; при равенстве длиннее: имя, а не ключевое слово. */
    for (const word of words) {
        const pattern = word.toLowerCase();
        const found: number[] = [];

        lines.forEach((line, at) => {
            if (line.toLowerCase().includes(pattern)) {
                found.push(at);
            }
        });

        if (found.length > 0 && (
            !best || found.length < best.length ||
            found.length === best.length && word.length > bestWord.length
        )) {
            best = found;
            bestWord = word;
        }
    }

    if (!best) {
        return "";
    }

    return "\nПохожие строки:" + best.slice(0, 3).map(at =>
        "\n" + (at + 1) + "\t" + clip(lines[at].trimEnd(), 160)
    ).join("");
}

export function editRslMacFile(
    path: string,
    edit: IRslMacEdit
): IRslMacEditResult {
    const file = loadRslMacFile(path);

    /*
     * Файл, который не переживает чтение и запись без изменений (оборванный
     * UTF-16, неверный UTF-8), править нельзя: испортились бы чужие строки.
     */
    if (!encodeRslMacText(file.text, file).equals(fs.readFileSync(path))) {
        throw new Error("в файле повреждена кодировка, правка испортит его");
    }

    /* Концы строк правки — как в файле. */
    const fit = (value: string): string =>
        value.replace(/\r?\n/gu, () => file.eol);
    const oldText = fit(edit.old);
    const place = edit.place?.(file.text);
    const newText = fit(place?.text ?? edit.new);
    const parts = place
        ? [file.text.slice(0, place.start), file.text.slice(place.end)]
        : file.text.split(oldText);
    const replaced = parts.length - 1;
    const expected = edit.count ?? 1;

    if (replaced !== expected) {
        throw new Error(
            "old найден " + replaced + " раз, ожидалось " + expected +
            (replaced === 0
                ? ": сверьте текст и отступы с файлом"
                : ": добавьте в old соседние строки или задайте count") +
            ". Файл не изменён" +
            (replaced === 0 && !place ? similarLines(file.text, edit.old) : "")
        );
    }

    const text = parts.join(newText);

    writeAtomically(path, encodeRslMacText(text, file));

    return {
        file: { ...file, text },
        before: file.text,
        line: parts[0].split("\n").length,
        lines: newText.split("\n").length,
        replaced
    };
}

/** Новый файл — по соглашению проекта: CP866 без BOM, CRLF. */
export function createRslMacFile(path: string, text: string): IRslMacFile {
    const file: IRslMacFile = {
        text: text.replace(/\r?\n/gu, "\r\n"),
        encoding: "cp866",
        bom: Buffer.alloc(0),
        eol: "\r\n"
    };

    /* wx: файл, появившийся между проверкой и записью, не затирается. */
    fs.writeFileSync(path, encodeRslMacText(file.text, file), { flag: "wx" });

    return file;
}

function writeAtomically(path: string, bytes: Buffer): void {
    /* По ссылке меняется сам файл, а не ссылка на него. */
    const target = fs.realpathSync(path);
    const temporary = target + ".rsl-plus." + process.pid + ".tmp";
    const { mode } = fs.statSync(target);

    /* Переименование заменило бы и файл, который запрещено менять. */
    try {
        fs.accessSync(target, fs.constants.W_OK);
    } catch (_error) {
        throw new Error("файл доступен только для чтения. Файл не изменён");
    }

    try {
        fs.writeFileSync(temporary, bytes);
        /* Права — прежние: у нового файла они были бы по умолчанию. */
        fs.chmodSync(temporary, mode);
        fs.renameSync(temporary, target);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}
