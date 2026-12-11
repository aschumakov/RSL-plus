"use strict";

/**
 * Команды запросов командной строки: def, symbols, outline, imports,
 * hierarchy, refs, index.
 *
 * Агент спрашивает «где объявлено», «кто импортирует», «кто вызывает» и
 * получает несколько строк `путь:строка  сигнатура` вместо вывода grep.
 * Ответ обязан быть верен и тогда, когда индекс отстал от диска.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { runRslCli } = require("../server/out/cli/main");

let passed = 0;
let failed = 0;
const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

const BASE = [
    "Class BaseDoc(id)",
    "    var Id = id;",
    "    macro Print()",
    "    end;",
    "end;",
    "",
    "Macro Helper(a, b)",
    "    return a;",
    "End;",
    ""
].join("\r\n");

function createProject() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-query-"));
    const write = (name, text) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), text, "utf8");
    };

    write("lib/base.mac", BASE);
    write("lib/derived.mac", [
        "Import base;",
        "",
        "Class (BaseDoc) Invoice(id)",
        "    macro Total()",
        "        return Helper(1, 2);",
        "    end;",
        "end;",
        ""
    ].join("\r\n"));
    write("main.mac", [
        "Import derived;",
        "",
        "Macro Run()",
        "    var doc = Invoice(1);",
        "    Helper(3, 4);",
        "End;",
        ""
    ].join("\r\n"));
    /* Без .git и rsl-plus.json: контекст задаётся явно. */

    return {
        root,
        indexDirectory: path.join(root, ".rsl-plus-index")
    };
}

async function run(project, ...argv) {
    const stdout = [];
    const stderr = [];
    const code = await runRslCli(
        [...argv, "--context", project.root, "--index-dir", project.indexDirectory],
        project.root,
        {
            stdout: line => stdout.push(line),
            stderr: line => stderr.push(line)
        }
    );

    return { code, stdout, stderr };
}

function withProject(name, action) {
    test(name, async () => {
        const project = createProject();

        try {
            await action(project);
        } finally {
            fs.rmSync(project.root, {
                recursive: true,
                force: true,
                maxRetries: 10,
                retryDelay: 50
            });
        }
    });
}

withProject("def: путь, строка и сигнатура — и без индекса", async project => {
    const result = await run(project, "def", "helper");

    assert.strictEqual(result.code, 0, result.stderr.join("\n"));
    assert.deepStrictEqual(result.stdout, ["lib/base.mac:7  macro Helper(a, b)"]);

    const member = await run(project, "def", "Print", "--format", "jsonl");
    const parsed = JSON.parse(member.stdout[0]);

    assert.strictEqual(parsed.container, "BaseDoc");
    assert.strictEqual(parsed.kind, "method");
    assert.strictEqual(parsed.text, "macro BaseDoc.Print()");

    /* Параметры на нескольких строках и с комментарием — одна строка. */
    fs.writeFileSync(
        path.join(project.root, "wide.mac"),
        "Macro Wide(a, // первый\r\n    b, /* второй */\r\n    c)\r\nEnd;\r\n",
        "utf8"
    );

    const wide = await run(project, "def", "Wide");

    assert.deepStrictEqual(wide.stdout, ["wide.mac:1  macro Wide(a, b, c)"]);

    /*
     * Private в индексе нет (он о видимом через Import), но в самом файле
     * def --in и outline его находят.
     */
    fs.writeFileSync(
        path.join(project.root, "own.mac"),
        "Private Macro Hidden(x)\r\nEnd;\r\nMacro Open()\r\n  Hidden(1);\r\nEnd;\r\n",
        "utf8"
    );

    const hidden = await run(project, "def", "Hidden");

    assert.deepStrictEqual(hidden.stdout, []);
    assert.ok(hidden.stderr.some(line => line.includes("--in")), hidden.stderr.join("\n"));

    const own = await run(project, "def", "Hidden", "--in", "own.mac");

    assert.deepStrictEqual(own.stdout, ["own.mac:1  private macro Hidden(x)"]);

    const tree = await run(project, "outline", "own.mac");

    assert.deepStrictEqual(tree.stdout, [
        "own.mac:1  private macro Hidden(x)",
        "own.mac:3  macro Open()"
    ]);
});

withProject("index build, status; def --in ищет по Import", async project => {
    const build = await run(project, "index", "build");

    assert.strictEqual(build.code, 0, build.stderr.join("\n"));
    assert.ok(fs.existsSync(path.join(project.indexDirectory, "manifest.json")));

    const status = await run(project, "index", "status", "--format", "jsonl");
    const value = JSON.parse(status.stdout[0]);

    assert.strictEqual(value.projectFiles, 3);
    assert.strictEqual(value.indexedFiles, 3);

    const scoped = await run(project, "def", "Helper", "--in", "main.mac");

    assert.deepStrictEqual(scoped.stdout, ["lib/base.mac:7  macro Helper(a, b)"]);

    const kind = await run(project, "def", "Helper", "--kind", "class");

    assert.deepStrictEqual(kind.stdout, []);
});

withProject("регистр буквы диска не делит индекс (d: у VS Code, D: у агента)", async project => {
    if (process.platform !== "win32") {
        return;
    }

    const flip = root => root.replace(/^[a-z](?=:)/iu, letter =>
        letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()
    );
    const upper = { ...project, root: project.root.replace(/^[a-z](?=:)/u, l => l.toUpperCase()) };
    const lower = { ...project, root: flip(upper.root) };

    await run(lower, "index", "build");

    const result = await run(upper, "def", "Helper", "--format", "jsonl");

    assert.strictEqual(result.code, 0, result.stderr.join("\n"));
    assert.ok(
        !result.stderr.some(line => /индекса нет|в индексе нет/u.test(line)),
        "индекс, построенный для d:, читается из D: — " + result.stderr.join("\n")
    );

    const status = await run(upper, "index", "status", "--format", "jsonl");

    assert.strictEqual(JSON.parse(status.stdout[0]).indexedFiles, 3);
});

withProject("индекс отстал от диска: ответ по свежему файлу", async project => {
    await run(project, "index", "build");

    /* Две строки выше Helper: в индексе он на строке 7, на диске — на 9. */
    fs.writeFileSync(
        path.join(project.root, "lib/base.mac"),
        "// новое\r\n// ещё\r\n" + BASE,
        "utf8"
    );

    const result = await run(project, "def", "Helper");

    assert.deepStrictEqual(result.stdout, ["lib/base.mac:9  macro Helper(a, b)"]);
    assert.ok(
        result.stderr.some(line => line.includes("пересчитано: 1")),
        result.stderr.join("\n")
    );
});

withProject("symbols: точное совпадение первым, --limit", async project => {
    const result = await run(project, "symbols", "e", "--limit", "2");

    assert.strictEqual(result.stdout.length, 3, result.stdout.join("\n"));
    assert.ok(result.stdout[2].startsWith("… ещё"), result.stdout[2]);

    const exact = await run(project, "symbols", "Run");

    assert.strictEqual(exact.stdout[0], "main.mac:3  macro Run()");
});

withProject("outline: дерево файла с отступами", async project => {
    const result = await run(project, "outline", "lib/base.mac");

    assert.deepStrictEqual(result.stdout, [
        "lib/base.mac:1  class BaseDoc(id)",
        "  lib/base.mac:2  var BaseDoc.Id",
        "  lib/base.mac:3  macro BaseDoc.Print()",
        "lib/base.mac:7  macro Helper(a, b)"
    ]);
});

withProject("imports: прямые, замыкание и обратные", async project => {
    const direct = await run(project, "imports", "main.mac");

    assert.deepStrictEqual(direct.stdout, ["lib/derived.mac  derived"]);

    const closure = await run(project, "imports", "main.mac", "--closure");

    assert.deepStrictEqual(closure.stdout, [
        "lib/derived.mac  derived",
        "  lib/base.mac  base"
    ]);

    const reverse = await run(project, "imports", "base", "--reverse", "--closure");

    assert.deepStrictEqual(reverse.stdout, [
        "lib/derived.mac  Import base",
        "  main.mac  Import derived"
    ]);
});

withProject("hierarchy: предки и потомки", async project => {
    const up = await run(project, "hierarchy", "Invoice");

    assert.deepStrictEqual(up.stdout, [
        "lib/base.mac:1  class BaseDoc(id)",
        "  lib/derived.mac:3  class (BaseDoc) Invoice(id)"
    ]);

    const down = await run(project, "hierarchy", "BaseDoc", "--down");

    assert.deepStrictEqual(down.stdout, [
        "lib/base.mac:1  class BaseDoc(id)",
        "  lib/derived.mac:3  class (BaseDoc) Invoice(id)"
    ]);
});

withProject("refs: объявление и вызовы через цепочку Import", async project => {
    await run(project, "index", "build");

    const result = await run(project, "refs", "Helper");

    assert.strictEqual(result.code, 0, result.stderr.join("\n"));
    assert.deepStrictEqual(result.stdout, [
        "lib/base.mac:7  Macro Helper(a, b)",
        "lib/derived.mac:5  return Helper(1, 2);",
        "main.mac:5  Helper(3, 4);"
    ]);
});

withProject("неизвестное имя и неизвестный параметр", async project => {
    const missing = await run(project, "refs", "Nope");

    assert.strictEqual(missing.code, 1);

    const bad = await run(project, "def", "x", "--bogus");

    assert.strictEqual(bad.code, 2);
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

    console.log(
        failed === 0
            ? "\nПройдено: " + passed
            : "\nПройдено: " + passed + ", провалено: " + failed
    );

    if (failed > 0) {
        process.exitCode = 1;
    }
})();
