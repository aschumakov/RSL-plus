"use strict";

/**
 * Незакрытая транзакция, пароль в коде и невозможные условия.
 *
 * Общее требование: сообщать только о том, что видно наверняка.
 */

const assert = require("assert");

const { buildRslDiagnostics } = require("../server/out/diagnostics");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { test } = require("./helpers/suite");

const URI = "file:///d:/risks/main.mac";

function found(code, source) {
    const index = new WorkspaceIndex();

    index.updateOpenModule(URI, source, 1);

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(item => item.code === code);
}

const open = (...lines) => found("transaction-not-closed", [
    "Macro T(id, x)", ...lines, "End;", ""
].join("\n")).map(item => item.range.start.line);

test("транзакция: слово commit в сообщении и в имени её не закрывает", () => {
    for (const line of [
        "MsgBox(\"commit later\");", "MsgBox(\"Нет rollback, повторите\");",
        "MsgBox(\"commit\");", "println(String(\"COMMIT;\"));",
        "if (x == \"rollback\") id = 2; end;",
        "id = commitDate;"
    ]) {
        assert.strictEqual(open(
            "  BeginTrans();", `  if (id) ${line} return 1; end;`,
            "  CommitTrans();"
        ).length, 1, line);
    }
});

test("транзакция: выход до Commit и Rollback", () => {
    assert.deepStrictEqual(open(
        "  RslDefCon.BeginTrans();",
        "  if (id == 0)",
        "    return false;",
        "  end;",
        "  RslDefCon.CommitTrans();"
    ), [3]);
    /* До конца макроса дошли с открытой. */
    assert.deepStrictEqual(open(
        "  RslDefCon.BeginTrans;",
        "  if (id) RslDefCon.CommitTrans; return true; end;"
    ), [3]);
    assert.deepStrictEqual(open(
        "  while (id > 0)",
        "    BeginTrans();",
        "    if (x) return false; end;",
        "    CommitTrans();",
        "  end;"
    ), [3]);
});

test("транзакция: закрыта на каждом пути или судить нельзя", () => {
    for (const lines of [
        ["  BeginTrans();", "  if (id) CommitTrans(); else RollbackTrans(); end;",
            "  return true;"],
        /* Закрывает вызывающий. */
        ["  BeginTrans();", "  return true;"],
        /* В ветке «нет» транзакции уже нет. */
        ["  BeginTrans();", "  if (IsInTrans) RollbackTrans(); return false; end;"],
        ["  if (not IsInTrans) BeginTrans(); end;", "  if (id) return 0; end;",
            "  CommitTrans();"],
        /* Из вечного цикла выходят только здесь. */
        ["  BeginTrans();", "  while (true)",
            "    if (id) CommitTrans(); return true; end;", "  end;"],
        ["  BeginTrans();", "  if (id) RunError(\"-\"); end;", "  CommitTrans();",
            "OnError(e)", "  RollbackTrans();", "  return false;"],
        ["  BeginTrans();", "  if (id) ExecSql(\"begin commit; end;\"); return 1; end;",
            "  CommitTrans();"],
        ["  BeginTrans();", "  if (id) MyRollback(); return 1; end;", "  CommitTrans();"],
        ["  BeginTrans();", "  if (id) ExecSql(\"rollback to savepoint a\"); return 1; end;",
            "  CommitTrans();"],
        ["  BeginTrans();", "  if (id) ExecSql(\"call pkg.commit_all(1)\"); return 1; end;",
            "  CommitTrans();"],
        ["  BeginTrans();", "  if (id) ExecMacro(\"DoCommit\"); return 1; end;",
            "  CommitTrans();"]
    ]) {
        assert.deepStrictEqual(open(...lines), [], lines.join("\n"));
    }
});

test("транзакцию закрывает другой макрос файла", () => {
    assert.deepStrictEqual(found("transaction-not-closed", [
        "Macro Finish()", "  RslDefCon.RollbackTrans();", "End;",
        "Macro Leave()", "  Finish();", "End;",
        "Macro T(id)", "  BeginTrans();", "  if (id) Leave(); return 1; end;",
        "  CommitTrans();", "End;", ""
    ].join("\n")), []);
});

test("транзакция: переменная с именем закрывающего макроса — не вызов", () => {
    const lines = declaration => found("transaction-not-closed", [
        "Macro Done()", "  CommitTrans();", "End;",
        "Macro T(id)", declaration, "  BeginTrans();",
        "  if (id) done = 1; return 1; end;", "  CommitTrans();", "End;", ""
    ].join("\n")).length;

    assert.strictEqual(lines("  Var done = 0;"), 1);
    assert.strictEqual(lines(""), 1);
});

test("транзакция: переменная с именем встроенной процедуры — не вызов", () => {
    for (const lines of [
        ["  Var RsbThrow = 5;", "  x = RsbThrow;"],
        ["  Var CommitTrans;", "  x = CommitTrans;"],
        ["  CommitTrans = 1;"]
    ]) {
        assert.strictEqual(open(
            "  BeginTrans();", ...lines, "  if (id) return 1; end;",
            "  CommitTrans();"
        ).length, 1, lines.join(" "));
    }
});

test("транзакция: поле объекта с похожим именем её не закрывает", () => {
    for (const name of [
        "CommitDate", "CommitTrans", "RollbackTrans", "IsInTrans"
    ]) {
        const leaks = line => found("transaction-not-closed", [
            "Class Doc", `  Var ${name} = 0;`, "End;",
            "Macro T(id, d, other)", "  BeginTrans();", `  ${line}`,
            "  if (id) return 1; end;", "  CommitTrans();", "End;", ""
        ].join("\n")).length;

        /* Запись — всегда поле; чтение — если в файле это поле, а не метод. */
        assert.strictEqual(leaks(`d.${name} = 5;`), 1, name);
        assert.strictEqual(leaks(`other = d.${name};`), 1, name);
        assert.strictEqual(leaks(`d.${name}();`), 0, name);
    }

    /* Член неизвестного класса может быть и вызовом. */
    assert.strictEqual(open(
        "  BeginTrans();", "  id.CommitTrans;", "  if (id) return 1; end;"
    ).length, 0);
});

test("транзакция: команда базы и вызов без скобок её закрывают", () => {
    for (const line of ["ExecSql(\"commit\");", "Done;", "Done();"]) {
        assert.deepStrictEqual(found("transaction-not-closed", [
            "Macro Done()", "  CommitTrans();", "End;",
            "Macro T(id)", "  BeginTrans();",
            `  if (id) ${line} return 1; end;`, "  CommitTrans();", "End;", ""
        ].join("\n")), [], line);
    }
});

test("пароль в коде: найден, но в сообщении его нет", () => {
    const items = found("hardcoded-password", [
        "Const pwd = \"Secret123\";",
        "Macro T(id, rec)",
        "  var typedPassword: string = \"Secret123\";",
        "  id = 1; dbPwd = (\"Secret123\");",
        "  var dbPass = \"Secret123\", USER_PASSWORD = \"Secret123\";",
        "  rec.Password = \"Secret123\";",
        "  id = \"Provider=X;User Id=rs;Password=Secret123;\";",
        "End;",
        ""
    ].join("\n"));

    assert.deepStrictEqual(
        items.map(item => item.range.start.line), [0, 2, 3, 4, 4, 5, 6]
    );
    assert.ok(items.every(item => !item.message.includes("Secret")));
});

test("пароль: пустое, имена полей, подписи и сборка — не он", () => {
    assert.deepStrictEqual(found("hardcoded-password", [
        "Macro T(id)",
        "  var pwd = \"\", password = \"t_password\", bypass = \"Secret123\";",
        "  password = \"Введите пароль\";",
        "  password = \"Password\";",
        "  password = \"abcd\" + id;",
        "  id = \"select a from t where password = :p and uid = 1\";",
        "  id = \"Data Source=x;Password=\" + password;",
        "End;",
        ""
    ].join("\n")), []);
});

const conditions = (code, ...list) => found(code, [
    "Macro T(a, b)", ...list.map(item => `  if (${item}) b = 5; end;`), "End;", ""
].join("\n")).map(item => item.range.start.line);

test("условие, которое не может меняться", () => {
    assert.deepStrictEqual(conditions(
        "constant-condition",
        "(a == 1) and (a == 2)",
        "(a != 1) or (a != 2)",
        "b and ((\"x\" == a.kind) and (a.kind == \"y\"))"
    ), [1, 2, 3]);
    assert.deepStrictEqual(conditions(
        "constant-condition",
        "(a == 1) or (a == 2)",
        "(a != 1) and (a != 2)",
        "(a == 1) and (b == 2)",
        "(a == \"Y\") and (a == \"y \")",
        "(a == 1) and (a == \"2\")",
        "(a(1) == 1) and (a(1) == 2)",
        /* Приоритет без скобок не угадывается. */
        "a == 1 or b and a == 2"
    ), []);
});

test("одно и то же условие дважды", () => {
    assert.deepStrictEqual(conditions(
        "duplicate-operand",
        "(a == 1) or (b == 1) or (A == 1)",
        "(a > 1) and (a > 1)"
    ), [1, 2]);
    assert.deepStrictEqual(conditions(
        "duplicate-operand",
        "(a == 1) or (a == 3)",
        "Next(a) and Next(a)",
        "(a == 1) and b or (a == 1) and (b == 2)"
    ), []);
});
