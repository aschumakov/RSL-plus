"use strict";

/*
 * Чтение и правка файлов .mac в их собственной кодировке.
 *
 * В рабочем проекте три кодировки: CP866 (большинство), UTF-8 (часть с
 * BOM) и UTF-16 LE. Read показывает CP866 символами замены, а Edit и Write
 * такой файл менять отказываются. Этот скрипт читает любой из трёх и пишет
 * обратно в той же кодировке, с тем же BOM и теми же концами строк.
 *
 *   mac.js info    <файл>                      кодировка, BOM, концы строк, строк
 *   mac.js read    <файл> [--from N] [--to M]  строки с номерами в UTF-8
 *   mac.js read    <файл> --macro <Имя>        одна процедура
 *   mac.js replace <файл> [--count N] < правка  правка на stdin, без экранирования:
 *       @@@ old
 *       точный прежний текст (одна или несколько строк)
 *       @@@ new
 *       новый текст
 *       @@@ end
 *   mac.js replace <файл> --macro <Имя> < новый текст процедуры целиком
 *     или JSON {"old": "...", "new": "...", "count": 1}
 *
 * Определение кодировки повторяет сервер RSL-plus (decodeRslSource): BOM
 * UTF-16 → UTF-16; BOM UTF-8 или строго корректный UTF-8 → UTF-8; иначе
 * CP866. CP1251 не угадывается: псевдографика форм CP866 в CP1251 похожа
 * на кириллицу.
 */

const fs = require("fs");

/* Читатель закрыл канал (| head): остаток вывода никому не нужен. */
process.stdout.on("error", error => {
    if (error.code !== "EPIPE") {
        throw error;
    }

    process.exit();
});

function fail(message) {
    process.stderr.write("mac.js: " + message + "\n");
    process.exit(2);
}

function detect(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return { encoding: "utf16le", bom: 2 };
    }

    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return { encoding: "utf8", bom: 3 };
    }

    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);

        return { encoding: "utf8", bom: 0 };
    } catch (_error) {
        return { encoding: "cp866", bom: 0 };
    }
}

function decode(bytes, info) {
    const body = bytes.subarray(info.bom);

    if (info.encoding === "utf16le") {
        return body.toString("utf16le");
    }

    return info.encoding === "utf8"
        ? body.toString("utf8")
        : new TextDecoder("ibm866").decode(body);
}

let cp866Table;

function encode(text, info) {
    const bom = info.encoding === "utf16le"
        ? Buffer.from([0xFF, 0xFE])
        : info.bom === 3 ? Buffer.from([0xEF, 0xBB, 0xBF]) : Buffer.alloc(0);

    if (info.encoding === "utf16le") {
        return Buffer.concat([bom, Buffer.from(text, "utf16le")]);
    }

    if (info.encoding === "utf8") {
        return Buffer.concat([bom, Buffer.from(text, "utf8")]);
    }

    if (!cp866Table) {
        cp866Table = new Map();
        const decoder = new TextDecoder("ibm866");

        for (let byte = 0; byte < 256; byte++) {
            cp866Table.set(decoder.decode(Buffer.from([byte])), byte);
        }
    }

    const out = Buffer.alloc(text.length);

    for (let at = 0; at < text.length; at++) {
        const byte = cp866Table.get(text[at]);

        if (byte === undefined) {
            fail(
                "символ «" + text[at] + "» (U+" +
                text.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0") +
                ") нельзя записать в CP866"
            );
        }

        out[at] = byte;
    }

    return out;
}

function load(file) {
    let bytes;

    try {
        bytes = fs.readFileSync(file);
    } catch (error) {
        fail("файл не прочитан: " + file + ": " + error.message);
    }

    const info = detect(bytes);
    const text = decode(bytes, info);
    const crlf = (text.match(/\r\n/g) || []).length;
    const lf = (text.match(/\n/g) || []).length - crlf;

    return { bytes, info, text, eol: crlf >= lf ? "\r\n" : "\n", crlf, lf };
}

function option(args, name) {
    const at = args.indexOf(name);

    return at >= 0 ? args[at + 1] : undefined;
}

/** Строки процедуры: от `macro Имя` до следующего объявления macro/class. */
function macroRange(lines, name) {
    const wanted = name.toLowerCase();
    const header = /^\s*(?:private\s+|local\s+)?macro\s+([^\s(;]+)/iu;
    const next = /^\s*(?:private\s+|local\s+)?(?:macro|class)\b/iu;
    const start = lines.findIndex(line => {
        const match = header.exec(line);

        return match && match[1].toLowerCase() === wanted;
    });

    if (start < 0) {
        fail("процедура не найдена: " + name);
    }

    let end = lines.length - 1;

    for (let at = start + 1; at < lines.length; at++) {
        if (next.test(lines[at])) {
            end = at - 1;
            break;
        }
    }

    while (end > start && lines[end].trim() === "") {
        end--;
    }

    return [start + 1, end + 1];
}

function read(args) {
    const file = args[0];
    const { text } = load(file);
    const lines = text.split(/\r?\n/u);
    let from = Number(option(args, "--from") || 1);
    let to = Number(option(args, "--to") || lines.length);
    const macro = option(args, "--macro");

    if (macro) {
        [from, to] = macroRange(lines, macro);
    }

    from = Math.max(1, from);
    to = Math.min(lines.length, to);

    const width = String(to).length;
    const out = [];

    for (let line = from; line <= to; line++) {
        out.push(String(line).padStart(width) + "\t" + lines[line - 1]);
    }

    process.stdout.write(out.join("\n") + "\n");
}

function info(args) {
    const loaded = load(args[0]);

    process.stdout.write(JSON.stringify({
        file: args[0],
        encoding: loaded.info.encoding,
        bom: loaded.info.bom > 0,
        eol: loaded.eol === "\r\n" ? "CRLF" : "LF",
        mixedEol: loaded.crlf > 0 && loaded.lf > 0,
        lines: loaded.text.split(/\r?\n/u).length,
        bytes: loaded.bytes.length
    }) + "\n");
}

/** Правка с маркерами @@@ old / @@@ new / @@@ end: текст без экранирования. */
function parseMarked(input) {
    const lines = input.split(/\r?\n/u);
    const marker = name => lines.findIndex(line => line.trim().toLowerCase() === "@@@ " + name);
    const old = marker("old");
    const next = marker("new");
    let end = marker("end");

    if (old < 0 || next < old) {
        fail("на stdin ожидается правка: строки «@@@ old», текст, «@@@ new», текст, «@@@ end»");
    }

    if (end < next) {
        end = lines.length;
    }

    return {
        old: lines.slice(old + 1, next).join("\n"),
        new: lines.slice(next + 1, end).join("\n")
    };
}

/** Процедура целиком: прежний текст — от её заголовка до последнего End. */
function macroEdit(file, name, input) {
    const next = input.replace(/\r\n/gu, "\n").trim();

    if (!/^(?:private\s+|local\s+)?macro\s/iu.test(next) || !/\bend\s*;?(?:\s*\/\/.*)?$/iu.test(next)) {
        fail("с --macro на stdin нужна процедура целиком, от Macro до End");
    }

    const lines = load(file).text.split(/\r?\n/u);
    const [from, last] = macroRange(lines, name);
    let to = last;

    while (to > from && !/^\s*end\b/iu.test(lines[to - 1])) {
        to--;
    }

    if (to === from) {
        fail("у процедуры " + name + " не найден End на своей строке: правьте через @@@ old");
    }

    return { old: lines.slice(from - 1, to).join("\n"), new: next };
}

function replace(args) {
    const file = args[0];
    const input = fs.readFileSync(0, "utf8").replace(/^\uFEFF/u, "");
    const macro = option(args, "--macro");
    let edit;

    if (macro) {
        edit = macroEdit(file, macro, input);
    } else if (input.trimStart().startsWith("{")) {
        try {
            edit = JSON.parse(input);
        } catch (error) {
            fail("JSON правки не разобран: " + error.message);
        }
    } else {
        edit = parseMarked(input);
    }

    if (option(args, "--count") !== undefined) {
        edit.count = Number(option(args, "--count"));
    }

    if (typeof edit.old !== "string" || typeof edit.new !== "string" || !edit.old) {
        fail("в правке нужны old (непустой) и new");
    }

    const loaded = load(file);
    /* Концы строк правки — как в файле. */
    const fit = value => value.replace(/\r?\n/gu, loaded.eol);
    const oldText = fit(edit.old);
    const newText = fit(edit.new);
    const parts = loaded.text.split(oldText);
    const found = parts.length - 1;
    const expected = edit.count === undefined ? 1 : edit.count;

    if (found !== expected) {
        fail(
            "old найден " + found + " раз, ожидалось " + expected +
            (found === 0
                ? ". Сверьте текст через mac.js read"
                : ". Добавьте в old соседние строки или задайте count")
        );
    }

    const text = parts.join(newText);
    const bytes = encode(text, loaded.info);
    const temporary = file + ".mac-js.tmp";

    fs.writeFileSync(temporary, bytes);
    fs.renameSync(temporary, file);

    const line = loaded.text.slice(0, loaded.text.indexOf(oldText))
        .split(/\r?\n/u).length;

    process.stdout.write(
        "заменено: " + found + ", с строки " + line + ", кодировка " +
        loaded.info.encoding + (loaded.info.bom ? " с BOM" : "") + ", " +
        (loaded.eol === "\r\n" ? "CRLF" : "LF") + "\n"
    );

    /* Что получилось: чтобы не читать файл ещё раз. */
    const after = text.split(/\r?\n/u);
    const to = Math.min(after.length, line + newText.split(/\r?\n/u).length);

    for (let at = Math.max(1, line - 1); at <= Math.min(to, line + 20); at++) {
        process.stdout.write(at + "\t" + after[at - 1] + "\n");
    }
}

const [command, ...rest] = process.argv.slice(2);

if (!rest[0] && command !== "--help") {
    fail("использование: mac.js info|read|replace <файл> [...]");
}

switch (command) {
    case "info": info(rest); break;
    case "read": read(rest); break;
    case "replace": replace(rest); break;
    default:
        process.stdout.write(
            "mac.js info <файл> | read <файл> [--from N] [--to M] [--macro Имя]" +
            " | replace <файл> [--count N] < правка (@@@ old / @@@ new / @@@ end)" +
            " | replace <файл> --macro Имя < процедура\n"
        );
}
