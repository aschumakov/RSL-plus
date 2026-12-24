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

test("имя встроенной процедуры — ещё не её вызов", () => {
    assert.deepStrictEqual(dead("Var RsbThrow = 5;", "a = RsbThrow;", "b = 1;"),
        [], "переменная");
    assert.deepStrictEqual(dead("Exit = 1;", "a = 1;"), [], "присваивание");
    assert.deepStrictEqual(found("unreachable-code", [
        "Macro RunError(text)", "  return text;", "End;",
        "Macro T(a)", "  RunError(a);", "  a = 1;", "End;"
    ]), [], "своя процедура, которая ошибки не бросает");
    assert.deepStrictEqual(dead("RunError;", "a = 1;"), ["3-3"],
        "вызов без скобок");
});

test("после цикла известно то, что задало его условие", () => {
    assert.deepStrictEqual(
        unset("Var u;", "while (Fill(u))", "  a = 1;", "end;", "b = u.id;"), []
    );
    assert.deepStrictEqual(
        unset("Var u;", "while (u = Next())", "  a = 1;", "end;", "b = u.id;"),
        []
    );
    assert.deepStrictEqual(
        unset("Var u;", "while (a)", "  b = 1;", "end;", "b = u.id;"), ["6-6"]
    );
});

test("прочитать переменную — не значит задать её", () => {
    for (const [line, lines] of [
        ["3-3", ["Var u;", "u = u.Clone();"]],
        ["3-3", ["Var u;", "u = Copy(1, u.id);"]],
        ["4-4", ["Var u;", "Var copy = u;", "a = u.id;"]],
        ["3-3", ["Var u;", "if (u == NULL) a = u.id; end;"]],
        ["3-3", ["Var u;", "if (u) a = u.id; end;"]],
        ["3-3", ["Var u;", "if (not u and u.ok()) a = 1; end;"]]
    ]) {
        assert.deepStrictEqual(unset(...lines), [line], lines.join(" "));
    }

    for (const lines of [
        ["Var u;", "Fill(u);", "a = u.id;"],
        ["Var u;", "Fill(@u);", "a = u.id;"],
        ["Var u;", "rs.get(1, u);", "a = u.id;"],
        ["Var u;", "u(0) = User();", "a = u.id;"],
        ["Var u;", "a = u = User();", "a = u.id;"]
    ]) {
        assert.deepStrictEqual(unset(...lines), [], lines.join(" "));
    }
});

test("свой макрос, не меняющий аргумент, переменную не задаёт", () => {
    const run = body => found("unset-variable", [
        "Macro Show(x)", body, "End;",
        "Macro T(a)", "  Var u;", "  Show(u);", "  a = u.id;", "End;"
    ]).length;

    assert.strictEqual(run("  MsgBox(x);"), 1);
    assert.strictEqual(run("  SetParm(0, User());"), 0, "меняет через SetParm");
});

test("скобки вокруг имени и встроенная функция переменную не задают", () => {
    const run = line => found("unset-variable", [
        "Macro Look(p, q)", "  Return p;", "End;",
        "Macro T()", "  Var u; Var copy;", "  " + line, "  Return u.id;", "End;"
    ]).length;

    for (const line of [
        "copy = (u);", "If ((u)) End;", "Look((u), 0);", "Abs(u);"
    ]) {
        assert.strictEqual(run(line), 1, line);
    }
});

test("RunError и Exit подключённого модуля — его процедуры", () => {
    for (const name of ["RunError", "RsbThrow", "Exit"]) {
        const index = new WorkspaceIndex();
        const tools = "file:///d:/flow/tools.mac";

        index.registerWorkspaceFiles([URI, tools]);
        index.updateExternalModule(tools,
            `Macro ${name}(p)\n  Return p + 1;\nEnd;\n`, 1);
        index.updateOpenModule(URI, `Import tools;\nMacro T(a)\n  ${name}(a);\n` +
            "  a = 5;\n  Return a;\nEnd;\n", 1);

        assert.deepStrictEqual(
            buildRslDiagnostics(index.getModule(URI), index)
                .filter(item => item.code === "unreachable-code"), [], name);
    }
});

/** Находки в файле с подключённым tools.mac: «код:строка». */
function withTools(tools, main) {
    const index = new WorkspaceIndex();
    const uri = "file:///d:/flow/tools.mac";

    index.registerWorkspaceFiles([URI, uri]);
    index.updateExternalModule(uri, tools, 1);
    index.updateOpenModule(URI, main, 1);

    return buildRslDiagnostics(index.getModule(URI), index)
        .filter(({ code }) =>
            /^(?:unset|unreachable|transaction)/u.test(String(code)))
        .map(({ code, range }) => code + ":" + (range.start.line + 1));
}

test("унаследованный RunError — свой метод, не встроенный", () => {
    for (const name of ["RunError", "RsbThrow", "Exit"]) {
        const base = `Class Base()\n  Macro ${name}(a)\n    Return a;\n` +
            "  End;\nEnd;\n";
        const child = "Class (Base) Child()\n  Macro T(a)\n" +
            `    ${name}(a);\n    a = 5;\n    Return a;\n  End;\nEnd;\n`;

        assert.deepStrictEqual(
            withTools(base, "Import tools;\n" + child), [], name
        );
        assert.deepStrictEqual(withTools("", base + child), [], name);
    }
});

test("Exit подключённого модуля транзакцию не бросает", () => {
    const own = "Macro Exit(a)\n  Return a;\nEnd;\n" +
        "Macro RunError(a)\n  Return a;\nEnd;\n";
    const body = "Macro T(a)\n  BeginTrans();\n  Exit(1);\n" +
        "  CommitTrans();\n  Return 1;\nEnd;\n";

    assert.deepStrictEqual(withTools(own, "Import tools;\n" + body), []);
    assert.strictEqual(withTools("", "Import tools;\n" + body)
        .filter(item => item.startsWith("transaction")).length, 1);
    assert.strictEqual(withTools(own, "Import tools;\nMacro T(a)\n" +
        "  BeginTrans();\n  if (a)\n    RunError(1);\n    Return 0;\n" +
        "  end;\n  CommitTrans();\nEnd;\n").length, 1,
    "после своего RunError выполнение доходит до RETURN");
});

test("одноимённый метод постороннего класса вызову не помеха", () => {
    assert.deepStrictEqual(withTools(
        "Macro Change(z:@Integer)\n  z = 7;\nEnd;\n",
        "Import tools;\nClass Other()\n  Macro Change(z)\n    Return z;\n" +
            "  End;\nEnd;\nMacro T(a)\n  Var u;\n  Change(u);\n" +
            "  Return u.id;\nEnd;\n"
    ), []);
});

test("вызов меняет переменную после того, как посчитает аргументы", () => {
    assert.deepStrictEqual(
        unset("Var u;", "u = Look(u, u.id);"), ["3-3"]);
    assert.deepStrictEqual(unset("Var u;", "Look((u), u.id);"), ["3-3"]);
    assert.deepStrictEqual(unset("Var u;", "u = Look(Fill(u), u.id);"), [],
        "Fill выполнится раньше, чем прочитают u.id");
});

test("переменных в макросе больше, чем битов в слове", () => {
    const names = Array.from({ length: 70 }, (_, at) => "v" + at);
    const lines = missing => [
        ...names.map(name => `Var ${name};`),
        ...names.filter(name => name !== missing).map(name => name + " = User();"),
        ...names.map(name => `a = ${name}.id;`)
    ];

    assert.deepStrictEqual(unset(...lines("")), []);

    for (const at of [0, 31, 32, 63, 64, 69]) {
        assert.deepStrictEqual(
            unset(...lines("v" + at)), [`${141 + at}-${141 + at}`], "v" + at
        );
    }
});

test("недописанный код проверку не роняет", () => {
    const text = [
        "Macro T(a)", "  RunError(\"x\");", "  if (a == 0)", "    a = 1;",
        "  elif (a)", "    a = 2;", "  end;", "  Var b = 1;", "  while (a)",
        "    if (b)",
        "      RunError(\"x\");", "      a = 2;", "    else", "      return 1;",
        "    end;", "  end;", "  Exit(1);", "  b = 3;", "OnError(e)",
        "  return 2;", "  b = 4;", "End;"
    ].join("\n");

    /* Набор текста — это каждый его отрезок от начала. */
    for (let end = 0; end <= text.length; end++) {
        const index = new WorkspaceIndex();

        index.updateOpenModule(URI, text.slice(0, end), 1);
        buildRslDiagnostics(index.getModule(URI), index);
    }

    assert.strictEqual(found("unreachable-code", [
        "Macro T(a)", "  RunError(\"x\");", "  a = 2;"
    ]).length, 1);
});
