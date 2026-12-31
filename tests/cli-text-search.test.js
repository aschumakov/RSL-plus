"use strict";

/**
 * `rsl-plus text` и rsl_find с text: поиск текста в кодировке каждого файла.
 *
 * grep не находит кириллицу в CP866: для него это другие байты. Здесь одна
 * и та же фраза лежит в CP866, в UTF-8 с BOM и в UTF-16 — найтись должна
 * везде, без учёта регистра, с макросом, в теле которого стоит строка.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-text-"));

process.env.RSL_PLUS_INDEX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-text-index-"));

const at = name => path.join(ROOT, name);
/* Только ASCII и А–я: больше тесту не нужно. */
const cp866 = text => Buffer.from([...text].map(char => {
        const code = char.charCodeAt(0);

        if (code < 0x80) return code;
        if (code >= 0x410 && code <= 0x42F) return code - 0x410 + 0x80;
        if (code >= 0x430 && code <= 0x43F) return code - 0x430 + 0xA0;
        if (code >= 0x440 && code <= 0x44F) return code - 0x440 + 0xE0;
        throw new Error("нет в тесте: " + char);
    }));

fs.mkdirSync(at("loans"));
fs.writeFileSync(at("loans/doc.mac"), cp866([
    "Macro Find(id)",
    "    if (id == 0)",
    '        MsgBox("Документ не найден");',
    "    end;",
    "    var sql = \"select t_name, t_nameaccount from dparty_dbt\";",
    "End;",
    ""
].join("\r\n")));
fs.writeFileSync(at("bom.mac"), Buffer.concat([
    Buffer.from([0xEF, 0xBB, 0xBF]),
    Buffer.from("Class Box\r\n    Macro Open()\r\n        Println(\"ДОКУМЕНТ НЕ НАЙДЕН\");\r\n    End;\r\nEnd;\r\n")
]));
fs.writeFileSync(at("wide.mac"), Buffer.concat([
    Buffer.from([0xFF, 0xFE]),
    Buffer.from("// документ не найден\r\nMacro Wide()\r\nEnd;\r\n", "utf16le")
]));
fs.writeFileSync(at("other.mac"), "Macro Other()\r\n    return t_nameaccount;\r\nEnd;\r\n");

function run(...args) {
    return execFileSync(process.execPath, [CLI, "text", ...args, "--context", ROOT], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
    });
}

function testEncodings() {
    const out = run("Документ не найден");

    assert.match(out, /^# «Документ не найден»: совпадений 3 в файлах: 3;/mu);
    assert.match(out, /^loans\/doc\.mac:3 {2}строка {2}MsgBox\("Документ не найден"\); {2}\/\/ в Find$/mu);
    assert.match(out, /^bom\.mac:3 {2}строка {2}Println\("ДОКУМЕНТ НЕ НАЙДЕН"\); {2}\/\/ в Box\.Open$/mu);
    assert.match(out, /^wide\.mac:1 {2}комментарий {2}\/\/ документ не найден$/mu);
    console.log("[OK] текст находится в CP866, UTF-8 и UTF-16 без учёта регистра");
}

function testWordAndFolder() {
    assert.match(run("t_name"), /совпадений 2 в файлах: 2/u);
    assert.match(run("t_name", "--word"), /целым словом: совпадений 1 в файлах: 1/u);
    assert.match(run("t_name", "--folder", "loans"), /в каталоге loans\/: совпадений 1 в файлах: 1; просмотрено файлов: 1/u);

    const limited = run("t_name", "--limit", "1");

    assert.match(limited, /показаны 1–1;/u);
    assert.match(limited, /… дальше — page: 2/u);

    const second = run("t_name", "--limit", "1", "--page", "2");

    assert.match(second, /показаны 2–2;/u);
    assert.doesNotMatch(second, /… дальше/u);
    assert.notStrictEqual(/^\S+:\d+ /mu.exec(limited)[0], /^\S+:\d+ /mu.exec(second)[0]);
    assert.throws(() => run("t_name", "--limit", "1", "--page", "3"), /страницы 3 нет: мест 2/u);
    assert.match(limited, /^# ещё в файлах — .*посмотрите подходящие по имени: \S+ \(1\)$/mu);
    assert.match(
        run("t_name", "--folder", "loans/doc.mac"),
        /в файле loans\/doc\.mac: совпадений 1 /u
    );
    assert.throws(() => run("t_name", "--folder", "нет"), /нет каталога/u);
    assert.throws(() => run("ab"), /не короче трёх знаков/u);
    console.log("[OK] --word, --folder и --limit");

    /* Для JavaScript \w и \b — только латиница. */
    fs.writeFileSync(at("names.mac"), cp866([
        "Macro Получить_Адрес(id)", "End;", "Macro ПолучитьИмя()", "End;", ""
    ].join("\r\n")));

    const count = (...args) =>
        Number(/совпадений (\d+)/u.exec(run(...args, "--regex"))[1]);

    assert.strictEqual(count("macro\\s+\\w+\\("), 6, "русские имена — тоже \\w");
    assert.strictEqual(count("macro\\s+получить\\w*"), 2);
    assert.strictEqual(count("(?i)macro\\s+ПОЛУЧИТЬ\\w*"), 2, "(?i) не мешает");
    assert.strictEqual(count("\\bимя\\b"), 0, "Имя — часть слова");
    assert.strictEqual(count("\\bполучитьимя\\b"), 1);
    assert.strictEqual(count("macro\\s+[\\w]+_[^\\W]*адрес"), 1);
    assert.strictEqual(count("macro\\s+[\\w]+[\\W]"), 6, "[\\W] — не русская буква");
    assert.strictEqual(count("получить[\\W]"), 0);
    assert.strictEqual(count("получить[\\W_]"), 1);
    assert.strictEqual(count("получить[^\\W_]"), 1);
    assert.strictEqual(count("получить[^\\W]"), 2);
    assert.strictEqual(count("sql\\ \\=\\ \\\"select"), 1, "лишние \\ не мешают");
    assert.strictEqual(count("получить\\-?", "--word"), 0);
    console.log("[OK] --regex: русские буквы — буквы");

    /* Быстрый отсев строк не имеет права потерять то, что найдёт точное. */
    fs.writeFileSync(at("edge.mac"), cp866([
        "// адрес", "// адреса", "// 1адрес", "// адрес_1", "// (адрес)", ""
    ].join("\r\n")));

    assert.strictEqual(count("\\bадрес\\b", "--folder", "edge.mac"), 2);
    assert.strictEqual(count("\\Bадрес", "--folder", "edge.mac"), 1);
    assert.strictEqual(count("адрес\\B", "--folder", "edge.mac"), 2);
    assert.strictEqual(count("адрес[^\\w]", "--folder", "edge.mac"), 1);
    assert.strictEqual(count("адрес(?!\\w)", "--folder", "edge.mac"), 3);
    assert.strictEqual(count("(?<!\\w)адрес", "--folder", "edge.mac"), 4);
    console.log("[OK] --regex: границы слов у русских имён");
}

testEncodings();
testWordAndFolder();
