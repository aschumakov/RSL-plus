"use strict";

/**
 * Проверки того, что ломается только при запуске.
 *
 * Файл без BOM, запрос с ошибкой, процедура, названная строкой, забытый
 * аргумент встроенной функции: редактор это пропускал, а в банке такое чинили
 * после выкладки. Рядом — случаи, где проверки обязаны молчать: каждый взят
 * из рабочего проекта.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createSqlCallScan } = require("../server/out/analysis/sql/sqlCalls");
const { runRslCheck } = require("../server/out/cli/checkCommand");
const { lexRsl, syntaxTokens } = require("../server/out/parsing/lexer");
const { test } = require("./helpers/suite");

process.env.RSL_PLUS_INDEX_DIR =
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-release-index-"));

const STRICT = JSON.stringify({ diagnostics: { unknownVariables: "strict" } });

/** Сообщения первого файла: «код:строка», по порядку. */
function check(files, wanted) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-release-"));

    fs.writeFileSync(path.join(root, "rsl-plus.json"), STRICT);

    for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, name), Array.isArray(content)
            ? content.join("\r\n") + "\r\n" : content);
    }

    const lines = [];
    const code = runRslCheck(
        ["--context", root, "--format", "jsonl", Object.keys(files)[0]], root,
        { stdout: line => lines.push(line), stderr: () => undefined }
    );

    assert.strictEqual(code, 0);

    return lines.map(line => JSON.parse(line))
        .filter(item => item.record === "diagnostic" && wanted.includes(item.code))
        .map(item => ({
            place: item.code + ":" + item.start.line,
            message: item.message,
            severity: item.severity
        }));
}

const places = (files, ...wanted) =>
    check(files, wanted).map(({ place }) => place);
const macro = (...lines) => ({
    "main.mac": ["Macro T(id, x)", ...lines, "End;", "T(1, 2);"]
});

test("файл в UTF-8 без BOM и с двойным BOM", () => {
    const BOM = Buffer.from([0xEF, 0xBB, 0xBF]);
    const text = Buffer.from("Macro T()\r\n  MsgBox(\"Документ не найден\");\r\nEnd;\r\n");
    const comment = Buffer.from("// Документ не найден\r\nMacro T()\r\nEnd;\r\n");
    const found = content => check({ "main.mac": content },
        ["missing-byte-order-mark", "extra-byte-order-mark"])
        .map(({ place, severity }) => place + " " + severity);

    assert.deepStrictEqual(found(text), ["missing-byte-order-mark:2 warning"]);
    /* В комментарии портится только он сам. */
    assert.deepStrictEqual(found(comment),
        ["missing-byte-order-mark:1 information"]);
    assert.deepStrictEqual(found(Buffer.concat([BOM, text])), []);
    assert.deepStrictEqual(found(Buffer.concat([BOM, BOM, text])),
        ["extra-byte-order-mark:1 warning"]);
    /* CP866: «Привет» и псевдографика — не UTF-8. */
    assert.deepStrictEqual(found(Buffer.concat([
        Buffer.from("// "), Buffer.from([0x8F, 0xE0, 0xA8, 0xA2, 0xA5, 0xE2, 0xC4, 0xC4]),
        Buffer.from("\r\nMacro T()\r\nEnd;\r\n")
    ])), []);
});

test("SQL: лишняя запятая, два AND, колонки и значения INSERT", () => {
    const sql = (...lines) => places(macro(...lines), "sql-syntax");

    assert.deepStrictEqual(sql(
        '  ExecSql("update dpay_dbt set a = 1, b = 2, where c = 3");',
        '  ExecSqlSelect("select a, b, from dpay_dbt");',
        '  ExecSqlSelect("select a from dpay_dbt where a = 1 and and b = 2");',
        '  ExecSql("insert into dpay_dbt (a, b) values (1, 2, 3)");'
    ), ["sql-syntax:2", "sql-syntax:3", "sql-syntax:4", "sql-syntax:5"]);
    assert.deepStrictEqual(sql(
        '  ExecSql("update dpay_dbt set a = \', where\' where c = 3");',
        '  ExecSqlSelect("select a /* , from */ from dpay_dbt");',
        /* Запятые внутри функции и подзапроса — не граница значения. */
        '  ExecSql("insert into dpay_dbt (a, b) values (nvl(1, 2), (select max(c) from t))");',
        '  ExecSql("insert into dpay_dbt (a, b) select 1, 2, 3 from dual");',
        /* Кусок неизвестен: он мог принести что угодно. */
        '  ExecSql("insert into dpay_dbt (a, b) values (1, " + x + ")");'
    ), []);
});

test("SQL: слова слиплись на стыке строк", () => {
    const glued = (...lines) => places(macro(...lines), "sql-glued-words");

    assert.deepStrictEqual(glued(
        '  ExecSqlSelect("select t_name" +',
        '    "from dparty_dbt");'
    ), ["sql-glued-words:3"]);
    assert.deepStrictEqual(glued(
        '  ExecSqlSelect("select t_name " +',
        '    "from dparty_dbt where t_id = 1" +',
        /* После числа Oracle запрос разбирает. */
        '    "and t_kind = 2");'
    ), []);
    /* Запрос собрали раньше, а запускает его команда. */
    assert.deepStrictEqual(glued(
        '  var sql = "select t_name from dparty_dbt where t_id = x" +',
        '    "and t_kind = 2";',
        "  var cmd = RsdCommand(sql);",
        "  return RsdRecordset(cmd);"
    ), ["sql-glued-words:3"]);
    /* Проект запускает SQL и своими обёртками. */
    assert.deepStrictEqual(glued(
        '  var sql = "select t_name" +', '    "from dparty_dbt";',
        '  Own(sql, "delete from dpay_dbt" + "where t_id = 1");',
        '  return "select t_id" + "from dpay_dbt";'
    ), ["sql-glued-words:3", "sql-glued-words:4", "sql-glued-words:5"]);
    /* Не запрос; разорванное имя; строка внутри запроса. */
    assert.deepStrictEqual(glued(
        '  MsgBox("select record" + "from list");',
        '  ExecSqlSelect("select from" + "age from dual");',
        '  ExecSqlSelect("select \'a" + "from b\' from dual");'
    ), []);
    /* Такие же слова в другом макросе и в другом месте запроса — не стык. */
    assert.deepStrictEqual(glued(
        '  MsgBox("t_" + "order ");', '  ExecSqlSelect("select t_order from dual");',
        '  ExecSqlSelect("select t_a, t_order from dual where t_c = \'t_" + "order \'");'
    ), []);
    /* FROM внутри EXTRACT и подзапроса запросу не замена. */
    assert.deepStrictEqual(glued(
        '  ExecSqlSelect("select t_name" +',
        '    "from dparty_dbt where extract(year from t_date) = 2026");',
        '  ExecSqlSelect("select t_name, (select max(t_id) from dual) t_id" +',
        '    "from dparty_dbt");',
        '  ExecSqlSelect("select t_a from t where t_b in (select t_from" +',
        '    "from dual)");'
    ), ["sql-glued-words:3", "sql-glued-words:5", "sql-glued-words:7"]);
    /* Запрос дописан следующим оператором; команда внутри вызова. */
    assert.deepStrictEqual(glued(
        '  var sql = "select t_name from dparty_dbt";',
        '  if (x) sql = sql + "where t_id = 1"; end;',
        "  ExecSqlSelect(sql);",
        '  return RsdRecordset(RsdCommand("select t_id" + "from dpay_dbt"));'
    ), ["sql-glued-words:3", "sql-glued-words:5"]);
});

test("SQL: длинный запрос проверяется за линейное время", () => {
    const time = count => {
        /* Куски разные: одинаковый нашёлся бы сразу в начале текста. */
        const parts = Array.from({ length: count },
            (_, at) => ` + "b${at}, t_${at} and"`);
        const tokens = syntaxTokens(lexRsl(
            'ExecSqlSelect("select a"' + parts.join("") + ");"
        ).tokens);
        let best = Infinity;

        for (let run = 0; run < 5; run++) {
            const start = process.hrtime.bigint();
            const scan = createSqlCallScan(tokens);

            while (scan.step());

            best = Math.min(best, Number(process.hrtime.bigint() - start));
            assert.strictEqual(scan.glued.length, count - 1);
        }

        return best;
    };

    /* То же, когда запрос дописывают операторами. */
    const append = count => {
        const tokens = syntaxTokens(lexRsl(
            'macro A(x)\nvar sql = "select a from t_dbt where a ";\n' +
            Array.from({ length: count }, (_, at) =>
                `sql = sql + "and id${at} = x";`).join("\n") +
            "\nExecSql(sql);\nend;"
        ).tokens);
        let best = Infinity;

        for (let run = 0; run < 5; run++) {
            const start = process.hrtime.bigint();
            const scan = createSqlCallScan(tokens);

            while (scan.step());

            best = Math.min(best, Number(process.hrtime.bigint() - start));
            assert.strictEqual(scan.glued.length, count - 1);
        }

        return best;
    };

    /*
     * Вчетверо длиннее — не в шестнадцать раз дольше. Попыток три: на занятой
     * машине один замер бывает случайно долгим.
     */
    const isLinear = (measure, count) => [1, 2, 3].some(() =>
        measure(count * 4) < measure(count) * 9);

    append(1000);
    assert.ok(isLinear(append, 1000));
    time(4000);
    assert.ok(isLinear(time, 4000));
});

test("SQL: значение параметра затёрто следующим", () => {
    const lost = (...lines) => places(macro(...lines), "overwritten-value");

    assert.deepStrictEqual(lost(
        "  var p = TArray();",
        '  p[0] = SqlParam("a", id);',
        '  p[0] = SqlParam("b", x);',
        '  ExecSql("update t set a = :a, b = :b where c = 1", p);'
    ), ["overwritten-value:4"]);
    /* Значение по умолчанию заменяют в условии. */
    assert.deepStrictEqual(lost(
        "  var p = TArray();",
        '  p[0] = SqlParam("a", id);',
        '  if (x) p[0] = SqlParam("b", x); end;',
        '  ExecSql("update t set a = :a where c = 1", p);'
    ), []);
});

test("ExecMacroFile: процедуры в файле нет", () => {
    const files = {
        "main.mac": [
            "Macro T(x)",
            '  ExecMacroFile("target", "Own");',
            '  ExecMacroFile("target.mac", "Hidden");',
            '  ExecMacroFile("target.mac", "Deep");',
            '  ExecMacroFile("target.mac", "Lost");',
            '  ExecMacroFile("absent.mac", "Lost");',
            '  ExecMacroFile("target.mac", "Calc_" + x);',
            '  ExecMacroFile("target.mac", "Own(x)");',
            '  ExecMacroFile("blind.mac", "Lost");',
            /* Переменная и метод класса — не процедуры файла. */
            '  ExecMacroFile("target.mac", "total");',
            '  ExecMacroFile("target.mac", "Method");',
            '  ExecMacroFile("target.mac", "after");',
            /* Это метод объекта, а не запуск файла. */
            '  x.ExecMacroFile("target.mac", "Lost");',
            "End;",
            "T(1);"
        ],
        "target.mac": [
            "import middle, BankInter;", "Macro Own()", "End;",
            "Private Macro Hidden()", "End;",
            "Var total = 1;",
            "Class Box()", "  Macro Method()", "  End;", "End;",
            "If (total) after = 1; End;"
        ],
        "middle.mac": ["Macro Deep()", "End;"],
        /* Чего нет в проекте, то могло и объявить процедуру. */
        "blind.mac": ["import unknown_module;", "Macro Other()", "End;"]
    };

    assert.deepStrictEqual(places(files, "missing-macro"), [
        "missing-macro:5", "missing-macro:10", "missing-macro:11",
        "missing-macro:12"
    ]);
    /* Своя процедура с тем же именем делает со строками что угодно. */
    assert.deepStrictEqual(places({
        ...files,
        "main.mac": ["import own_run;", ...files["main.mac"]],
        "own_run.mac": ["Macro ExecMacroFile(a, b)", "End;"]
    }, "missing-macro"), []);
    assert.match(check(files, ["missing-macro"])[0].message,
        /В файле target\.mac нет процедуры Lost/u);
});

test("стык слов найден в каждом из текстов, а не только в последнем", () => {
    const glued = (first, second, run) => places(macro(
        '  var sql = "select t_id" + "from ";',
        "  if (x)", `    sql = sql + "${first}";`,
        "  else", `    sql = sql + "${second}";`, "  end;", `  ${run}(sql);`
    ), "sql-glued-words");

    /* Без имени таблицы, как с dual, текст на запрос может быть не похож. */
    for (const [first, second] of [["t_dbt", "dual"], ["dual", "t_dbt"]]) {
        for (const run of ["MyQuery", "ExecSqlSelect"]) {
            assert.deepStrictEqual(
                glued(first, second, run), ["sql-glued-words:2"], first + run
            );
        }
    }

    /* Одно начало у двух запросов подряд. */
    assert.deepStrictEqual(places(macro(
        '  var head = "select t_id" + "from ";',
        '  var sql = head + "t_dbt";', "  MyQuery(sql);",
        '  sql = head + "dual";', "  MyQuery(sql);"
    ), "sql-glued-words"), ["sql-glued-words:2"]);
});

test("доказанная ошибка показана ошибкой, сомнительная — предупреждением", () => {
    const files = {
        "main.mac": [
            "import target, base;", "Class TOwn()", "  Var size;", "End;",
            "Macro T(id)", "  Var own = TOwn();", '  Var rs = TBFile("q");',
            "  Var far = TFar();", "  own.sise = 1;", "  rs.MpveNext();",
            "  far.Lost();", '  ExecMacroFile("target.mac", "Lost");',
            '  ExecSql("select a, from t_dbt");',
            '  ExecSql("select a" + "from t_dbt");', "End;", "T(1);"
        ],
        "target.mac": ["Macro Own()", "End;"]
    };
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-release-lib-"));

    fs.writeFileSync(path.join(library, "base.mac"),
        "Class TFar()\r\n  Macro Known()\r\n  End;\r\nEnd;\r\n");

    const found = check({
        ...files,
        "rsl-plus.json": JSON.stringify({
            diagnostics: { unknownVariables: "strict" },
            imports: { libraryPaths: [library] }
        })
    }, ["unknown-member", "missing-macro", "sql-syntax", "sql-glued-words"]);

    assert.deepStrictEqual(
        found.map(({ place, severity }) => place + " " + severity), [
            "unknown-member:9 error", "unknown-member:10 error",
            /* Наследники класса из поставки могут лежать там же. */
            "unknown-member:11 warning", "missing-macro:12 error",
            "sql-syntax:13 error", "sql-glued-words:14 error"
        ]
    );
});

test("склейка имени — не ошибка, а похожая на неё — предупреждение", () => {
    const glued = (...lines) => check(macro(...lines), ["sql-glued-words"])
        .map(({ place, severity }) => place + " " + severity);

    /* Обе половины дают законное имя: t_order, total_values, value_left. */
    assert.deepStrictEqual(glued(
        '  ExecSql("select 1 as t_" + "order from dual");',
        '  ExecSql("select 1 as total_" + "values from dual");',
        '  ExecSql("select 1 as value_" + "left from dual");',
        '  MsgBox("select 1 as t_" + "order from test_dbt");'
    ), []);
    assert.deepStrictEqual(glued(
        '  ExecSql("select 1 as gr" + "and from dual");',
        /* FROM потерян, что бы ни вклеили и кто бы ни запускал запрос. */
        '  MyQuery("select t_id" + "from party_dbt where t_a = " + x);',
        '  ExecSql("select t_id" + "from party_dbt");',
        /* А показанный текст никто не выполнит. */
        '  MsgBox("select t_id" + "from party_dbt");'
    ), [
        "sql-glued-words:2 warning", "sql-glued-words:3 error",
        "sql-glued-words:4 error"
    ]);
    /* Текст показали, а потом выполнили: теперь это точно ошибка. */
    assert.deepStrictEqual(glued(
        '  var sql = "select t_id" + "from party_dbt";',
        "  MsgBox(sql);", "  ExecSql(sql);"
    ), ["sql-glued-words:2 error"]);
});

test("запрос в переменной, который только показывают, — не ошибка", () => {
    const glued = (...lines) =>
        places({ "main.mac": lines }, "sql-glued-words");
    const text = '  Var sql = "select t_id" + "from party_dbt";';
    const inside = (...lines) => glued(...macro(text, ...lines)["main.mac"]);

    assert.deepStrictEqual(inside("  MsgBox(sql);"), []);
    assert.deepStrictEqual(inside('  Print(sql, "\\n");'), []);
    assert.deepStrictEqual(inside(), []);
    assert.deepStrictEqual(inside(
        '  sql = sql + " where t_id = 1";', "  MsgBox(sql);"
    ), []);
    assert.deepStrictEqual(glued(text, "MsgBox(sql);"), []);
    /* Строковая функция внутри показа ничего не выполняет. */
    assert.deepStrictEqual(
        inside("  MsgBox(String(sql));", "  Print(Trim(sql));"), []
    );
    assert.deepStrictEqual(
        inside("  MsgBox(ExecSql(sql));"), ["sql-glued-words:2"]
    );
    /* `Var x, sql;` объявляет обе, `Var y = sql;` вторую читает. */
    for (const names of ["x, sql", "x = 1, sql:String"]) {
        assert.deepStrictEqual(glued(...macro(
            text.replace("Var sql", "Var " + names), "  MsgBox(sql);"
        )["main.mac"]), [], names);
    }

    /* Переписали в другую переменную — важно, куда уйдёт она. */
    const copy = "  Var x = 1, y = sql;";

    assert.deepStrictEqual(inside(copy), []);
    assert.deepStrictEqual(inside(copy, "  MsgBox(y);"), []);
    assert.deepStrictEqual(
        inside(copy, "  MyQuery(y);"), ["sql-glued-words:2"]
    );
    /* Кроме показа, текст ушёл ещё куда-то. */
    for (const use of [
        "MyQuery(sql);", "return sql;", "x = sql;", "obj.text = sql;",
        "rs = LnGetRecordSet(sql);", 'x = Trim(sql + " ");'
    ]) {
        assert.deepStrictEqual(inside("  MsgBox(sql);", "  " + use),
            ["sql-glued-words:2"], use);
    }

    /* Переменную файла и поле класса прочтут и снаружи. */
    assert.deepStrictEqual(glued(text), ["sql-glued-words:1"]);
    assert.deepStrictEqual(glued(
        "Class TQuery()", text, "End;"
    ), ["sql-glued-words:2"]);
});

test("переменная — это объявление, а не имя", () => {
    const glued = (...lines) =>
        places({ "main.mac": lines }, "sql-glued-words");
    const text = 'Var sql = "select t_id" + "from party_dbt";';
    const procedure = use => ["Macro PrintText()", text, use, "End;"];

    for (const before of [[], ["Var n = 0;"]]) {
        const at = before.length;

        /* Показали в процедуре, выполнили на уровне файла — и наоборот. */
        assert.deepStrictEqual(glued(
            ...before, ...procedure("MsgBox(sql);"), text, "MyQuery(sql);"
        ), ["sql-glued-words:" + (at + 5)]);
        assert.deepStrictEqual(glued(
            ...before, ...procedure("MyQuery(sql);"), text, "MsgBox(sql);"
        ), ["sql-glued-words:" + (at + 2)]);
    }

    /* Своей переменной нет — процедура читает переменную файла. */
    assert.deepStrictEqual(glued(
        text, "MsgBox(sql);", "Macro Run()", "  MyQuery(sql);", "End;"
    ), ["sql-glued-words:1"]);
    assert.deepStrictEqual(glued(
        "Macro Outer()", text, "MsgBox(sql);", "Macro Inner()",
        "  MyQuery(sql);", "End;", "Inner();", "End;"
    ), ["sql-glued-words:2"]);
});

test("собранное в параметре достаётся вызвавшему", () => {
    const glued = (parameter, ...use) => places({ "main.mac": [
        `Macro Build(${parameter})`,
        '  sql = "select t_id" + "from party_dbt";', ...use, "End;"
    ] }, "sql-glued-words");

    assert.deepStrictEqual(glued("sql"), ["sql-glued-words:2"]);
    assert.deepStrictEqual(glued("sql", "  MsgBox(sql);"), []);
    assert.deepStrictEqual(
        glued("sql:@String", "  MsgBox(sql);"), ["sql-glued-words:2"]
    );
});

test("длинная цепочка копий не роняет проверку", () => {
    const size = 5000;
    const chain = last => ({ "main.mac": [
        "Macro Run()", '  Var a0 = "select t_id" + "from party_dbt";',
        ...Array.from({ length: size }, (_, at) =>
            `  Var a${at + 1} = a${at};`),
        /* И по кругу: `a0 = a5000`. */
        `  a0 = a${size};`, `  ${last}(a${size});`, "End;"
    ] });

    assert.deepStrictEqual(places(chain("MsgBox"), "sql-glued-words"), []);
    assert.deepStrictEqual(
        places(chain("MyQuery"), "sql-glued-words"), ["sql-glued-words:2"]
    );
});

test("что процедура делает с текстом, решает тело, а не имя", () => {
    const text = [
        "Macro Demo(name:String)",
        '  Var sql = "select t_id" + "from party_dbt";'
    ];
    const run = ["  Var cmd = RsdCommand(q);", "  cmd.Execute();"];
    const show = ["  MsgBox(q);", "  file.WriteLn(q);"];
    /* Протокол пишут и в таблицу: сам текст при этом не выполняется. */
    const save = [
        "  ExecSql(\"insert into log values ('\" + q + \"')\");",
        '  ExecSql("insert into log values (?)", MakeArray(SqlParam("", q)));'
    ];

    for (const [name, body, isFound] of [
        ["FetchRows", run, true], ["FetchLogRows", run, true],
        ["ReadMsgQueue", run, true], ["RunLogSql", ["  ExecSql(q);"], true],
        ["ReadLog", ["  Return Fetch(q);"], true],
        ["WriteLog", show, false], ["SaveMsg", save, false]
    ]) {
        const macro = [`Macro ${name}(q)`, ...body, "End;"];
        const use = [...text, `  ${name}(sql);`, "End;"];

        for (const [files, line] of [
            [{ "main.mac": [...use, ...macro] }, 2],
            [{ "main.mac": ["Import lib;", ...use], "lib.mac": macro }, 3]
        ]) {
            assert.deepStrictEqual(
                places(files, "sql-glued-words"),
                isFound ? ["sql-glued-words:" + line] : [], name
            );
        }
    }

    /* Объявления не видно — верим имени. */
    assert.deepStrictEqual(places({ "main.mac": [
        ...text, "  SaveToLog(sql);", "End;"
    ] }, "sql-glued-words"), []);
});

test("ошибки запроса видны при любом запуске", () => {
    const runs = sql => [
        [`  ExecSql(${sql});`],
        [`  CRsdCommand(${sql}, V_INTEGER);`],
        [`  Var cmd = RsdCommand(${sql});`, "  cmd.Execute();"],
        [`  Var cmd = RsdCommand(${sql});`, "  cmd.Execute;"],
        [`  RsdCommand(${sql}).Execute();`],
        [`  RsdCommand(con, ${sql}).Execute;`],
        /* Набор выполняет запрос, когда его читают. */
        [`  Var rs = RsdRecordset(${sql});`, "  rs.MoveNext;"],
        [`  Var rs = TRsbDataSet(${sql});`, "  rs.Next;"],
        [`  Var rs = RsdRecordset(RsdCommand(${sql}));`, "  rs.Open();"],
        [`  Var cmd = RsdCommand(${sql});`, "  Var rs = RsdRecordset(cmd);",
            "  rs.MoveNext;"]
    ];

    for (const [sql, code] of [
        ['"select 1, from dual"', "sql-syntax"],
        ['"delete from party_dbt"', "sql-without-where"]
    ]) {
        for (const lines of runs(sql)) {
            assert.strictEqual(
                places(macro(...lines), code).length, 1, lines.join("\n")
            );
        }
    }

    /* Своя процедура с тем же именем только показывает. */
    assert.deepStrictEqual(places({ "main.mac": [
        "Macro CRsdCommand(text, kind)", "  MsgBox(text);", "End;",
        'CRsdCommand("select 1, from dual", 1);'
    ] }, "sql-syntax"), []);
});

test("набор по команде: параметры добавляют и после него", () => {
    const missing = (...lines) =>
        places(macro(...lines), "sql-parameter-missing").length;
    const cmd = '  Var cmd = RsdCommand("select 1 from t where a = :a");';
    const open = "  Var rs = RsdRecordset(cmd);";
    const add = '  cmd.AddParam("a", RSDBP_IN, 1);';

    /* Набор не прочли — запрос не ушёл, а прочли — параметра нет. */
    assert.strictEqual(missing(cmd, open), 0);
    assert.strictEqual(missing(cmd, open, "  rs.MoveNext;"), 1);
    assert.strictEqual(missing(cmd, open, "  cmd.Execute;"), 1);
    /* Добавили до набора, после него и через сам набор. */
    assert.strictEqual(missing(cmd, add, open), 0);
    assert.strictEqual(missing(cmd, open, add, "  cmd.Execute;"), 0);
    assert.strictEqual(missing(cmd, open, add, "  rs.MoveNext;"), 0);
    assert.strictEqual(missing(
        '  Var rs = RsdRecordset(RsdCommand("select 1 from t where a = :a"));',
        '  rs.Command.AddParam("a", RSDBP_IN, 1);'
    ), 0);
    /* Откуда взялся такой параметр, не видно. */
    assert.strictEqual(
        missing(cmd, '  cmd.Value("a") = 1;', "  cmd.Execute;"), 0
    );
});

test("текст проверен, как бы его ни запускали", () => {
    const text = '"select t_id" + "from party_dbt"';

    for (const run of [
        `CRsdCommand(${text}, "id", id, V_INTEGER)`,
        `RsdRecordset(${text}, RSDVAL_CLIENT)`, `RsdCommand(id, ${text})`
    ]) {
        assert.deepStrictEqual(places(
            macro("  x = " + run + ";"), "sql-glued-words"
        ), ["sql-glued-words:2"], run);
    }

    /* Условие текст только проверяет, а чистая функция возвращает. */
    assert.deepStrictEqual(places(macro(
        "  var sql = " + text + ";", "  if (StrLen(sql) > 0)",
        "    MsgBox(Trim(sql));", "  end;", "  MsgBox(Trim(" + text + "));"
    ), "sql-glued-words"), []);
});

test("FROM могла принести неизвестная часть запроса", () => {
    const glued = text => check(macro(
        "  ExecSqlSelect(" + text + ");"
    ), ["sql-glued-words"]).map(({ severity }) => severity);

    assert.deepStrictEqual(
        glued('"select 1 as valid" + "from " + x'), ["warning"]
    );
    assert.deepStrictEqual(
        glued('"select 1 as valid" + "from dual " + x'), ["warning"]
    );
    assert.deepStrictEqual(
        glued('"select t_id" + "from party_dbt " + x'), ["error"]
    );
    assert.deepStrictEqual(
        glued('"select t_id" + "from users u " + x'), ["error"]
    );
});

test("запрос отдали и дописали: первый вариант тоже проверен", () => {
    assert.deepStrictEqual(places(macro(
        '  var sql = "select t_id" + "from party_dbt";',
        "  if (x)", "    MyQuery(sql);", "  else",
        '    sql = sql + " from dual";', "    MyQuery(sql);", "  end;"
    ), "sql-glued-words"), ["sql-glued-words:2"]);
    assert.deepStrictEqual(places(macro(
        '  var sql = "select t_id" + "from party_dbt";',
        "  MyQuery(sql);", '  sql = sql + " from dual";', "  MyQuery(sql);"
    ), "sql-glued-words"), ["sql-glued-words:2"]);
});

test("своя процедура ExecSql запрос не выполняет", () => {
    const bad = 'ExecSql("select 1, from dual", p);';
    const codes = files => check(files, ["sql-syntax"]).length;

    assert.strictEqual(codes({ "main.mac": [
        "Macro ExecSql(text)", "  MsgBox(text);", "End;",
        'ExecSql("select 1, from dual");'
    ] }), 0);
    assert.strictEqual(codes({ "main.mac": [
        "Macro ExecSql(text, title)", "  MsgBox(text, title);", "End;", bad
    ] }), 0);
    assert.strictEqual(codes({
        "main.mac": ["import show;", 'ExecSql("select 1, from dual");'],
        "show.mac": ["Macro ExecSql(text)", "  MsgBox(text);", "End;"]
    }), 0);
    /* Копия oralib — в своём файле и в подключённом. */
    const copy = [
        "Macro ExecSql( text:string, /* SqlParam */ params, throw )",
        "  var cmd = RsdCommand(text);", "  cmd.Execute();", "End;"
    ];

    assert.strictEqual(codes({ "main.mac": [...copy, bad] }), 1);
    assert.strictEqual(codes({
        "main.mac": ["import oralib;", bad], "oralib.mac": copy
    }), 1);
    /* Переменная Execute запроса не выполняет, а cmd.Execute() — да. */
    const show = [
        "Macro ExecSql(text, title)", "  Var Execute = 1;",
        "  MsgBox(text, title);", "End;"
    ];
    const single = [
        "Macro ExecSql(text)", "  var cmd = RsdCommand(text);",
        "  cmd.Execute();", "End;"
    ];

    for (const [body, count] of [[show, 0], [single, 1]]) {
        assert.strictEqual(codes({ "main.mac": [...body, bad] }), count);
        assert.strictEqual(codes({
            "main.mac": ["import lib;", bad], "lib.mac": body
        }), count);
    }

    /* Откуда берёт параметры процедура без списка, неизвестно. */
    assert.deepStrictEqual(check({ "main.mac": [
        ...single, 'ExecSql("select 1 from dual where dummy = :a");'
    ] }, ["sql-parameter-missing"]), []);
});

test("встроенной функции не хватает аргумента", () => {
    const found = (...lines) => places(macro(...lines), "argument-count");

    assert.deepStrictEqual(found(
        '  x = SubStr(id, Index("{VO") + 4);',
        "  x = StrSubst(id, \" \");",
        "  x = Date();",
        "  x = SubStr(id, 2);",
        "  x = Index(id, \"a\");"
    ), ["argument-count:2", "argument-count:3"]);
    /* Index без второго аргумента всегда даёт 0, остальные не проверены. */
    assert.deepStrictEqual(check(macro(
        '  x = Index("{VO");', '  x = StrSubst(id, " ");'
    ), ["argument-count"]).map(({ severity }) => severity), ["error", "warning"]);
    /* Своя Index — другая функция. */
    assert.deepStrictEqual(places({
        "main.mac": ["Macro Index(a)", "End;", "Index(1);"]
    }, "argument-count"), []);
});

test("имя, которое дают все подключившие файл", () => {
    const files = {
        "part.mac": ["Macro Part()", "  Shared(1);", "End;"],
        "one.mac": ["import common, part;", "Part();"],
        "two.mac": ["import common, part;", "Part();"],
        "common.mac": ["Macro Shared(a)", "End;"]
    };

    assert.deepStrictEqual(places(files, "unknown-variable"), []);
    /* Через этот файл макрос не заработает. */
    assert.deepStrictEqual(places({
        ...files, "three.mac": ["import part;", "Part();"]
    }, "unknown-variable"), ["unknown-variable:2"]);
    /* Никто не подключает — брать имя неоткуда. */
    assert.deepStrictEqual(places({
        "part.mac": files["part.mac"], "common.mac": files["common.mac"]
    }, "unknown-variable"), ["unknown-variable:2"]);
});

test("неоднозначная ссылка — тот же ответ, что у conflicting-import", () => {
    const [found] = check({
        "main.mac": ["import first, second;", "Who();"],
        "first.mac": ["Macro Who()", "End;"],
        "second.mac": ["Macro Who()", "End;"]
    }, ["ambiguous-reference"]);

    assert.strictEqual(found.severity, "warning");
    assert.match(found.message, /после трансляции сработает из first\.mac/u);
});

test("транзакцию закрывает другой метод того же класса", () => {
    const lock = failure => ({
        "main.mac": [
            "Class Box",
            "  Macro Lock()",
            "    BeginTrans();",
            ...failure,
            "    return true;",
            "  OnError",
            "    RollbackTrans();",
            "    return false;",
            "  End;",
            "  Macro UnLock()",
            "    CommitTrans();",
            "  End;",
            "End;",
            "Box();"
        ]
    });

    assert.deepStrictEqual(places(lock([]), "transaction-not-closed"), []);
    /* Сам закрывает на одном пути — забыл на другом. */
    assert.deepStrictEqual(places(lock([
        "    if (x) RollbackTrans(); return false; end;"
    ]), "transaction-not-closed"), ["transaction-not-closed:5"]);
});

test("намеренное присваивание в условии", () => {
    assert.deepStrictEqual(places(macro(
        "  if (x = (id == 1)) end;",
        "  if (x = (not id)) end;",
        '  if (id.(x = "sum") + 1 != 2) end;',
        "  if (x = (id + 1)) end;",
        "  if (x = id) end;"
    ), "condition-assignment"), ["condition-assignment:5", "condition-assignment:6"]);
});
