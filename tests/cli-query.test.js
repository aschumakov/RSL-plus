"use strict";

/**
 * Команды запросов командной строки: def, symbols, outline, imports,
 * hierarchy, refs, quality, index.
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
const { plan: test, runPlanned } = require("./helpers/suite");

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

    /* Итог — первые строки с «#»; остальное — сами результаты. */
    return {
        code,
        stdout: stdout.filter(line => !line.startsWith("# ")),
        summary: stdout.filter(line => line.startsWith("# ")).join("\n"),
        stderr
    };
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

withProject("состав проекта — как в редакторе: служебные каталоги и .rslplus.json", async project => {
    const write = (name, text) => {
        fs.mkdirSync(path.dirname(path.join(project.root, name)), { recursive: true });
        fs.writeFileSync(path.join(project.root, name), text, "utf8");
    };

    write("backup/old.mac", "Macro OnlyHere()\nEnd;\n");
    write("legacy/x.mac", "Macro OnlyHere()\nEnd;\n");
    write("src/y.mac", "Macro OnlyHere()\nEnd;\n");

    const files = async () => (await run(project, "def", "OnlyHere"))
        .stdout.map(line => line.split(":")[0]);

    assert.deepStrictEqual(await files(), ["legacy/x.mac", "src/y.mac"]);

    write(".rslplus.json", '{ "exclude": ["legacy/**"] }');
    assert.deepStrictEqual(await files(), ["src/y.mac"]);

    write(".rslplus.json", '{ "excludes": [] }');

    const broken = await run(project, "def", "OnlyHere");

    assert.ok(
        broken.stderr.some(line => /Неизвестное поле: excludes/u.test(line)),
        broken.stderr.join("\n")
    );
});

withProject("def с текстом ошибки RS-Bank проекта не читает", async project => {
    const { RslCliCatalog } = require("../server/out/indexing/projectCatalog");
    const { verifyAll } = RslCliCatalog.prototype;

    RslCliCatalog.prototype.verifyAll = () => assert.fail("проект читают");

    try {
        const result = await run(project, "def", "Деление на нуль.");

        assert.match(result.summary, /^# ошибка RSL «деление на нуль»[^\n]*$/u);
        assert.deepStrictEqual(result.stdout, []);
        assert.deepStrictEqual(result.stderr, []);
    } finally {
        RslCliCatalog.prototype.verifyAll = verifyAll;
    }
});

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

    /* Private находится по всему проекту: файл знать не нужно. */
    fs.writeFileSync(
        path.join(project.root, "own.mac"),
        "Private Macro Hidden(x)\r\nEnd;\r\nMacro Open()\r\n  Hidden(1);\r\nEnd;\r\n",
        "utf8"
    );

    const hidden = await run(project, "def", "Hidden");

    assert.deepStrictEqual(hidden.stdout, ["own.mac:1  private macro Hidden(x)"]);
    assert.ok(/объявлений 1, из них не видны через Import: 1/u.test(hidden.summary), hidden.summary);

    const foreign = await run(project, "def", "Hidden", "--in", "main.mac");

    assert.deepStrictEqual(foreign.stdout, [], "чужой private из файла не виден");
    assert.ok(foreign.summary.includes("не найдено"), foreign.summary);

    const own = await run(project, "def", "Hidden", "--in", "own.mac");

    assert.deepStrictEqual(own.stdout, ["own.mac:1  private macro Hidden(x)"]);

    const found = await run(project, "symbols", "hidd");

    assert.deepStrictEqual(found.stdout, ["own.mac:1  private macro Hidden(x)"]);

    const body = await run(project, "def", "Open", "--body");

    assert.deepStrictEqual(body.stdout, [
        "own.mac:3  macro Open()",
        "3\tMacro Open()",
        "4\t  Hidden(1);",
        "5\tEnd;"
    ]);

    const used = await run(project, "refs", "Hidden");

    assert.deepStrictEqual(used.stdout, ["own.mac:4  Hidden(1);  // в Open"]);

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

    assert.strictEqual(result.stdout.length, 2, result.stdout.join("\n"));
    assert.ok(/найдено \d+, показано 2/u.test(result.summary), result.summary);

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

withProject("quality: файл, один макрос, пороги проекта", async project => {
    fs.writeFileSync(path.join(project.root, "pay.mac"), [
        "Class Pay()",
        "  Macro Find(name)",
        "    if (name)",
        "      return ExecSqlSelect(\"select a from b where c = '\" + name + \"'\");",
        "    end;",
        "  end;",
        "end;",
        "Macro Empty(a, b)",
        "end;",
        ""
    ].join("\r\n"));

    const whole = await run(project, "quality", "pay.mac");

    assert.strictEqual(whole.code, 0, whole.stderr.join("\n"));
    assert.strictEqual(
        whole.summary,
        "# pay.mac: макросов 2; замечаний 2: важных 1, стоит поправить 0, " +
        "на заметку 1"
    );
    assert.ok(whole.stdout.some(line =>
        line.startsWith("- строка 4, Pay.Find [sql-value]: В кавычки запроса вклеено: name.")));
    /* Строка кода рядом: агенту незачем перечитывать файл. */
    assert.ok(whole.stdout.some(line =>
        line.startsWith("    > return ExecSqlSelect(")));

    /* Сообщения check — в том же отчёте, мелочь одной строкой. */
    assert.ok(whole.stdout.includes(
        "- строка 8, Empty [unused-declaration]: Объявлено, но не используется: a, b"
    ), whole.stdout.join("\n"));

    const one = await run(project, "quality", "pay.mac", "--macro", "pay.find");

    assert.ok(one.summary.startsWith(
        "# pay.mac, Pay.Find: сложность 1, вложенность 1, строк кода "
    ), one.summary);
    assert.ok(one.stdout.includes("- 1: строки 3–5, if (name)"));

    const records = (await run(
        project, "quality", "pay.mac", "--format", "jsonl"
    )).stdout.map(line => JSON.parse(line));

    assert.deepStrictEqual(
        records.map(item => [
            item.kind, item.name, item.line, item.rule, item.level,
            item.complexity
        ]),
        [
            ["unit", "Pay.Find", 2, undefined, undefined, 1],
            ["unit", "Empty", 8, undefined, undefined, 0],
            ["finding", "Pay.Find", 4, "sql-value", "high", undefined],
            ["finding", "Empty", 8, "unused-declaration", "low", undefined]
        ]
    );
    assert.deepStrictEqual(
        records[3].details.map(item => item.line), [8, 8]
    );
    assert.match(records[2].fingerprint, /^[0-9a-f]{32}$/u);
    assert.notStrictEqual(records[2].fingerprint, records[3].fingerprint);

    /* Список файлов: раньше молча брался только первый. */
    const many = (await run(
        project, "quality", "pay.mac", "main.mac", "--format", "jsonl"
    )).stdout.map(line => JSON.parse(line));

    assert.deepStrictEqual(
        [...new Set(many.map(item => item.file))], ["pay.mac", "main.mac"]
    );
    assert.strictEqual((await run(
        project, "quality", "pay.mac", "main.mac", "--macro", "Empty"
    )).code, 2);

    /* Два одинаковых метода: молча взять первый — ответить не о том. */
    fs.writeFileSync(path.join(project.root, "twins.mac"), [
        "Class A()", "  Macro Run()", "  end;", "  Macro Go()", "  end;", "end;",
        "Class B()", "  Macro Run()", "  end;", "  Macro Go()", "  end;", "end;",
        "Macro Go()", "end;", ""
    ].join("\r\n"));

    const twins = await run(project, "quality", "twins.mac", "--macro", "run");

    assert.strictEqual(twins.code, 2);
    assert.ok(twins.stderr.join().includes(
        "несколько «run»: A.Run (строка 2), B.Run (строка 8)"
    ), twins.stderr.join());

    for (const name of ["B.Run", "Go"]) {
        assert.strictEqual((await run(
            project, "quality", "twins.mac", "--macro", name
        )).code, 0, name);
    }

    const missing = await run(project, "quality", "pay.mac", "--macro", "Нет");

    assert.strictEqual(missing.code, 2);
    assert.ok(missing.stderr.join().includes("нет макроса или класса Нет"));

    fs.writeFileSync(path.join(project.root, "rsl-plus.json"), JSON.stringify({
        quality: { maxParameters: 1, sqlConcatenation: false, maxComplexety: 3 }
    }));

    const tuned = await run(project, "quality", "pay.mac");

    assert.ok(tuned.stdout.some(line =>
        line.includes("Empty [parameters]: Параметров 2 при пороге 1")), tuned.stdout.join("\n"));
    assert.ok(!tuned.stdout.some(line => line.includes("В кавычки запроса")));
    /* Опечатка в настройке названа, а не проглочена. */
    assert.ok(tuned.summary.includes("неизвестная настройка quality.maxComplexety"));
});

withProject("quality: пароль не виден, отключённого нет", async project => {
    const value = "Qwerty987";
    const write = lines => fs.writeFileSync(
        path.join(project.root, "pay.mac"), lines.join("\r\n")
    );
    const quality = async (...rest) =>
        (await run(project, "quality", "pay.mac", ...rest)).stdout.join("\n");
    const settings = rules => fs.writeFileSync(
        path.join(project.root, "rsl-plus.json"),
        JSON.stringify({ diagnostics: { rules } })
    );

    /* На строке с паролем — и другие замечания: их код тоже без него. */
    write([
        "Macro T(a)",
        "  var password;",
        `  password = "${value}";`,
        `  a = "select x from t where n = '" + a + "'"; password = "${value}";`,
        "  ExecSql(a);",
        "  return password;",
        "End;"
    ]);

    for (const format of ["text", "jsonl"]) {
        for (const rules of [{}, { "hardcoded-password": "none" }]) {
            settings(rules);

            const text = await quality("--format", format);

            assert.ok(text.includes("overwritten-value"), text);
            assert.ok(text.includes("*".repeat(value.length)), text);
            assert.ok(!text.includes(value));
        }
    }

    const glued = [
        "Macro T(a)",
        "  a = \"select x from t where n = '\" + a + \"'\";",
        "  ExecSql(a);",
        "End;"
    ];

    write(glued);
    settings({});
    assert.ok((await quality()).includes("[sql-value]"));

    /* Правило выключает сообщение в Problems, у отчёта настройка своя. */
    settings({ "sql-value": "none" });
    assert.ok((await quality()).includes("[sql-value]"));

    settings({});

    /* Со скрытыми строками нет ни их значений, ни готового запроса. */
    for (const format of ["text", "jsonl"]) {
        const hidden = await quality("--hide-strings", "--format", format);

        assert.ok(hidden.includes("sql-value"), hidden);
        assert.ok(!/select|delete|update|SqlParam\(/iu.test(hidden), hidden);
    }

    glued.splice(1, 0, "  // rsl-disable-next-line sql-value");
    write(glued);
    assert.ok(!(await quality()).includes("[sql-value]"));
});

withProject("imports --reverse пишет Import как в коде", async project => {
    const write = (name, text) =>
        fs.writeFileSync(path.join(project.root, name), text, "utf8");

    write("consts.inc", "Const ONE = 1;\n");
    write("user.mac", 'Import "consts.inc";\nMacro U()\nEnd;\n');

    assert.deepStrictEqual(
        (await run(project, "imports", "consts.inc", "--reverse")).stdout,
        ['user.mac:1  Import "consts.inc"']
    );
});

withProject("imports: прямые, замыкание и обратные", async project => {
    const direct = await run(project, "imports", "main.mac");

    assert.deepStrictEqual(direct.stdout, ["lib/derived.mac  derived  ← main.mac:1"]);

    const closure = await run(project, "imports", "main.mac", "--closure");

    assert.deepStrictEqual(closure.stdout, [
        "lib/derived.mac  derived  ← main.mac:1",
        "  lib/base.mac  base  ← lib/derived.mac:1"
    ]);

    const reverse = await run(project, "imports", "base", "--reverse", "--closure");

    assert.deepStrictEqual(reverse.stdout, [
        "lib/derived.mac:1  Import base",
        "  main.mac:1  Import derived"
    ]);
    assert.ok(/импортируют файлов 1, с учётом цепочек 2/u.test(reverse.summary), reverse.summary);

    /* Строка — самого имени, а не слова Import; ненайденные — в итоге. */
    fs.writeFileSync(
        path.join(project.root, "many.mac"),
        "// шапка\r\nImport derived,\r\n    nowhere,\r\n    base;\r\n",
        "utf8"
    );

    const many = await run(project, "imports", "many.mac");

    assert.deepStrictEqual(many.stdout, [
        "lib/derived.mac  derived  ← many.mac:2",
        "nowhere  (не найден в проекте и библиотеках)  ← many.mac:3",
        "lib/base.mac  base  ← many.mac:4"
    ]);
    assert.ok(many.summary.includes("не найдены: nowhere (many.mac:3)"), many.summary);
});

withProject("hierarchy: предки и потомки", async project => {
    const up = await run(project, "hierarchy", "Invoice");

    assert.deepStrictEqual(up.stdout, [
        "lib/base.mac:1  class BaseDoc(id)",
        "  lib/derived.mac:3  class (BaseDoc) Invoice(id)"
    ]);

    /* Класс внутри macro и private-класс — тоже наследники. */
    fs.writeFileSync(
        path.join(project.root, "local.mac"),
        "Import base;\r\nMacro Dialog()\r\n  class (BaseDoc) TLocal\r\n    var res = 0;\r\n" +
            "    macro Show()\r\n    end;\r\n  end;\r\n  var inner = 1;\r\nEnd;\r\n",
        "utf8"
    );

    const nested = await run(project, "hierarchy", "BaseDoc", "--down");

    assert.ok(
        nested.stdout.includes("  local.mac:3  class (BaseDoc) TLocal()  (внутри macro Dialog)"),
        nested.stdout.join("\n")
    );
    assert.ok(/прямых наследников 2, всего 2/u.test(nested.summary), nested.summary);

    /* Локальные переменные macro объявлениями для поиска не становятся. */
    assert.deepStrictEqual((await run(project, "def", "inner")).stdout, []);
    fs.rmSync(path.join(project.root, "local.mac"));

    const down = await run(project, "hierarchy", "BaseDoc", "--down");

    assert.deepStrictEqual(down.stdout, [
        "lib/base.mac:1  class BaseDoc(id)",
        "  lib/derived.mac:3  class (BaseDoc) Invoice(id)"
    ]);
});

withProject("hierarchy: одноимённые классы — разные деревья", async project => {
    const write = (name, ...lines) =>
        fs.writeFileSync(path.join(project.root, name), lines.join("\r\n"), "utf8");
    const tree = async (...argv) => (await run(project, "hierarchy", ...argv));

    write("a.mac", "Import top;", "Class (TTop) TDoc()", "End;");
    write("top.mac", "Class TTop()", "End;");
    write("b.mac", "Private Class TDoc()", "End;", "Class (TDoc) ChildB()", "End;");
    write("c.mac", "Import a;", "Class (TDoc) ChildA()", "End;");

    const both = await tree("TDoc");

    /* Глубина второго дерева от первого не зависит. */
    assert.deepStrictEqual(both.stdout, [
        "top.mac:1  class TTop()",
        "  a.mac:2  class (TTop) TDoc()",
        "    c.mac:2  class (TDoc) ChildA()",
        "b.mac:1  private class TDoc()",
        "  b.mac:3  class (TDoc) ChildB()"
    ]);
    assert.match(both.summary, /предков 1, прямых наследников 2, всего 2/u);

    /* Предка не видно, а кандидатов несколько: так и сказано. */
    write("d1.mac", "Class TTwo()", "End;");
    write("d2.mac", "Class TTwo()", "End;");
    write("part.mac", "Class (TTwo) TPart()", "End;");
    assert.match((await tree("TPart")).stdout[0], /^class TTwo {2}\(одноимённых классов 2, /u);
    assert.strictEqual((await tree("TTwo")).stdout
        .filter(line => /TPart.*один из одноимённых/u.test(line)).length, 2);

    /* Кандидат один — он и предок, хотя Import в файле нет. */
    fs.rmSync(path.join(project.root, "d2.mac"));
    assert.deepStrictEqual((await tree("TPart")).stdout,
        ["d1.mac:1  class TTwo()", "  part.mac:1  class (TTwo) TPart()"]);

    /* Цепочка по кругу обход не зацикливает. */
    write("ring.mac", "Class (TRingB) TRingA()", "End;", "Class (TRingA) TRingB()", "End;");
    assert.strictEqual((await tree("TRingA")).code, 0);
});

withProject("hierarchy: класс внутри Macro — предок только там", async project => {
    const write = (name, ...lines) =>
        fs.writeFileSync(path.join(project.root, name), lines.join("\r\n"), "utf8");
    const up = async name =>
        (await run(project, "hierarchy", name, "--up")).stdout[0].split("  ")[0];

    write("rates.mac", "Class TDoc()", "  Private Macro Secret()", "  End;", "End;");
    write("user.mac", "Import rates;", "Macro LocalContext()", "  Class TDoc()", "  End;",
        "  Class (TDoc) TInner()", "  End;", "End;", "Class (TDoc) TOuter()", "End;");

    assert.strictEqual(await up("TOuter"), "rates.mac:1");
    assert.strictEqual(await up("TInner"), "user.mac:3");
    /* И приватные методы настоящего предка доступны. */
    assert.deepStrictEqual(
        (await run(project, "def", "TDoc.Sec*", "--in", "user.mac")).stdout,
        ["rates.mac  TDoc.Secret:2 private"]);

    /* Методы Show у двух классов — разные области. */
    write("twins.mac",
        "Class TA()", "  Macro Show()", "    Class TB()", "    End;",
        "    Class (TB) TB1()", "    End;", "  End;", "End;",
        "Class TC()", "  Macro Show()", "    Class TB()", "    End;",
        "    Class (TB) TB2()", "    End;", "  End;", "End;");
    assert.strictEqual(await up("TB1"), "twins.mac:3");
    assert.strictEqual(await up("TB2"), "twins.mac:11");
});

withProject("hierarchy: подключённая поставка входит в дерево", async project => {
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-vendor-"));

    try {
        fs.writeFileSync(path.join(library, "vend.mac"),
            "Class TVendor()\r\nEnd;\r\nPrivate Class (TVendor) TMiddle()\r\nEnd;\r\n");
        fs.writeFileSync(path.join(library, "stray.mac"),
            "Class (TVendor) TStray()\r\nEnd;\r\n");
        fs.writeFileSync(path.join(project.root, "consumer.mac"),
            "Import vend;\r\nClass (TVendor) TVendorKid()\r\nEnd;\r\n");

        const tree = async name => (await run(
            project, "hierarchy", name, "--library", library
        )).stdout.map(line => line.replace(/\S*[\\/](?=vend\.mac)/u, ""));

        assert.deepStrictEqual(await tree("TVendorKid"), [
            "vend.mac:1  class TVendor()  (библиотека)",
            "  consumer.mac:2  class (TVendor) TVendorKid()"
        ]);
        /* Неподключённый stray.mac в дерево не попадает. */
        assert.deepStrictEqual(await tree("TVendor"), [
            "vend.mac:1  class TVendor()  (библиотека)",
            "  consumer.mac:2  class (TVendor) TVendorKid()",
            "  vend.mac:3  private class (TVendor) TMiddle()  (библиотека)"
        ]);
    } finally {
        fs.rmSync(library, { recursive: true, force: true });
    }
});

withProject("hierarchy: класс платформы — предки по справке и наследники в проекте", async project => {
    fs.writeFileSync(
        path.join(project.root, "mypay.mac"),
        "Import BankInter;\r\nclass (RsbBBPayment) TMyPayment\r\nend;\r\n",
        "utf8"
    );

    const platform = await run(project, "hierarchy", "RsbBBPayment");

    assert.strictEqual(platform.code, 0, platform.stderr.join("\n"));
    assert.ok(/^class RsbPayment .*Import PaymInter/u.test(platform.stdout[0]), platform.stdout.join("\n"));
    assert.ok(/^ {2}class RsbBBPayment \(RsbPayment\) .*Import BankInter/u.test(platform.stdout[1]));
    assert.ok(platform.stdout[2].startsWith("    mypay.mac:2  class (RsbBBPayment) TMyPayment"), platform.stdout[2]);
    assert.ok(/наследников в платформе 0, в проекте 1/u.test(platform.summary), platform.summary);

    /* Класс проекта: предки продолжаются в платформе. */
    const own = await run(project, "hierarchy", "TMyPayment", "--up");

    assert.ok(/^class RsbPayment /u.test(own.stdout[0]), own.stdout.join("\n"));
    assert.ok(/^ {2}class RsbBBPayment /u.test(own.stdout[1]));
});

withProject("refs: объявление и вызовы через цепочку Import", async project => {
    await run(project, "index", "build");

    const result = await run(project, "refs", "Helper");

    assert.strictEqual(result.code, 0, result.stderr.join("\n"));
    assert.deepStrictEqual(result.stdout, [
        "lib/derived.mac:5  return Helper(1, 2);  // в Invoice.Total",
        "main.mac:5  Helper(3, 4);  // в Run"
    ]);
    assert.ok(
        result.summary.startsWith("# lib/base.mac:7  macro Helper(a, b)\n# использований 2 в файлах: 2"),
        result.summary
    );

    const counted = await run(project, "refs", "Helper", "--count");

    assert.deepStrictEqual(counted.stdout, []);
    assert.strictEqual(counted.summary, result.summary);
});

withProject("refs: одинаковые вызовы сводятся в одну строку", async project => {
    for (let at = 1; at <= 6; at++) {
        fs.writeFileSync(
            path.join(project.root, "job" + at + ".mac"),
            "Import base;\r\nHelper(0,  " + (at === 6 ? "9" : "0") + ");\r\n",
            "utf8"
        );
    }

    const result = await run(project, "refs", "Helper");

    assert.ok(result.summary.includes("использований 8 в файлах: 8"), result.summary);
    assert.strictEqual(result.stdout[0], "[5] Helper(0, 0);");
    assert.strictEqual(
        result.stdout[1],
        "  job1.mac:2, job2.mac:2, job3.mac:2, job4.mac:2, job5.mac:2"
    );
    assert.strictEqual(result.stdout.length, 5, result.stdout.join("\n"));

    const raw = await run(project, "refs", "Helper", "--format", "jsonl");

    assert.strictEqual(raw.stdout.length, 8, "jsonl — без сводки строк");
    assert.ok(raw.stdout.every(line => JSON.parse(line).file));
});

withProject("новое имя в изменённом файле находится и при старом индексе", async project => {
    await run(project, "index", "build");
    fs.writeFileSync(
        path.join(project.root, "main.mac"),
        "Macro Run()\r\nEnd;\r\nMacro Brand()\r\nEnd;\r\n",
        "utf8"
    );

    const result = await run(project, "def", "Brand");

    assert.deepStrictEqual(result.stdout, ["main.mac:3  macro Brand()"]);
});

withProject("сервер и командная строка пишут одинаковую запись индекса", async project => {
    const { readCompactModule } = require("../server/out/indexing/compactModuleReader");
    const { readCatalogRecord } = require("../server/out/indexing/projectCatalog");
    const { pathToFileURL } = require("url");
    const file = path.join(project.root, "own.mac");

    fs.writeFileSync(
        file,
        "Import base;\r\nPrivate Macro Hidden(x)\r\n  class TIn\r\n  end;\r\nEnd;\r\n",
        "utf8"
    );

    const server = await readCompactModule({
        id: 1,
        uri: pathToFileURL(file).toString(),
        generation: 0
    });
    const own = readCatalogRecord(file);

    assert.strictEqual(server.status, "indexed");
    assert.deepStrictEqual(server.details, own.details);
    assert.deepStrictEqual(own.details.importLines, [0]);
    assert.deepStrictEqual(
        own.details.hidden.map(item => [item.name, item.inside]),
        [["Hidden", undefined], ["TIn", "Hidden"]]
    );
    /* Для редактора скрытое остаётся скрытым. */
    assert.deepStrictEqual(server.declarations, []);
});

withProject("def --body: тексты только первых трёх одноимённых", async project => {
    for (let at = 0; at < 5; at++) {
        fs.writeFileSync(
            path.join(project.root, "copy" + at + ".mac"),
            (at === 4 ? "" : "Private ") + "Macro Copied()\n  return 1;\nEnd;\n"
        );
    }

    const { stdout, summary } = await run(project, "def", "Copied", "--body");

    assert.ok(summary.includes("тексты — у первых 3"), summary);
    assert.strictEqual(
        stdout.filter(line => line.includes("return 1;")).length, 3
    );
    assert.ok(stdout[0].startsWith("copy4.mac:1"), "видимое — первым");
    assert.strictEqual(
        stdout.filter(line => line.startsWith("copy")).length, 5
    );
});

withProject("папка в имени файла — часть вопроса", async project => {
    for (const command of ["outline", "quality", "imports"]) {
        const { code, stderr, stdout } =
            await run(project, command, "missing/base.mac");

        assert.strictEqual(code, 3, command);
        assert.deepStrictEqual(stdout, [], command);
        assert.match(
            stderr.join("\n"),
            /файл не найден: missing\/base\.mac; с таким именем есть lib\/base\.mac/u
        );
    }

    fs.mkdirSync(path.join(project.root, "deep", "lib"), { recursive: true });
    fs.writeFileSync(
        path.join(project.root, "deep", "lib", "far.mac"), "Macro Far()\nEnd;\n"
    );

    for (const name of ["far", "far.mac", "lib/far.mac", "LIB\\far"]) {
        const { code, stdout } = await run(project, "outline", name);

        assert.strictEqual(code, 0, name);
        assert.ok(stdout.join("\n").includes("Far"), name);
    }

    assert.strictEqual((await run(project, "outline", "ib/far.mac")).code, 3,
        "часть имени папки — не папка");
});

withProject("закрытый канал (| head) — не сбой", async project => {
    fs.writeFileSync(path.join(project.root, "big.mac"), Array.from(
        { length: 5000 }, (_item, at) => "Macro LongEnoughName" + at + "()\nEnd;\n"
    ).join(""));

    const child = require("child_process").spawn(process.execPath, [
        path.join(__dirname, "..", "bin", "rsl-plus.js"),
        "outline", "big.mac", "--context", project.root,
        "--index-dir", project.indexDirectory
    ], { cwd: project.root });
    let errors = "";

    child.stderr.on("data", part => { errors += part; });
    child.stdout.once("data", () => child.stdout.destroy());
    await new Promise(resolve => child.once("close", resolve));

    assert.ok(!errors.includes("EPIPE"), errors.slice(0, 400));
});

withProject("неизвестное имя и неизвестный параметр", async project => {
    const missing = await run(project, "refs", "Nope");

    assert.strictEqual(missing.code, 1);

    const bad = await run(project, "def", "x", "--bogus");

    assert.strictEqual(bad.code, 2);
});

void withProject("текст: сперва объявления и шапки, а у длинной строки видно совпадение", async project => {
    const write = (name, lines) => fs.writeFileSync(
        path.join(project.root, name), "\uFEFF" + lines.join("\r\n"), "utf8"
    );

    write("a.mac", ["Macro A()", ...Array(60).fill("  MsgBox(\"ошибка конвертации\");"), "End;"]);
    write("b.mac", ["Var hex = \"" + "0A".repeat(40) + "конверт\";"]);
    write("y.mac", ["// Конвертация валюты вклада", "Import a;"]);
    write("z.mac", ["Private Macro КонвертацияВалюты(sum)", "End;"]);

    const first = await run(project, "text", "конверт", "--limit", "4");

    assert.deepStrictEqual(first.stdout.slice(0, 3).map(line => line.split("  ")[0]),
        ["z.mac:1", "y.mac:1", "a.mac:2"]);
    assert.match(first.summary, /совпадений 63 .*сперва объявления и шапки/u);

    /* Страницы не повторяют и не теряют места. */
    const seen = [];

    for (let page = 1; page <= 16; page++) {
        const { stdout } = await run(
            project, "text", "конверт", "--limit", "4", "--page", String(page)
        );

        seen.push(...stdout.filter(line => /^\w+\.mac:/u.test(line))
            .map(line => line.split("  ")[0]));
    }

    assert.strictEqual(seen.length, 63);
    assert.strictEqual(new Set(seen).size, 63);
    assert.strictEqual(seen[62], "b.mac:1", "закодированные данные — в конце");

    /* Всё поместилось — порядок прежний, по файлам. */
    const all = await run(project, "text", "конверт", "--limit", "100");

    assert.ok(all.stdout[0].startsWith("a.mac:2 "), all.stdout[0]);
    assert.doesNotMatch(all.summary, /сперва/u);

    write("long.mac", ["    x = \"" + "слово ".repeat(60) + "\"; // искомое тут"]);

    const long = await run(project, "text", "искомое");

    assert.match(long.stdout[0], /^long\.mac:1 {2}комментарий {2}….*\/\/ искомое тут$/u);
    assert.ok(long.stdout[0].length < 200);
});

withProject("файлы по маске и шапка в составе файла", async project => {
    fs.writeFileSync(path.join(project.root, "lib", "b155.mac"),
        "\uFEFF// Операции с залогами\r\nMacro Run()\r\nEnd;\r\n", "utf8");

    const found = await run(project, "def", "B1*.mac");

    assert.strictEqual(found.code, 0);
    assert.match(found.summary, /файлы проекта «B1\*\.mac»: 1;/u);
    assert.deepStrictEqual(found.stdout, ["lib/b155.mac:1  Операции с залогами"]);
    assert.strictEqual((await run(project, "def", "lib/*")).stdout.length, 3);
    assert.strictEqual((await run(project, "def", "lib\\b1*")).stdout.length, 1);
    /* Маска без каталога — только имя файла. */
    assert.strictEqual((await run(project, "def", "li*.mac")).stdout.length, 0);
    assert.strictEqual(
        (await run(project, "def", "b1*.mac|ma*.mac")).stdout.length, 2);

    assert.match((await run(project, "outline", "lib/b155.mac")).summary,
        /# шапка: Операции с залогами/u);
    assert.doesNotMatch((await run(project, "outline", "lib/base.mac")).summary, /шапка/u);
});

withProject("объявления по маске: строка на файл, без текста и переменных", async project => {
    fs.writeFileSync(path.join(project.root, "z.mac"), "\uFEFF" + [
        "// Конвертация", "Var конвертер;",
        "Private Macro КонвертФИ()", "  Println(\"конверт\");", "End;",
        "Class TRate()", "  Macro ПолучитьКонверт()", "  End;", "End;"
    ].join("\r\n"), "utf8");

    const found = await run(project, "def", "*конверт*|help*");

    assert.strictEqual(found.code, 0);
    assert.match(found.summary, /«\*конверт\*\|help\*»: 3 в файлах: 2;/u);
    assert.deepStrictEqual(found.stdout, [
        "lib/base.mac  Helper:7",
        "z.mac  КонвертФИ:3 private, TRate.ПолучитьКонверт:7"
    ]);
    assert.deepStrictEqual(
        (await run(project, "def", "*конверт*", "--kind", "var")).stdout,
        ["z.mac  конвертер:2"]);
    /* Процедуры зовутся иначе, а имя файла подходит. */
    assert.match((await run(project, "def", "*deriv*")).summary,
        /файлов с таким именем 1: lib\/derived\.mac/u);
    assert.doesNotMatch(found.summary, /файлов с таким именем/u);
    /* Маска — всё имя, а не его часть. */
    assert.deepStrictEqual((await run(project, "def", "elp*")).stdout, []);
});

withProject("маска видит то же, что и точное имя: Import, private, библиотека", async project => {
    const write = (name, ...lines) => {
        fs.mkdirSync(path.dirname(path.join(project.root, name)), { recursive: true });
        fs.writeFileSync(path.join(project.root, name), lines.join("\r\n"), "utf8");
    };

    write("rates.mac", "Macro RateAlpha()", "End;", "Private Macro RateHidden()", "End;");
    write("other.mac", "Macro RateOther()", "End;");
    write("user.mac", "Import rates;", "Private Macro RateOwn()", "End;");

    const names = async (...argv) => (await run(project, ...argv)).stdout.join("\n");

    for (const command of [["def", "Rate*"], ["symbols", "Rate"]]) {
        const seen = await names(...command, "--in", "user.mac");

        assert.match(seen, /RateAlpha/u);
        assert.match(seen, /RateOwn/u);
        assert.doesNotMatch(seen, /RateOther|RateHidden/u, command.join(" "));
        assert.match(await names(...command), /RateOther[^]*RateHidden/u);
    }

    const scoped = await run(project, "def", "Rate*", "--in", "user.mac");

    assert.match(scoped.summary, /видно из user\.mac/u);
    /* Файлы — тоже только видимые. */
    assert.strictEqual(await names("def", "*.mac", "--in", "user.mac"),
        "rates.mac:1  \nuser.mac:1  ");
    assert.doesNotMatch((await run(project, "def", "other*", "--in", "user.mac"))
        .summary, /файлов с таким именем/u);

    /* Поставка, которую проект подключает, находится и маской. */
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-mask-lib-"));

    try {
        fs.writeFileSync(path.join(library, "bank.mac"),
            "Macro RateBank()\r\nEnd;\r\nPrivate Macro RateInner()\r\nEnd;\r\n");
        write("user.mac", "Import rates, bank;");

        const wide = await names("def", "Rate*", "--library", library);

        assert.match(wide, /bank\.mac {2}RateBank:1 {2}\(библиотека\)$/u);
        assert.doesNotMatch(wide, /RateInner/u);
    } finally {
        fs.rmSync(library, { recursive: true, force: true });
    }
});

withProject("приватный член виден наследнику, что бы ещё ни нашлось", async project => {
    const write = (name, ...lines) =>
        fs.writeFileSync(path.join(project.root, name), "\uFEFF" + lines.join("\r\n"), "utf8");

    write("doc.mac", "Class TDoc()", "  Macro ReadDoc()", "  End;",
        "  Private Macro Secret()", "  End;", "End;",
        "Class TAlien()", "  Private Macro SecretAlien()", "  End;", "End;");
    write("child.mac", "Import doc;", "Class (TDoc) TChild()", "End;");
    write("grand.mac", "Import child;", "Macro Host()",
        "  Class (TChild) TGrand()", "  End;", "End;");
    write("plain.mac", "Import child;", "Macro Q()", "End;");
    /* Одноимённый класс другого файла наследником TDoc не делает. */
    write("twin.mac", "Import doc;", "Private Class TDoc()", "End;",
        "Class (TDoc) TOwn()", "End;");

    const both = ["doc.mac  TDoc.ReadDoc:2, TDoc.Secret:4 private"];
    const open = ["doc.mac  TDoc.ReadDoc:2"];
    const find = async (...argv) => (await run(project, "def", ...argv)).stdout;

    for (const heir of ["child.mac", "grand.mac"]) {
        assert.deepStrictEqual(await find("TDoc.*", "--in", heir), both, heir);
        assert.deepStrictEqual(
            await find("TDoc.Sec*|TDoc.Read*", "--in", heir), both, heir);
        assert.deepStrictEqual(await find("Secret*", "--in", heir),
            ["doc.mac  TDoc.Secret:4 private"], heir);
    }

    for (const stranger of ["plain.mac", "twin.mac"]) {
        assert.deepStrictEqual(await find("TDoc.*", "--in", stranger), open, stranger);
        assert.deepStrictEqual(await find("TDoc.Sec*", "--in", stranger), [], stranger);
        assert.deepStrictEqual(await find("Secret", "--in", stranger), [], stranger);
    }

    const exact = await run(project, "def", "Secret", "--in", "child.mac");

    assert.deepStrictEqual(exact.stdout, ["doc.mac:4  private macro TDoc.Secret()"]);
    assert.doesNotMatch(exact.summary, /не видны/u);
});

withProject("поставка помечена и идёт после проекта и с --in", async project => {
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-supply-"));

    try {
        fs.writeFileSync(path.join(library, "abank.mac"), "Macro RateBank()\r\nEnd;\r\n");
        fs.writeFileSync(path.join(project.root, "zrates.mac"), "Macro RateZ()\r\nEnd;\r\n");
        fs.writeFileSync(path.join(project.root, "user.mac"), "Import abank, zrates;\r\n");

        const find = async (...argv) => (await run(project, ...argv,
            "--in", "user.mac", "--library", library)).stdout;
        const mask = await find("def", "Rate*");

        assert.strictEqual(mask[0], "zrates.mac  RateZ:1");
        assert.match(mask[1], /abank\.mac {2}RateBank:1 {2}\(библиотека\)$/u);
        assert.match((await find("symbols", "Rate"))[1],
            /macro RateBank\(\) {2}\(библиотека\)$/u);
        assert.match((await find("def", "RateBank"))[0], / {2}\(библиотека\)$/u);
    } finally {
        fs.rmSync(library, { recursive: true, force: true });
    }
});

withProject("маска называет, чем закрыто объявление", async project => {
    fs.writeFileSync(path.join(project.root, "z.mac"), [
        "Macro OuterR()", "  Macro InnerR()", "  End;", "End;",
        "Local Macro LocalR()", "End;",
        "Private Class TInnR()", "  Macro OpenR()", "  End;", "End;"
    ].join("\r\n"));

    assert.deepStrictEqual((await run(project, "def", "*nR|*rR|*lR|Open*")).stdout, [
        "z.mac  OuterR:1, InnerR:2 (внутри macro OuterR), LocalR:5 local, " +
        "TInnR:7 private, TInnR.OpenR:8 (класс private)"
    ]);
    assert.deepStrictEqual((await run(project, "def", "OpenR")).stdout,
        ["z.mac:8  macro TInnR.OpenR()  (класс private)"]);
});

withProject("маски через |: каждая сравнивается по-своему", async project => {
    const write = name => {
        fs.mkdirSync(path.dirname(path.join(project.root, name)), { recursive: true });
        fs.writeFileSync(path.join(project.root, name), "Macro Any()\r\nEnd;\r\n");
    };

    ["dir/rates.mac", "extra/another.mac", "extra/rates.mac", "double.mac.inc"]
        .forEach(write);

    const files = async mask => (await run(project, "def", mask)).stdout
        .map(line => line.split(":")[0]);

    assert.deepStrictEqual(await files("dir/*.mac|another*.mac"),
        ["dir/rates.mac", "extra/another.mac"]);
    /* Названное расширение — это оно и есть, забытое — любое. */
    assert.ok(!(await files("*.mac")).includes("double.mac.inc"));
    assert.deepStrictEqual(await files("doub*.inc"), ["double.mac.inc"]);
    assert.deepStrictEqual(await files("dir/rates"), []);
    assert.deepStrictEqual(await files("dir/rates*"), ["dir/rates.mac"]);
    assert.deepStrictEqual(await files("dir/rates|extra/rates"),
        ["dir/rates.mac", "extra/rates.mac"]);

    /* Имена и файлы одним запросом. */
    const mixed = await run(project, "def", "help*|dir/*.mac");

    assert.deepStrictEqual(mixed.stdout, ["lib/base.mac  Helper:7", "dir/rates.mac:1  "]);
    /* С точкой — член класса. */
    assert.deepStrictEqual((await run(project, "def", "BaseDoc.*")).stdout,
        ["lib/base.mac  BaseDoc.Print:3"]);
    assert.notStrictEqual((await run(project, "def", "|")).code, 0);
});

withProject("точку входа шага операции зовёт ядро, а не проект", async project => {
    fs.writeFileSync(path.join(project.root, "step.mac"), [
        "Macro ExecuteStep(doc)", "End;",
        "Private Macro CheckStepAction()", "End;",
        "Macro Lost()", "End;"
    ].join("\r\n"), "utf8");
    assert.strictEqual((await run(project, "index", "build")).code, 0);

    const refs = await run(project, "refs", "ExecuteStep");

    assert.match(refs.summary, /использований 0 [^]*точка входа шага операции/u);
    assert.doesNotMatch((await run(project, "refs", "Lost")).summary, /шага операции/u);

    const unused = (await run(project, "unused", "step.mac")).stdout;
    const about = name => unused.find(line => line.includes(name));

    assert.match(about("ExecuteStep"), /точка входа шага операции/u);
    /* Закрытую процедуру ядро не вызовет. */
    assert.doesNotMatch(about("CheckStepAction"), /шага операции/u);
    assert.doesNotMatch(about("Lost"), /шага операции/u);

    assert.match((await run(project, "imports", "step.mac", "--reverse")).summary,
        /есть ExecuteStep, похоже на макрос шага операции/u);
    assert.match((await run(project, "imports", "main.mac", "--reverse")).summary,
        /записан в базе и отсюда не виден/u);
    assert.doesNotMatch(
        (await run(project, "imports", "lib/base.mac", "--reverse")).summary,
        /записан в базе/u
    );
});

runPlanned();
