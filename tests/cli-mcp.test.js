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
const { spawn } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");

let passed = 0;
let failed = 0;
const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

/* «Привет» в CP866. */
const HELLO = Buffer.from([0x8F, 0xE0, 0xA8, 0xA2, 0xA5, 0xE2]);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-mcp-"));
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

test("поиск: объявление с текстом, похожие имена, вызовы, импорт", async () => {
    const found = await server.call("rsl_find", { name: "helper", body: true });

    assert.match(found.text, /lib\/base\.mac:1 {2}macro Helper\(a, b\)/u);
    assert.match(found.text, /Привет/u);
    assert.match(
        (await server.call("rsl_find", { name: "Help" })).text,
        /не найдено[^]*macro Helper/u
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
    assert.match(edited.text, /CP866 CRLF сохранена[^]*E:0/u);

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
    await refused({ file: "base", old: "a", new: "x" }, /ожидалось 1/u);
    await refused({ file: "base", old: "Привет", new: "日" }, /CP866/u);
    await refused({ file: "lib/base.mac", old: "", new: "x" }, /old пуст/u);
    await refused({ file: "notes.txt", old: "не", new: "x" }, /не файл \.mac/u);
    await refused({ file: "../out.mac", old: "", new: "x" }, /внутри проекта/u);
    await refused({ file: "new.txt", old: "", new: "x" }, /только \.mac/u);

    assert.ok(before.equals(fs.readFileSync(at("lib/base.mac"))));
    assert.ok(!fs.existsSync(path.join(ROOT, "..", "out.mac")));
    assert.ok(!fs.readdirSync(at("lib")).some(name => name.endsWith(".tmp")));
});

test("сервер завершается, когда клиент закрыл ввод", async () => {
    const code = new Promise(resolve => server.child.on("exit", resolve));

    server.child.stdin.end();
    assert.strictEqual(await code, 0);
});

(async () => {
    for (const item of tests) {
        try {
            await item.action();
            passed++;
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    server.child.kill();
    fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    console.log(
        failed === 0
            ? "\nПройдено: " + passed
            : "\nПройдено: " + passed + ", провалено: " + failed
    );

    if (failed > 0) {
        process.exitCode = 1;
    }
})();
