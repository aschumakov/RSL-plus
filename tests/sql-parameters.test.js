"use strict";

/**
 * Параметры SQL против мест в его тексте.
 *
 * Правила связывания проверены запуском в RS-Bank: по порядку, а не по имени.
 * Главное требование к проверке — молчать, когда текст или параметры не
 * известны наверняка.
 */

const assert = require("assert");

const { buildRslDiagnostics } = require("../server/out/diagnostics");
const {
    compareSqlBinding,
    findSqlPlaces
} = require("../server/out/analysis/sql/sqlBinding");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    QUOTED_SQL_NAME, rslSqlCode
} = require("../server/out/analysis/sql/sqlLexer");
const { randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");

const URI = "file:///d:/sql/main.mac";

/** Коды проверки параметров для тела процедуры. */
function codes(...lines) {
    const index = new WorkspaceIndex();
    const source = ["Macro T(id, x)", ...lines, "End;", ""].join("\n");

    index.updateOpenModule(URI, source, 1);

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(item => String(item.code).startsWith("sql-parameter-"))
        .map(item => item.code.slice("sql-parameter-".length));
}

/** Коды остальных проверок запроса. */
function risks(...lines) {
    const index = new WorkspaceIndex();

    index.updateOpenModule(
        URI, ["Macro T(id, x)", ...lines, "End;", ""].join("\n"), 1
    );

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(item => ["sql-without-where", "sql-error-ignored"]
            .includes(item.code))
        .map(item => [item.code, item.severity, item.range.start.line]);
}

test("имя таблицы без WHERE — и в кавычках, и со схемой", () => {
    const index = new WorkspaceIndex();
    const tables = lines => {
        index.updateOpenModule(URI, ["Macro T(id, x)", ...lines, "End;", ""]
            .join("\n"), 1);

        return buildRslDiagnostics(index.getModule(URI), index)
            .filter(item => item.code === "sql-without-where")
            .map(item => /таблицу (.+)$/u.exec(item.message)?.[1]);
    };

    assert.deepStrictEqual(tables([
        "  ExecSql(\"update dparty_dbt set a = 1\");",
        "  ExecSql(\"update \\\"DPARTY_DBT\\\" set a = 1\");",
        "  ExecSql(\"delete from \\\"DPARTY_DBT\\\"\");",
        "  ExecSql(\"update \\\"BANK\\\".\\\"DPARTY_DBT\\\" set a = 1\");",
        "  ExecSql(\"update \\\"BANK\\\".\\\"D-PARTY\\\" set a = 1\");",
        "  ExecSql(\"delete from \\\"D PARTY\\\"\");",
        /* Перед кавычкой пробел не обязателен. */
        "  ExecSql(\"UPDATE\\\"DPARTY_DBT\\\" SET id=1\");",
        "  ExecSql(\"DELETE FROM\\\"DPARTY_DBT\\\"\");",
        "  ExecSql([DELETE\"DPARTY_DBT\"]);",
        "  ExecSql(\"delete fromage\");",
        "  ExecSql(\"update t set a = 1, nowhere = 2\");"
    ]), [
        "dparty_dbt", "DPARTY_DBT", "DPARTY_DBT", "BANK.DPARTY_DBT",
        "BANK.D-PARTY", "D PARTY", "DPARTY_DBT", "DPARTY_DBT", "DPARTY_DBT",
        "fromage", "t"
    ]);
    assert.deepStrictEqual(tables([
        "  ExecSql(\"delete from\\\"T\\\"where a = 1\");",
        "  ExecSql(\"delete from (select a from t)\");",
        "  ExecSql(\"update_log x\");"
    ]), []);
});

test("UPDATE и DELETE без WHERE", () => {
    assert.deepStrictEqual(risks(
        "  var sql = \"update dpay_dbt set a = 1\", from;",
        "  ExecSql(sql);",
        "  ExecSql(\"delete dpay_dbt\");",
        "  if (id) sql = \"delete from dpay_dbt\"; end;",
        "  ExecSql(sql);",
        /* WHERE вложенного запроса строк UPDATE не отбирает. */
        "  ExecSql(\"update t set a = (select max(b) from r where c = 1)\");",
        "  ExecSql(\"delete from payment_templates\");",
        "  ExecSql(\"delete from login_attempts\");"
    ), [
        ["sql-without-where", 2, 2],
        ["sql-without-where", 2, 3],
        ["sql-without-where", 2, 5],
        ["sql-without-where", 2, 6],
        ["sql-without-where", 2, 7],
        ["sql-without-where", 2, 8]
    ]);
    assert.deepStrictEqual(risks(
        "  var sql = \"delete from dpay_dbt\";",
        "  if (id) sql = sql + \" where a = 1\"; end;",
        "  ExecSql(sql);",
        "  ExecSql(\"delete from dpay_dbt \" + x);",
        "  ExecSql(\"delete from dpay_tmp\");",
        "  ExecSql(\"delete from DTMP2SB_DBT\");",
        "  ExecSql(\"delete from temporary_docs\");",
        "  ExecSql(\"update t set a = (select max(b) from r where c = 1) where d = 2\");",
        "  ExecSql(\"update dpay_dbt set a = 1 WHERE b = 2\");",
        "  ExecSql(\"insert into dpay_dbt values (1)\");",
        "  ExecSql(\"begin delete from dpay_dbt; end;\");"
    ), []);
});

test("ошибка запроса пропадает: throw = false без проверки", () => {
    assert.deepStrictEqual(risks(
        "  ExecSql(\"insert into t values (1)\", null, false);",
        "  ExecSql(x, MakeArray(SqlParam(\"a\", id)), FALSE);"
    ), [["sql-error-ignored", 3, 1], ["sql-error-ignored", 3, 2]]);
    assert.deepStrictEqual(risks(
        "  var rs = ExecSql(\"insert into t values (1)\", null, false);",
        "  if (ExecSql(\"insert into t values (1)\", null, false) == null)",
        "    return ExecSql(\"insert into t values (2)\", null, false);",
        "  end;",
        "  ExecSql(\"insert into t values (1)\", null, true);",
        "  ExecSql(\"insert into t values (1)\", null, x);",
        "  ExecSql(\"insert into t values (1)\");"
    ), []);
});

test("уровни: запрос упадёт — ошибка, сдвиг — предупреждение", () => {
    const index = new WorkspaceIndex();

    index.updateOpenModule(URI, [
        "Macro T(id, x)",
        "  ExecSql(\"select :a from t\");",
        "  ExecSql(\"select :a, :b from t\",",
        "    MakeArray(SqlParam(\"a\", id), SqlParam(\"a\", x)));",
        "  ExecSql(\"select :a, :b from t\",",
        "    MakeArray(SqlParam(\"b\", id), SqlParam(\"a\", x)));",
        "  ExecSql(\"delete from t where a = '\" + id + \"'\");",
        "  ExecSql(\"delete from t where b = '\" + x + \"'\");",
        "  ExecSql(\"delete from t where c = \" + x);",
        "End;",
        ""
    ].join("\n"), 1);

    assert.deepStrictEqual(
        buildRslDiagnostics(index.getModule(URI), index)
            .filter(item => String(item.code).startsWith("sql-"))
            .map(item => [item.code, item.severity])
            .sort(),
        [
            ["sql-parameter-duplicate", 1],
            ["sql-parameter-missing", 1],
            ["sql-parameter-order", 2],
            /* Одно на макрос и только о значениях в кавычках. */
            ["sql-value", 3]
        ]
    );
});

const places = sql => findSqlPlaces(sql).names.join();
const binding = (sql, ...names) => compareSqlBinding(
    findSqlPlaces(sql),
    names.map(name => ({ name, value: name }))
)?.kind;

test("места: строки, комментарии и имена в кавычках не считаются", () => {
    assert.strictEqual(places("select ':a' || :b, \"x:c\" from t"), "b");
    assert.strictEqual(places("select 1 /* :a */ from t -- :b\nwhere x = :c"), "c");
    assert.strictEqual(places("select q'[it's :a]', :b from dual"), "b");
    assert.strictEqual(places("begin ? := f(?); x := 1; end;"), "?,?");
    assert.strictEqual(places("select to_char(d, 'HH24:MI'), a::text"), "");
    assert.strictEqual(places("begin :new.id := :v; end;"), "v");
});

test("связывание совпадает с проверенным в RS-Bank", () => {
    assert.strictEqual(binding("select :a", "a", "b"), "extra");
    assert.strictEqual(binding("select :a || :b", "b", "a"), "shifted");
    assert.strictEqual(binding("select :a || :a", "a"), undefined);
    assert.strictEqual(binding("select :a || :a", "a", "b"), undefined);
    assert.strictEqual(binding("select :a || :b", "a"), "missing");
});

test("повторное имя занимает своё место", () => {
    /* Второй параметр уходит во второе :1, и :2 остаётся без значения. */
    assert.strictEqual(binding("select :1, :1, :2", "1", "2"), "missing");
    assert.strictEqual(binding("select :1, :2, :1", "1", "2"), undefined);
    assert.strictEqual(binding("select :1, :1, :2", "1", "2", "3"), undefined);
});

test("одно имя у двух параметров роняет запрос", () => {
    assert.strictEqual(binding("select :a || :b", "a", "a"), "duplicate");
    assert.strictEqual(binding("select :a, :a, :b", "a", "a", "b"), "duplicate");
    /* Имя, записанное не строкой, повтором не считается. */
    assert.strictEqual(binding("select :a, :b", undefined, undefined), undefined);

    /* Текст запроса для этого знать не нужно. */
    assert.deepStrictEqual(codes(
        "  ExecSql(x, MakeArray(SqlParam(\"a\", 1), SqlParam(\":a\", 2)));"
    ), ["duplicate"]);
    /* Ветки исключают друг друга: повтора на деле нет. */
    assert.deepStrictEqual(codes(
        "  Var sql = \"select 1 from t where 1 = 1\", p = TArray;",
        "  if (x == 1)",
        "    sql = sql + \" and a = :c\";",
        "    p[p.size] = SqlParam(\"c\", id);",
        "  end;",
        "  if (x == 2)",
        "    sql = sql + \" and b = :c\";",
        "    p[p.size] = SqlParam(\"c\", id);",
        "  end;",
        "  ExecSqlSelect(sql, p);"
    ), []);
});

test("имя параметра вычисляется целиком", () => {
    const run = (first, second) => codes(
        "  Var i = 1;",
        "  ExecSql(\"select :p1, :p2 from dual\", MakeArray(" +
            `SqlParam(${first}, 1), SqlParam(${second}, 2)));`
    );

    assert.deepStrictEqual(run("\"p\" + \"1\"", "\"p\" + \"2\""), []);
    assert.deepStrictEqual(run("\"p\" + String(x)", "\"p\" + String(id)"), []);
    assert.deepStrictEqual(run("\"p\" + \"2\"", "\"p1\""), ["order"]);
    assert.deepStrictEqual(run("\"p\" + \"1\"", "\"p1\""), ["duplicate"]);
});

test("строковые значения различаются регистром, имена — нет", () => {
    const run = (first, second) => codes(
        "  ExecSql(\"select :a, :b from dual\", MakeArray(" +
            `SqlParam("b", ${first}), SqlParam("a", ${second})));`
    );

    assert.deepStrictEqual(run("\"a\"", "\"A\""), ["order"]);
    assert.deepStrictEqual(run("X", "x"), []);
});

test("текст и массив берутся из одной ветки", () => {
    const body = (first, second, run = "") => [
        "  Var sql, p;",
        "  if (x)",
        "    sql = \"select :a, :b from dual\";",
        `    p = MakeArray(${first});`,
        "  else",
        "    sql = \"select :b, :a from dual\";",
        `    p = MakeArray(${second});`,
        "  end;",
        run,
        "  ExecSql(sql, p);"
    ];
    const ab = "SqlParam(\"a\", 1), SqlParam(\"b\", 2)";
    const ba = "SqlParam(\"b\", 2), SqlParam(\"a\", 1)";

    assert.deepStrictEqual(codes(...body(ba, ab)), ["order"]);
    assert.deepStrictEqual(codes(...body(ab, ba)), []);
    /* Что добавлено после IF, веток не путает. */
    assert.deepStrictEqual(
        codes(...body(ba, ab, "  sql = sql + \" where 1 = 1\";")),
        ["order"]
    );
    /* Хватает одной верной ветки: условие могло быть невыполнимым. */
    assert.deepStrictEqual(codes(...body(ba, ba)), []);
});

test("одинаковые значения из разных веток веток не путают", () => {
    const query = (sql, first, second) => [
        `    sql = "select ${sql} from dual";`,
        `    p = MakeArray(SqlParam("${first}", 2), SqlParam("${second}", 1));`
    ];
    const chain = last => [
        "  Var sql, p;",
        "  if (x == 1)",
        ...query(":a, :b", "b", "a"),
        "  elif (x == 2)",
        ...query(":a, :b", "b", "a"),
        "  else",
        ...last,
        "  end;",
        "  ExecSql(sql, p);"
    ];

    assert.deepStrictEqual(codes(...chain(query(":b, :a", "a", "b"))), ["order"]);
    /* Верна одна ветка из трёх. */
    assert.deepStrictEqual(codes(...chain(query(":b, :a", "b", "a"))), []);

    /* То же через вложенный IF. */
    const nested = last => [
        "  Var sql, p;",
        "  if (x == 1)",
        "    if (id)",
        ...query(":a, :b", "b", "a"),
        "    else",
        ...query(":b, :a", "a", "b"),
        "    end;",
        "  else",
        ...last,
        "  end;",
        "  ExecSql(sql, p);"
    ];

    assert.deepStrictEqual(codes(...nested(query(":a, :b", "b", "a"))), ["order"]);
    assert.deepStrictEqual(codes(...nested(query(":a, :b", "a", "b"))), []);
});

test("имя параметра, одинаковое во всех ветках, известно", () => {
    assert.deepStrictEqual(codes(
        "  Var n;",
        "  if (x)",
        "    n = \"b\";",
        "  else",
        "    n = \"b\";",
        "  end;",
        "  ExecSql(\"select :a, :b from dual\", " +
            "MakeArray(SqlParam(n, 1), SqlParam(\"a\", 2)));"
    ), ["order"]);
});

test("на разных проходах цикла ветки разные", () => {
    assert.deepStrictEqual(codes(
        "  Var sql = \"select 1 from dual\", p = null;",
        "  while (x)",
        "    if (id)",
        "      sql = \"select :a from dual\";",
        "    else",
        "      p = MakeArray(SqlParam(\"a\", 1), SqlParam(\"b\", 1));",
        "      p = MakeArray(SqlParam(\"a\", 1));",
        "    end;",
        "  end;",
        "  ExecSqlSelect(sql, p);"
    ), []);
});

test("нехватка из-за повторного имени объясняется в сообщении", () => {
    assert.deepStrictEqual(
        compareSqlBinding(
            findSqlPlaces("select :a, :a, :b"),
            [{ name: "a", value: "1" }, { name: "b", value: "2" }]
        ),
        { kind: "missing", names: ["b"], taken: 3, given: 2 }
    );
});

test("нехватка: массив на месте, null, без массива", () => {
    assert.deepStrictEqual(codes(
        "  ExecSql(\"update t set a = :a where id = :id\",",
        "    MakeArray(SqlParam(\"a\", x)));"
    ), ["missing"]);
    assert.deepStrictEqual(
        codes("  ExecSqlSelect(\"select 1 from t where id = :id\", null);"),
        ["missing"]
    );
    assert.deepStrictEqual(
        codes("  ExecSqlSelect(\"select 1 from t where id = :id\");"),
        ["missing"]
    );
});

test("имена, которых в запросе нет, порядка не портят", () => {
    assert.deepStrictEqual(codes(
        "  ExecSql(\"update t set a = :1 where id = :2\",",
        "    MakeArray(SqlParam(\"sum\", x), SqlParam(\"id\", id)));"
    ), []);
});

test("перестановка находится, если значения разные", () => {
    const run = (first, second) => codes(
        "  ExecSql(\"update t set a = :a where id = :id\",",
        `    MakeArray(SqlParam("id", ${first}), SqlParam("a", ${second})));`
    );

    assert.deepStrictEqual(run("id", "x"), ["order"]);
    assert.deepStrictEqual(run("{curdate}", "{curdate}"), []);
});

test("лишний в середине сдвигает, лишний в конце — нет", () => {
    const sql = "  ExecSql(\"update t set a = :a where id = :id\", MakeArray(";

    assert.deepStrictEqual(codes(sql + "SqlParam(\"a\", x), " +
        "SqlParam(\"b\", 1), SqlParam(\"id\", id)));"), ["order"]);
    assert.deepStrictEqual(codes(sql + "SqlParam(\"a\", x), " +
        "SqlParam(\"id\", id), SqlParam(\"b\", 1)));"), ["extra"]);
});

test("текст и массив, собранные по частям", () => {
    const body = last => [
        "  Var sql = \"select 1 from t \", params = TArray;",
        "  sql = sql + \"where a = :1\" + \" and b = :2\";",
        "  params[0] = SqlParam(\":1\", x);",
        ...last,
        "  Var rs = ExecSqlSelect(sql, params);"
    ];

    assert.deepStrictEqual(codes(...body([])), ["missing"]);
    assert.deepStrictEqual(codes(...body([
        "  params[params.size] = SqlParam(\":2\", id);"
    ])), []);
});

test("RsdCommand: параметры добавляются по одному", () => {
    const body = last => [
        "  Var cmd = RsdCommand(\"begin ? := f(?); end;\");",
        "  cmd.addParam(\"r\", RSDBP_OUT, V_INTEGER);",
        ...last,
        "  cmd.execute();"
    ];

    assert.deepStrictEqual(codes(...body([])), ["missing"]);
    assert.deepStrictEqual(
        codes(...body(["  cmd.addParam(\"id\", RSDBP_IN, id);"])),
        []
    );
});

test("ветки: сообщает, только если не подходит ни один вариант", () => {
    const body = (...inside) => [
        "  Var sql = \"select 1 from t where a = :a\";",
        "  if (x)",
        ...inside,
        "  end;",
        "  ExecSqlSelect(sql, MakeArray(SqlParam(\"a\", x)));"
    ];

    assert.deepStrictEqual(codes(...body("    sql = sql + \" and b = :b\";")), []);
    assert.deepStrictEqual(codes(...body(
        "    ExecSqlSelect(sql + \" and b = :b\", MakeArray(SqlParam(\"a\", x)));",
        "    return 1;"
    )), ["missing"]);
});

test("параметры обеих веток сходятся со своим текстом", () => {
    assert.deepStrictEqual(codes(
        "  Var sql, params;",
        "  if (x)",
        "    sql = \"select :a from dual\";",
        "    params = MakeArray(SqlParam(\"a\", x));",
        "  else",
        "    sql = \"select 1 from dual\";",
        "    params = null;",
        "  end;",
        "  ExecSqlSelect(sql, params);"
    ), []);
});

test("неизвестное молчит", () => {
    /* Массив из параметра процедуры, из цикла и после чужой процедуры. */
    assert.deepStrictEqual(codes("  ExecSql(\"delete t where a = :a\", x);"), []);
    assert.deepStrictEqual(codes(
        "  Var p = TArray, i = 0;",
        "  while (i < x)",
        "    p[p.size] = SqlParam(\"a\", i);",
        "    i = i + 1;",
        "  end;",
        "  ExecSql(\"delete t where a = :a\", p);"
    ), []);
    assert.deepStrictEqual(codes(
        "  Var p = TArray;",
        "  Fill(p);",
        "  ExecSql(\"delete t where a = :a\", p);"
    ), []);
    assert.deepStrictEqual(codes(
        "  ExecSql(x, MakeArray(SqlParam(\"a\", 1)));"
    ), []);
});

/** Коды для файла целиком: с переменными файла и классами. */
function fileCodes(...lines) {
    const index = new WorkspaceIndex();

    index.updateOpenModule(URI, lines.concat("").join("\n"), 1);

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(item => String(item.code).startsWith("sql-parameter-"))
        .map(item => item.code.slice("sql-parameter-".length));
}

test("процедура файла может изменить общую переменную", () => {
    const file = call => fileCodes(
        "Var sql;",
        "Macro Build",
        "  sql = sql + \" and b = :b\";",
        "End;",
        "sql = \"select 1 from t where a = :a\";",
        call,
        "ExecSqlSelect(sql, MakeArray(SqlParam(\"a\", 1), SqlParam(\"b\", 2)));"
    );

    assert.deepStrictEqual(file("Build();"), []);
    assert.deepStrictEqual(file("Build;"), []);
    /* Чужая процедура до переменной файла не дотянется. */
    assert.deepStrictEqual(file("println(1);"), ["extra"]);
    /* А своя — до той, которую сама не упоминает. */
    assert.deepStrictEqual(fileCodes(
        "Macro Log(text)",
        "  println(text);",
        "End;",
        "Var sql = \"select :a from dual\";",
        "Log(1);",
        "ExecSqlSelect(sql, null);"
    ), ["missing"]);

    assert.deepStrictEqual(fileCodes(
        "Class TQuery",
        "  Var sql;",
        "  Macro Add(text)",
        "    sql = sql + text;",
        "  End;",
        "  Macro Run",
        "    sql = \"select :a from dual\";",
        "    this.Add(\" where 1 = :b\");",
        "    ExecSqlSelect(sql, MakeArray(SqlParam(\"a\", 1), SqlParam(\"b\", 2)));",
        "  End;",
        "End;"
    ), []);
});

test("своя переменная от вызовов не меняется, если её не видит вложенный", () => {
    const file = (...nested) => fileCodes(
        "Macro Log(text)",
        "  println(text);",
        "End;",
        "Macro Run(x)",
        "  Var sql = \"\";",
        ...nested,
        "  sql = \"select :a from dual\";",
        "  Log(\"where 1 = :b\");",
        "  ExecSqlSelect(sql, null);",
        "End;"
    );

    assert.deepStrictEqual(file(), ["missing"]);
    assert.deepStrictEqual(file(
        "  Macro Log(text)",
        "    sql = text;",
        "  End;"
    ), []);
});

test("второе имя массива, выход из цикла, новый текст команды", () => {
    assert.deepStrictEqual(codes(
        "  Var p = TArray, q;",
        "  q = p;",
        "  q[0] = SqlParam(\"a\", 1);",
        "  ExecSqlSelect(\"select :a from dual\", p);"
    ), []);
    assert.deepStrictEqual(codes(
        "  Var sql = \"select 1 from dual\";",
        "  while (x)",
        "    if (id)",
        "      sql = \"select :a from dual\";",
        "      break;",
        "    end;",
        "    sql = \"select 2 from dual\";",
        "  end;",
        "  ExecSqlSelect(sql, MakeArray(SqlParam(\"a\", 1)));"
    ), []);
    assert.deepStrictEqual(codes(
        "  Var cmd = RsdCommand(\"select ? from dual\");",
        "  cmd.addParam(\"a\", RSDBP_IN, 1);",
        "  cmd.execute();",
        "  cmd.CmdText = \"select 1 from dual\";",
        "  cmd.execute();"
    ), []);
});

test("обход не зависает и не падает на оборванном тексте", () => {
    const source = [
        "Class (TBase) TQuery(a)", "Macro Run(x): Integer",
        "Var sql = \"select :a\", p = MakeArray(SqlParam(\"a\", 1));",
        "while (x) if (a) sql = sql + \":b\"; elif (b) break; else return; end; end;",
        "with (x) p[p.size] = SqlParam(\"b\", 1); end;",
        "for (i, 1, 2) ExecSql(sql, p, false); end;",
        "OnError(e) ExecSql(sql); End;", "End;"
    ].join("\n");

    for (let length = 0; length <= source.length; length++) {
        fileCodes(source.slice(0, length));
        fileCodes(source.slice(length));
    }
});

test("неизвестный кусок текста: видна только нехватка", () => {
    const run = parameters => codes(
        "  ExecSqlSelect(\"select 1 from t where a = :a and b = :b\" + x,",
        `    MakeArray(${parameters}));`
    );

    assert.deepStrictEqual(run("SqlParam(\"a\", 1)"), ["missing"]);
    assert.deepStrictEqual(run(
        "SqlParam(\"a\", 1), SqlParam(\"b\", 2), SqlParam(\"c\", 3)"
    ), []);
});

test("после ONERROR значения неизвестны", () => {
    assert.deepStrictEqual(codes(
        "  Var sql = \"select :a from dual\";",
        "  Run();",
        "OnError(e)",
        "  ExecSqlSelect(sql);"
    ), []);
});

test("временная таблица — по части имени, а не по буквам внутри", () => {
    const found = name =>
        risks(`  ExecSql("delete from ${name}");`).length > 0;

    for (const name of [
        "ditemprice_dbt", "itemproperties", "systemparameters",
        "payment_templates", "login_attempts", "dtmpl_hist", "dtemplate_dbt"
    ]) {
        assert.ok(found(name), name);
    }

    for (const name of [
        "dpay_tmp", "DTMP2SB_DBT", "temporary_docs", "tmp_doc", "temp_depo",
        "doprtemp_view", "dtemporaryparty_dbt", "ec_temptable", "tempforfive"
    ]) {
        assert.ok(!found(name), name);
    }
});

test("текст запроса в квадратных скобках", () => {
    assert.deepStrictEqual(risks(
        "  ExecSql([delete from dpay_dbt]);",
        "  ExecSql([delete from dpay_dbt where a = 1]);"
    ), [["sql-without-where", 2, 1]]);
});

test("разбор SQL не меняет длину текста и не зависит от разрезов", () => {
    const parts = [
        "select ", "a ", "'", "''", "\"", "\"ORDER\"", "--", "-", "\n", "/*",
        "*/", "*", "/", "q'[", "]'", "]", "q'(", ")'", "q", "🙂", "ы", ".",
        "from dparty_dbt "
    ];
    const random = randomFrom(20261224);

    for (let round = 0; round < 20000; round++) {
        const sql = Array.from({ length: 1 + random(12) },
            () => parts[random(parts.length)]).join("");
        const whole = rslSqlCode(sql);
        const cut = random(sql.length + 1);
        const { rest } = rslSqlCode(sql.slice(0, cut));
        const next = rslSqlCode(rest + sql.slice(cut));
        const about = JSON.stringify([sql, cut]);

        assert.strictEqual(whole.code.length, sql.length, about);
        assert.strictEqual(next.open, whole.open, about);
        assert.strictEqual(
            next.code.slice(rest.length), whole.code.slice(cut), about
        );
    }

    assert.strictEqual(
        rslSqlCode("'🙂' \"A\"").code, "     " + QUOTED_SQL_NAME.repeat(3)
    );
});
