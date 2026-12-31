"use strict";

/**
 * Сервер MCP: `rsl-plus mcp` настоящим процессом через stdin и stdout.
 *
 * Агент видит только ответы инструментов, поэтому проверяются они: поиск,
 * чтение и правка в кодировке файла, отказ вместо порчи, и то, что правка
 * сразу видна следующему запросу.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawn } = require("child_process");
const { plan: test, runPlanned } = require("./helpers/suite");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");

/* «Привет» в CP866. */
const HELLO = Buffer.from([0x8F, 0xE0, 0xA8, 0xA2, 0xA5, 0xE2]);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-mcp-"));

/* Своё место индекса: иначе от каждого прогона остаётся каталог в общем. */
const INDEX = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-mcp-index-"));

process.env.RSL_PLUS_INDEX_DIR = INDEX;
const at = name => path.join(ROOT, name);

fs.mkdirSync(at("lib"));
fs.writeFileSync(at("lib/base.mac"), Buffer.concat([
    Buffer.from("Macro Helper(a, b)\r\n    // "), HELLO,
    Buffer.from("\r\n    return a;\r\nEnd;\r\n")
]));
fs.writeFileSync(at("main.mac"), [
    "Import base;", "", "Macro Run()", "    Helper(3, 4);", "End;", ""
].join("\r\n"));
fs.writeFileSync(at("wide.mac"), Buffer.concat([
    Buffer.from([0xFE, 0xFF]),
    Buffer.from("Macro Wide()\r\n  return 1;\r\nEnd;\r\n", "utf16le").swap16()
]));
fs.writeFileSync(at("long.mac"), [
    "Macro Long()", ...Array(400).fill("    Run();"), "End;", ""
].join("\r\n"));
fs.writeFileSync(at("lib/named.mac"), "Macro ByName(a)\r\nEnd;\r\n");
fs.writeFileSync(at("caller.mac"), [
    "Macro Call()", '    ExecMacroFile("named", "ByName", 1);',
    '    ExecMacroFile("named.mac", "ByName", 1);', "End;", ""
].join("\r\n"));
fs.writeFileSync(at("notes.txt"), "не макрос");

/** Процесс сервера и вызовы к нему. */
function connect() {
    const child = spawn(process.execPath, [CLI, "mcp", "--context", ROOT], {
        stdio: ["pipe", "pipe", "pipe"]
    });
    const waiting = new Map();
    let buffer = "";
    let nextId = 0;

    child.stdout.on("data", chunk => {
        buffer += chunk;

        const lines = buffer.split("\n");

        buffer = lines.pop();

        for (const line of lines) {
            /* Любая посторонняя строка в stdout обрывает протокол. */
            const message = JSON.parse(line);

            waiting.get(message.id)(message);
            waiting.delete(message.id);
        }
    });

    const request = (method, params) => new Promise(resolve => {
        waiting.set(++nextId, resolve);
        child.stdin.write(JSON.stringify({
            jsonrpc: "2.0", id: nextId, method, params
        }) + "\n");
    });

    return {
        child,
        request,
        async call(name, args) {
            const { result } = await request("tools/call", { name, arguments: args });

            return { text: result.content[0].text, failed: result.isError };
        }
    };
}

const server = connect();

test("initialize и tools/list отвечают по протоколу", async () => {
    const start = await server.request("initialize", {
        protocolVersion: "2025-03-26", capabilities: {}
    });

    assert.strictEqual(start.result.protocolVersion, "2025-03-26");
    assert.ok(start.result.instructions.includes("rsl_find"));

    const { result } = await server.request("tools/list", {});

    assert.deepStrictEqual(
        result.tools.map(tool => tool.name),
        ["rsl_find", "rsl_usages", "rsl_file", "rsl_edit"]
    );
    /* Описания входят в каждый запрос модели: следим, чтобы не разрастались. */
    assert.ok(JSON.stringify(result.tools).length < 4000);

    assert.strictEqual(
        (await server.request("нет/такого", {})).error.code, -32601
    );
    assert.strictEqual(
        (await server.request("tools/call", { name: "rm" })).error.code, -32602
    );
});

test("rsl_file quality: что упростить в файле и в одном макросе", async () => {
    const whole = await server.call("rsl_file", { file: "long.mac", view: "quality" });

    assert.ok(whole.text.startsWith("# long.mac: макросов 1; замечаний "), whole.text);
    assert.ok(whole.text.includes("Строк кода 402 при пороге 200"), whole.text);

    const one = await server.call("rsl_file", {
        file: "main.mac", view: "quality", macro: "Run"
    });

    assert.ok(one.text.startsWith("# main.mac, Run: сложность 0"), one.text);

    const missing = await server.call("rsl_file", {
        file: "main.mac", view: "quality", macro: "Нет"
    });

    assert.ok(missing.failed && missing.text.includes("нет макроса"), missing.text);
});

test("поиск: объявление с текстом, похожие имена, вызовы, импорт", async () => {
    const found = await server.call("rsl_find", { name: "helper", body: true });

    assert.match(found.text, /lib\/base\.mac:1 {2}macro Helper\(a, b\)/u);
    assert.match(found.text, /Привет/u);
    assert.match(
        (await server.call("rsl_find", { name: "Help" })).text,
        /не найдено[^]*macro Helper/u
    );
    /* Имя файла модуля, а не объявления: сказать, где файл. */
    assert.match(
        (await server.call("rsl_find", { name: "named" })).text,
        /это имя файла модуля: .*lib\/named\.mac — состав покажет rsl_file/u
    );
    assert.doesNotMatch(
        (await server.call("rsl_find", { name: "nosuchname" })).text,
        /имя файла модуля/u
    );
    /* Текст в CP866: grep его не находит, rsl_find с text — находит. */
    assert.match(
        (await server.call("rsl_find", { text: "привет" })).text,
        /совпадений 1 в файлах: 1;[^]*lib\/base\.mac:2 {2}комментарий {2}\/\/ Привет {2}\/\/ в Helper/u
    );

    /* Текст ошибки RS-Bank: сразу и что он значит, каким бы полем ни искали. */
    for (const key of ["name", "text"]) {
        assert.match(
            (await server.call("rsl_find", {
                [key]: "Переопределение идентификатора log"
            })).text,
            /ошибка RSL «переопределение идентификатора»: Имя уже занято[^]*builtin-redefinition/u
        );
    }
    assert.doesNotMatch(
        (await server.call("rsl_find", { text: "привет" })).text, /ошибка RSL/u
    );
    /* Через name спрашивают только о сообщении: проект искать незачем. */
    assert.doesNotMatch(
        (await server.call("rsl_find", { name: "Ошибка: деление на нуль!" })).text,
        /не найдено|найдено 0|проверено файлов/u
    );

    const usages = await server.call("rsl_usages", { name: "Helper" });

    assert.match(usages.text, /использований 1 в файлах: 1/u);
    assert.match(usages.text, /main\.mac:4/u);
    assert.match(
        (await server.call("rsl_usages", { name: "Helper", folder: "lib" })).text,
        /в каталоге lib\/ использований 0/u
    );
    assert.match(
        (await server.call("rsl_usages", { name: "base.mac" })).text,
        /main\.mac:1/u
    );
});

test("вызов строкой находится и после поиска другого имени", async () => {
    /*
     * После первого поиска кандидаты сужаются по графу Import, а
     * ExecMacroFile зовёт процедуру без Import: второй поиск терял всё.
     */
    for (const name of ["byName", "Helper", "byName", "Helper"]) {
        assert.match(
            (await server.call("rsl_usages", { name })).text,
            name === "byName" ? /использований 2 /u : /использований 1 /u,
            name
        );
    }
});

test("файл: CP866, одна процедура целиком, длинный — составом", async () => {
    assert.match(
        (await server.call("rsl_file", { file: "base" })).text,
        /^# lib\/base\.mac, строк 5, CP866 CRLF\n1\tMacro Helper[^]*Привет/u
    );
    assert.match(
        (await server.call("rsl_file", { file: "main.mac", macro: "run" })).text,
        /3\tMacro Run\(\)\n4\t {4}Helper\(3, 4\);\n5\tEnd;/u
    );

    const long = await server.call("rsl_file", { file: "long.mac" });

    assert.match(long.text, /Файл длинный/u);
    assert.ok(long.text.length < 500, long.text);
});

test("правка сохраняет кодировку и видна следующему поиску", async () => {
    const before = fs.readFileSync(at("lib/base.mac"));
    const edited = await server.call("rsl_edit", {
        file: "lib/base.mac", old: "Привет", new: "Пока: Ёлка №1"
    });

    assert.strictEqual(edited.failed, false, edited.text);
    assert.match(edited.text, /CP866 CRLF сохранена[^]*новых ошибок 0, предупреждений 0/u);

    const back = await server.call("rsl_edit", {
        file: "lib/base.mac", old: "Пока: Ёлка №1", new: "Привет"
    });

    assert.strictEqual(back.failed, false, back.text);
    assert.ok(before.equals(fs.readFileSync(at("lib/base.mac"))), "байты прежние");

    await server.call("rsl_edit", {
        file: "main.mac", old: "    Helper(3, 4);", new: "    Helper(3, 4);\n    Helper(5, 6);"
    });
    assert.match(
        (await server.call("rsl_usages", { name: "Helper" })).text,
        /использований 2 /u
    );
});

test("единственный макрос — сразу с текстом и связями", async () => {
    const found = (await server.call("rsl_find", { name: "Run" })).text;

    assert.match(found, /3\tMacro Run\(\)/u);
    assert.match(found, /зовёт процедуры проекта: 1\n {2}lib\/base\.mac:1 {2}macro Helper/u);
    assert.match(
        (await server.call("rsl_find", { name: "Helper" })).text,
        /зовут: мест 2 в файлах 1 [^]*main\.mac:4 {2}Run \(аргументов 2\)/u
    );

    const brief = (await server.call("rsl_find", { name: "Run", body: false })).text;

    assert.strictEqual(brief.split("\n").length, 2, brief);
});

test("что заденет правка: цепочка вызовов, папки, число аргументов", async () => {
    fs.writeFileSync(at("top.mac"),
        "Import main;\r\nMacro Top()\r\n  Run();\r\nEnd;\r\nTop();\r\n");

    const { text } = await server.call("rsl_usages", { name: "Helper", impact: true });

    assert.match(text, /напрямую: мест 2, процедур 1, файлов 1; через них ещё процедур 2, файлов 1/u);
    assert.match(text, /параметров объявлено 2, передают: 2 — мест 2/u);
    assert.match(text, /\[1\] main\.mac: 4 Run, 5 Run/u);
    assert.match(text, /\[2\] top\.mac: 3 Top → Run/u);
    assert.match(text, /\[3\] top\.mac: 5 \(код модуля\) → Top/u);
    fs.rmSync(at("top.mac"));
});

test("замена процедуры целиком по имени", async () => {
    const before = fs.readFileSync(at("lib/base.mac"));
    const replace = next => server.call("rsl_edit", {
        file: "lib/base.mac", macro: "Helper", new: next
    });
    const edited = await replace(
        "Macro Helper(a, b, c)\n  MsgBox(\"Ёж\");\nEnd;"
    );

    assert.strictEqual(edited.failed, false, edited.text);
    assert.match(edited.text, /CP866 CRLF сохранена[^]*Macro Helper\(a, b, c\)[^]*новых ошибок 0/u);
    assert.match(
        fs.readFileSync(at("lib/base.mac")).toString("latin1"),
        /^Macro Helper\(a, b, c\)\r\n {2}MsgBox\("[^"]+"\);\r\nEnd;\r\n/u
    );

    for (const [next, reason] of [
        ["MsgBox(1);", /целиком/u], ["Macro Helper()\n  x = 1;", /целиком/u]
    ]) {
        const refused = await replace(next);

        assert.ok(refused.failed && reason.test(refused.text), refused.text);
    }

    assert.match(
        (await server.call("rsl_edit", {
            file: "lib/base.mac", macro: "Нет", new: "Macro X()\nEnd;"
        })).text,
        /нет процедуры Нет/u
    );
    fs.writeFileSync(at("lib/base.mac"), before);

    fs.writeFileSync(at("tail.mac"),
        "Var x;\r\nprivate Macro P()\r\nEnd; // P\r\nMacro Q()\r\nEnd\r\n");
    await server.call("rsl_edit", {
        file: "tail.mac", macro: "P", new: "Macro P(a)\nEnd; // P"
    });
    await server.call("rsl_edit", {
        file: "tail.mac", macro: "Q", new: "\nMacro Q(b)\nEnd;\n"
    });
    assert.strictEqual(
        fs.readFileSync(at("tail.mac"), "latin1"),
        "Var x;\r\nprivate Macro P(a)\r\nEnd; // P\r\nMacro Q(b)\r\nEnd;\r\n"
    );
    fs.rmSync(at("tail.mac"));
});

test("изменённое с ревизии git и кого оно задело", async () => {
    const git = (...args) => execFileSync("git", [
        "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false",
        ...args
    ], { cwd: at("."), stdio: "pipe" });

    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "1");
    assert.match(
        (await server.call("rsl_usages", { changed_since: "HEAD" })).text,
        /изменено файлов \.mac и \.inc: 0/u
    );

    const base = fs.readFileSync(at("lib/base.mac"));

    await server.call("rsl_edit", {
        file: "lib/base.mac", macro: "Helper", new: "Macro Helper2(a)\nEnd;"
    });
    await server.call("rsl_edit", {
        file: "main.mac", macro: "Run", new: "Macro Run(z)\n  Helper(1);\nEnd;"
    });

    const { text } = await server.call("rsl_usages", { changed_since: "HEAD" });

    assert.match(text, /файлов \.mac и \.inc: 2, процедур: 3/u);
    assert.match(text, /macro Run\(z\) {2}\/\/ было: macro Run\(\)/u);
    assert.match(text, /новые, из других файлов не зовут: 1 Helper2/u);
    assert.match(text, /удалена: macro Helper\(a, b\)\n {2}остались вызовы без объявления: 1: main\.mac:4/u);
    assert.match(
        (await server.call("rsl_usages", { changed_since: "--output=x" })).text,
        /неверная ревизия/u
    );
    fs.writeFileSync(at("lib/base.mac"), base);
});

test("правка UTF-16 big-endian не меняет порядок байтов", async () => {
    const edited = await server.call("rsl_edit", {
        file: "wide.mac", old: "return 1;", new: "return 2;"
    });

    assert.strictEqual(edited.failed, false, edited.text);

    const bytes = fs.readFileSync(at("wide.mac"));

    assert.deepStrictEqual([...bytes.subarray(0, 4)], [0xFE, 0xFF, 0x00, 0x4D]);
    assert.ok(bytes.subarray(2).swap16().toString("utf16le").includes("return 2;"));
});

test("ошибка в правке видна сразу", async () => {
    const edited = await server.call("rsl_edit", {
        file: "new.mac", old: "", new: "Macro Fresh()\n  return (1;\nEnd;\n"
    });

    assert.match(edited.text, /создан new\.mac, CP866 CRLF[^]* E missing-closing/u);
});

test("отказ не меняет файл", async () => {
    const before = fs.readFileSync(at("lib/base.mac"));
    const refused = async (args, reason) => {
        const answer = await server.call("rsl_edit", args);

        assert.strictEqual(answer.failed, true, answer.text);
        assert.match(answer.text, reason);
    };

    await refused({ file: "base", old: "нет", new: "x" }, /найден 0 раз/u);
    /* Не нашлось — показаны строки с самым редким словом из old. */
    await refused(
        { file: "base", old: "macro Helper(a)", new: "x" },
        /Похожие строки:\n1\tMacro Helper\(a, b\)$/u
    );
    /* Слова встречаются поровну — берётся длинное: return, а не Macro. */
    await refused(
        { file: "base", old: "Macro return", new: "x" },
        /Похожие строки:\n3\t    return a;$/u
    );
    await refused({ file: "base", old: "a", new: "x" }, /ожидалось 1/u);
    await refused({
        file: "base", old: "нет", macro: "Helper", new: "Macro Helper()\nEnd;"
    }, /что-то одно/u);
    await refused({ file: "base", old: "Привет", new: "日" }, /CP866/u);
    await refused({ file: "lib/base.mac", old: "", new: "x" }, /old пуст/u);
    await refused({ file: "notes.txt", old: "не", new: "x" }, /не файл \.mac/u);
    await refused({ file: "../out.mac", old: "", new: "x" }, /внутри проекта/u);
    await refused({ file: "new.txt", old: "", new: "x" }, /только \.mac/u);

    assert.ok(before.equals(fs.readFileSync(at("lib/base.mac"))));
    assert.ok(!fs.existsSync(path.join(ROOT, "..", "out.mac")));
    assert.ok(!fs.readdirSync(at("lib")).some(name => name.endsWith(".tmp")));
});

test("rsl_file: чужой файл с тем же именем ответом не бывает", async () => {
    const { failed, text } =
        await server.call("rsl_file", { file: "missing/base.mac" });

    assert.ok(failed, text);
    assert.match(text, /файл не найден: missing\/base\.mac; .*lib\/base\.mac/u);
});

test("названные строки и маска файлов — одним ответом", async () => {
    /* 402 строки по 45 знаков: в обычную страницу не входят. */
    fs.writeFileSync(at("range.mac"), [
        "\uFEFF// Проверка длинного диапазона", "Macro Range()",
        ...Array(400).fill("    Run(); // " + "x".repeat(30)), "End;", ""
    ].join("\r\n"));

    const range = (await server.call("rsl_file", {
        file: "range.mac", from: 1, to: 403
    })).text;

    assert.ok(range.length > 16_000, String(range.length));
    assert.ok(range.endsWith("403\tEnd;"), range.slice(-80));
    /* Без указания места — по-прежнему состав. */
    assert.match((await server.call("rsl_file", { file: "range.mac" })).text,
        /вот его состав[^]*# шапка: Проверка длинного диапазона/u);

    assert.match((await server.call("rsl_find", { name: "ran*.mac" })).text,
        /^# файлы проекта «ran\*\.mac»: 1;[^]*range\.mac:1 {2}Проверка длинного диапазона$/u);
    /* Нет объявления, но так начинается имя файла. */
    assert.match((await server.call("rsl_find", { name: "rang" })).text,
        /не найдено[^]*файлы проекта «rang\*\.mac\|rang\*\.inc»: 1;/u);
    assert.strictEqual((await server.call("rsl_find", { name: "zzz*.mac" })).text,
        "# файлы проекта «zzz*.mac»: 0");
});

test("сервер завершается, когда клиент закрыл ввод", async () => {
    const code = new Promise(resolve => server.child.on("exit", resolve));

    server.child.stdin.end();
    assert.strictEqual(await code, 0);
});

(async () => {
    await runPlanned();

    server.child.kill();
    for (const directory of [ROOT, INDEX]) {
        fs.rmSync(directory, {
            recursive: true, force: true, maxRetries: 20, retryDelay: 25
        });
    }
})();
