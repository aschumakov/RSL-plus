"use strict";

/**
 * Проверки по порядку выполнения: недостижимый код и незаданные переменные.
 *
 * Обход у них и у транзакций один: analysis/flow. Общее требование прежнее —
 * сообщать только о том, что верно на любом пути.
 */

const assert = require("assert");

const { buildRslDiagnostics } = require("../server/out/diagnostics");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { test } = require("./helpers/suite");

const URI = "file:///d:/flow/main.mac";

/** Строки находок с единицы: «от-до». */
function found(code, lines) {
    const index = new WorkspaceIndex();

    index.updateOpenModule(URI, lines.join("\n") + "\n", 1);

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(item => item.code === code);
}

const inMacro = (code, lines) => found(
    code, ["Macro T(a, b)", ...lines, "End;"]
).map(({ range }) => `${range.start.line + 1}-${range.end.line + 1}`);
const dead = (...lines) => inMacro("unreachable-code", lines);
const unset = (...lines) => inMacro("unset-variable", lines);

test("недостижим код после RunError, Exit и вечного цикла", () => {
    assert.deepStrictEqual(dead("RunError(\"x\");", "a = 1;"), ["3-3"]);
    assert.deepStrictEqual(dead("Exit(1);", "a = 1;", "b = 2;"), ["3-4"]);
    assert.deepStrictEqual(dead(
        "if (a)", "  RunError(\"x\");", "else", "  return 1;", "end;", "b = 1;"
    ), ["7-7"]);
    assert.deepStrictEqual(dead(
        "while (true)", "  a = a + 1;", "  if (a > 5) return a; end;", "end;",
        "b = 1;"
    ), ["6-6"]);
});

test("достижим код, до которого есть хоть один путь", () => {
    assert.deepStrictEqual(dead(
        "while (true)", "  if (a) break; end;", "end;", "b = 1;"
    ), [], "из вечного цикла есть BREAK");
    assert.deepStrictEqual(dead(
        "while (true)", "  while (a) break; end;", "end;", "b = 1;"
    ), ["5-5"], "BREAK вложенного цикла внешний не кончает");
    assert.deepStrictEqual(dead(
        "if (a) RunError(\"x\"); end;", "b = 1;"
    ), []);
    assert.deepStrictEqual(dead(
        "RunError(\"x\");", "OnError(e)", "  a = 1;"
    ), [], "ONERROR выполняется как раз после ошибки");
    assert.deepStrictEqual(dead(
        "a.RunError(\"x\");", "b = 1;"
    ), [], "чужой метод с тем же именем");
});

test("одинокий RETURN после ошибки — привычка, а не находка", () => {
    assert.deepStrictEqual(dead("RunError(\"x\");", "return false;"), []);
    assert.deepStrictEqual(dead(
        "while (true)", "  if (a) return 1; end;", "end;", "return 0;"
    ), []);
    assert.deepStrictEqual(dead("return 1;", "return 0;"), ["3-3"]);
});

test("объявленное ниже Exit недостижимым не считается", () => {
    const lines = [
        "Later();", "Exit(1);", "Import globals;", "Var x = 1;",
        "Macro Later()", "  return 1;", "End;", "x = 2;"
    ];

    assert.deepStrictEqual(
        found("unreachable-code", lines).map(({ range }) =>
            [range.start.line + 1, range.end.line + 1]),
        [[4, 4]]
    );
});

test("переменная не задана ни на одном пути", () => {
    const [item] = found("unset-variable", [
        "Macro T(rs)", "  Var u;", "  if (rs.moveNext())", "    u = User(rs);",
        "  else", "    MsgBox(\"Нет \" + u.id);", "  end;", "End;"
    ]);

    assert.strictEqual(item.range.start.line, 5);
    assert.strictEqual(item.severity, 2);
    assert.match(item.message, /^Переменная u здесь ещё не задана/u);
    assert.deepStrictEqual(unset("Var u;", "u.id = 1;", "u.name = 2;"), ["3-3"],
        "об одной переменной — один раз");
    assert.deepStrictEqual(unset(
        "Var u: Object;", "while (a)", "  b = u.next();", "end;"
    ), ["4-4"]);
});

test("о переменной, которую могли задать, проверка молчит", () => {
    for (const lines of [
        ["Var u;", "if (a) u = User(); end;", "b = u.id;"],
        ["Var u;", "while (a)", "  if (b) a = u.id; end;", "  u = User();",
            "end;"],
        ["Var u;", "while (true)", "  u = User();", "  if (a) break; end;",
            "end;", "b = u.id;"],
        /* Аргумент меняют и без @: SetParm. */
        ["Var u;", "Fill(u);", "b = u.id;"],
        ["Var u;", "Fill(@u);", "b = u.id;"],
        /* Переменная такого типа создаёт объект сама. */
        ["Var u: TUser;", "b = u.id;"],
        ["Var u = User();", "b = u.id;"],
        ["for (var u, a)", "  b = u.id;", "end;"],
        ["Var u;", "for (u, a.list)", "  b = u.id;", "end;"],
        /* Меняет вложенный макрос. */
        ["Var u;", "Macro Fill()", "  u = User();", "End;", "Fill();",
            "b = u.id;"],
        ["Var u;", "ExecExp(\"u = User()\");", "b = u.id;"],
        ["Var u;", "u = User();", "a = 1;", "OnError(e)", "  b = u.id;"],
        ["b = a.id;"]
    ]) {
        assert.deepStrictEqual(unset(...lines), [], lines.join(" "));
    }
});

test("в ONERROR не задано то, чего не задавали нигде", () => {
    assert.deepStrictEqual(
        unset("Var u;", "a = 1;", "OnError(e)", "  b = u.id;"), ["5-5"]
    );
});

test("без проверок структуры незаданные переменные остаются", () => {
    const {
        RslDiagnosticEngine
    } = require("../server/out/diagnostics/diagnosticEngine");
    const index = new WorkspaceIndex();
    const module = index.updateOpenModule(URI, [
        "Macro T()", "  Var u;", "  return u.id;", "  u = 1;", "End;", ""
    ].join("\n"), 1);
    const codes = settings => new RslDiagnosticEngine()
        .buildLocal(module, index, settings).map(({ code }) => code)
        .filter(code => /unset|unreachable/u.test(code)).sort();

    assert.deepStrictEqual(codes({}), ["unreachable-code", "unset-variable"]);
    assert.deepStrictEqual(codes({ structure: false }), ["unset-variable"]);
});
