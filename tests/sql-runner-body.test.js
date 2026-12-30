/**
 * Что своя ExecSql делает с текстом и массивом параметров: готовую замену на
 * SqlParam предлагают, только если массив доходит до запроса целиком, по
 * порядку и один раз.
 */

const assert = require("assert");

const { sqlRunnerAt } = require("../server/out/analysis/sql/sqlRunner");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { test } = require("./helpers/suite");

const MAIN = "file:///d%3A/project/main.mac";
const LIB = "file:///d%3A/project/lib.mac";

/** Что ExecSql с таким телом делает с текстом: спрашивают в конце файла. */
function answerOf(body, before = "", imported = "") {
    const source = "Import lib;\n" + before +
        `Macro ExecSql(text:String, p:TArray)\n${body.join("\n")}\nEnd;\n`;
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, LIB]);
    index.updateOpenModule(LIB, imported, 1);
    index.updateOpenModule(MAIN, source, 1);

    return sqlRunnerAt(
        index.getModule(MAIN), { value: "ExecSql", start: source.length }, index
    );
}

const CMD = "Var cmd = RsdCommand(text);";
const RUN = "cmd.Execute();";
const FILL = "addParams(cmd, p);";
const NEXT = "i = i + 1;";
const add = value =>
    `cmd.AddParam(p.Value(i).name, p.Value(i).type, ${value});`;
const loop = (condition, ...body) =>
    ["Var i = 0;", `while (${condition})`, ...body, "end;"];

const checkAll = (expected, bodies, ...around) => {
    for (const body of bodies) {
        assert.strictEqual(
            answerOf(body, ...around), expected,
            [...around, ...body].join(" ")
        );
    }
};
const ONE = "cmd.AddParam(one.name, one.type, one.value);";
const EACH = ["for (Var one, p)", ONE, "end;"];
/** Массив с конца: запрос выполнится с чужими значениями. */
const BACK = ["Var i = p.Size - 1, one;", "while (i >= 0)",
    "one = p.Value(i);", ONE, "i = i - 1;", "end;"];
const macro = (name, ...body) =>
    `Macro ${name}(cmd, p)\n${body.join("\n")}\nEnd;\n`;
const under = condition => [CMD, `if (${condition})`, FILL, "end;", RUN];

test("условие считается для переданного массива", () => {
    checkAll("parameters", [
        "p", "p != NULL", "NULL != p", "p.Size > 0", "0 < p.Size",
        "p != null and p.Size > 0", "not (p == null)", "ASize(p) >= 1",
        "ValType(p) != V_UNDEF", "(p) and (ValType(p) == V_GENOBJ)",
        "p or flag", "true"
    ].map(under));
    checkAll("text", [
        "p == NULL", "p.Size == 0", "not p", "not p.Size > 0", "p.Size < 1",
        "p.Size > 1", "p.Size == 1", "p and flag", "flag", "false"
    ].map(under));
    checkAll("parameters", [
        /* Без массива — отдельный запуск, и это правильно. */
        [CMD, "if (p == null)", RUN, "Return cmd;", "end;", FILL, RUN],
        [CMD, "if (p == null)", RUN, "else", FILL, RUN, "end;"],
        [CMD, "if (p == null)", "p = TArray();", "end;", FILL, RUN],
        [CMD, "if (flag)", FILL, "else", FILL, "end;", RUN]
    ]);
});

test("цикл проходит массив целиком и по порядку", () => {
    checkAll("parameters", [
        [CMD, ...loop("i < p.Size", add("p.Value(i).value"), NEXT), RUN],
        [CMD, ...loop("p AND (i < p.Size)", "one = p.Value(i);",
            "cmd.AddParam(one.name, one.type, one.value);", NEXT), RUN],
        [CMD, "Var n = p.Size;", ...loop("i < n", add("p[i].value"), NEXT),
            RUN],
        [CMD, ...loop("i < ASize(p)", "if (p[i].type == null)",
            "cmd.AddParam(p[i].name, 1, p[i].value);", "else",
            add("p[i].value"), "end;", NEXT), RUN],
        [CMD, "for (Var one, p)",
            "cmd.AddParam(one.name, one.type, one.value);", "end;", RUN],
        [CMD, "for (Var i, 0, p.Size - 1)", add("p(i).value"), "end;", RUN]
    ]);
    checkAll("text", [
        /* Не с начала, не до конца, через один. */
        [CMD, "Var i = 1;", "while (i < p.Size)", add("p[i].value"), NEXT,
            "end;", RUN],
        [CMD, ...loop("i < p.Size", add("p[i].value"), "i = i + 2;"), RUN],
        [CMD, ...loop("i < p.Size / 2", add("p[i].value"), NEXT), RUN],
        [CMD, ...loop("i < p.Size - 1", add("p[i].value"), NEXT), RUN],
        [CMD, "for (Var i, 1, p.Size - 1)", add("p(i).value"), "end;", RUN],
        [CMD, "for (Var i, 0, p.Size)", add("p(i).value"), "end;", RUN],
        [CMD, "for (Var i, 0, p.Size - 1, 2)", add("p(i).value"), "end;", RUN],
        /* С конца: запрос выполнится с чужими значениями. */
        [CMD, "Var i = p.Size - 1;", "while (i >= 0)", add("p[i].value"),
            "i = i - 1;", "end;", RUN],
        [CMD, "for (Var i, p.Size - 1, 0, -1)", add("p(i).value"), "end;",
            RUN],
        [CMD, ...loop("i < p.Size", add("p[p.Size - 1 - i].value"), NEXT),
            RUN],
        /* Не тот элемент или не его значение. */
        [CMD, add("p.Value(0)"), RUN],
        [CMD, ...loop("i < p.Size", add("p.Value(0)"), NEXT), RUN],
        [CMD, ...loop("i < p.Size", NEXT, add("p[i].value")), RUN],
        [CMD, ...loop("i < p.Size", add("p[i].name"), NEXT), RUN],
        /* Не каждый элемент. */
        [CMD, ...loop("i < p.Size", "if (flag)", add("p[i].value"), "end;",
            NEXT), RUN],
        [CMD, ...loop("i < p.Size", "if (flag)", NEXT, "end;",
            add("p[i].value"), NEXT), RUN],
        [CMD, ...loop("i < p.Size", "if (flag)", "break;", "end;",
            add("p[i].value"), NEXT), RUN],
        [CMD, "for (Var one, p)", "while (flag)",
            "cmd.AddParam(one.name, one.type, one.value);", "end;", "end;",
            RUN]
    ]);
});

test("массив отдают один раз и больше ничего", () => {
    checkAll("text", [
        [CMD, FILL, FILL, RUN],
        [CMD, FILL, RUN, FILL, RUN],
        [CMD, RUN, FILL],
        [CMD, "for (Var one, p)", FILL, "end;", RUN],
        [CMD, "while (flag)", FILL, RUN, "end;"],
        [CMD, ...loop("i < p.Size", add("p[i].value"), add("p[i].value"),
            NEXT), RUN],
        /* Свой параметр сдвигает остальные. */
        [CMD, 'cmd.AddParam("d", 1, x);', FILL, RUN],
        [CMD, "p[p.Size] = SqlParam(1, 2);", FILL, RUN],
        [CMD, "p.Remove(0);", FILL, RUN],
        ["Var cmd = RsdCommand(text + text);", FILL, RUN],
        [CMD, "Var rs = RsdRecordset(cmd);", "rs.MoveNext;", FILL]
    ]);
    checkAll("parameters", [
        ["while (flag)", CMD, FILL, RUN, "end;"],
        [CMD, FILL, RUN, RUN],
        [CMD, "Var c = cmd;", "addParams(c, p);", "c.Execute;"],
        [CMD, "Var rs = RsdRecordset(cmd);", FILL, "rs.MoveNext;"],
        [CMD, "Var rs = RsdRecordset(cmd);", "addParams(rs.Command, p);",
            "rs.MoveNext;"],
        ['Var cmd = RsdCommand("");', "cmd.CmdText = text;", FILL, RUN]
    ]);
});

test("в теле цикла только то, что на передачу массива не влияет", () => {
    const inLoop = (...body) => [CMD, "for (Var one, p)", ...body, "end;", RUN];
    const counted = (...body) => [CMD, ...loop("i < p.Size", ...body), RUN];

    checkAll("text", [
        /* Вышли раньше. */
        inLoop(ONE, "Return;"),
        inLoop(ONE, "if (flag)", "Return cmd;", "end;"),
        inLoop(ONE, "if (flag)", "exit(1);", "end;"),
        inLoop(ONE, "if (flag)", 'RunError("x");', "end;"),
        /* Запустили с частью параметров. */
        [CMD, "for (Var one, p)", ONE, RUN, "end;"],
        inLoop(ONE, RUN),
        /* Команда каждый раз новая. */
        ["Var cmd;", "if (p != NULL)", "for (Var one, p)",
            "cmd = RsdCommand(text);", ONE, "end;", "end;", RUN],
        inLoop(ONE, "cmd.CmdText = text;"),
        /* Граница и сам массив меняются по дороге. */
        [CMD, "Var n = p.Size;", ...loop("i < n", add("p[i].value"), NEXT,
            "n = n - 1;"), RUN],
        [CMD, "Var n = p.Size;", "for (Var i, 0, n - 1)", add("p[i].value"),
            "n = n - 1;", "end;", RUN],
        counted(add("p[i].value"), "p.Remove(0);", NEXT),
        inLoop(ONE, "p.Size = 0;"),
        inLoop(ONE, "Cut(p);"),
        /* Значение уже не то, что передали. */
        inLoop("one.value = Trim(one.value);", ONE),
        inLoop("Fix(one);", ONE),
        counted("p[i].value = 1;", add("p[i].value"), NEXT),
        counted("p.Value(i).value = 1;", add("p[i].value"), NEXT),
        counted("one = p[i];", "one.value = 1;", ONE, NEXT),
        counted(add("p[i].value"), NEXT, "Next(@i);")
    ]);
    checkAll("parameters", [
        inLoop("if (one.type == null)", "cmd.AddParam(one.name, 1, one.value);",
            "else", ONE, "end;"),
        inLoop("names = names + one.name;", ONE),
        counted("Var one = p.Value(i);", "Var kind = ValType(one.value);",
            ONE, NEXT)
    ]);
});

test("лишние скобки ничего не меняют", () => {
    checkAll("parameters", [
        [CMD, "addParams((cmd), (p));", RUN],
        ["Var cmd = (RsdCommand((text)));", FILL, "(cmd).Execute;"],
        [CMD, "Var q = (p);", "addParams(cmd, q);", RUN],
        [CMD, "for (Var one, (p))",
            "cmd.AddParam(one.name, one.type, (one.value));", "end;", RUN],
        [CMD, "Var i = (0);", "while (i < (p.Size))", add("p[i].value"),
            "i = (i + 1);", "end;", RUN]
    ]);
});

test("addParams передаёт массив, если это видно по телу, а не по имени", () => {
    const reads = [CMD, FILL, RUN];
    const deep = (...body) =>
        macro("addParams", "bindParams(cmd, p);") + macro("bindParams", ...body);

    for (const [expected, before, imported] of [
        ["parameters", deep(...EACH)],
        ["text", deep(...BACK)],
        ["text", deep("MsgBox(1);")],
        /* Подключённая — так же, как своя. */
        ["parameters", "", macro("addParams", ...EACH)],
        ["text", "", macro("addParams", ...BACK)],
        ["text", "", deep(...BACK)],
        /* Зовут друг друга по кругу. */
        ["text", macro("addParams", FILL)],
        ["text", deep(FILL)],
        /* Одноимённая в чужом макросе или классе — не та. */
        ...["Macro", "class"].flatMap(kind => [[EACH, BACK], [BACK, EACH]].map(
            ([other, own]) => [
                own === EACH ? "parameters" : "text",
                `${kind} Other()\n${macro("addParams", ...other)}End;\n` +
                    macro("addParams", ...own)
            ])),
        ["text", "class addParams(cmd, p)\nEnd;\n"],
        ["text", macro("addParams", "cmd.Execute;", ...EACH)],
        ["text", macro("addParams", ...EACH, 'cmd.CmdText = "x";')],
        ["text", macro("addParams", ...EACH, 'cmd.AddParam("n", 1, 1);')]
    ]) {
        checkAll(expected, [reads], before, imported);
    }
});

test("своя addParams проверяется по телу", () => {
    const own = (...body) => macro("addParams", ...body);

    for (const [expected, before] of [
        ["parameters", own("Var i = 0;", "while (p and (i < p.Size))",
            "cmd.AddParam(p[i].name, 1, p[i].value);", NEXT, "end;")],
        ["parameters", own("if (p == null) return; end;", "for (Var one, p)",
            "cmd.AddParam(one.name, 1, one.value);", "end;")],
        ["text", own("MsgBox(1);")],
        ["text", own("Var i = p.Size;", "while (i > 0)", "i = i - 1;",
            "cmd.AddParam(p[i].name, 1, p[i].value);", "end;")]
    ]) {
        checkAll(expected, [[CMD, FILL, RUN]], before);
    }
});

test("запрос отдают дальше", () => {
    checkAll("parameters", [["Return ExecSqlSelect(text, p);"]]);
    checkAll("text", [["Return ExecSqlSelect(text);"]]);
    /* Что будет с текстом там, отсюда не видно, но это не показ. */
    checkAll("handed", [["Return Db.Run(text, p);"], ["Return RunIt(text);"]]);
    checkAll(undefined, [["MsgBox(text);"], ["file.WriteLn(text);"]]);
});

test("запрос с массивом — тот же, что и без него", () => {
    checkAll("parameters", [
        [CMD, FILL, RUN],
        ["Var cmd = RsdCommand(Trim(text));", FILL, RUN],
        /* Так устроена ExistsSqlSelect из oralib. */
        ['Return ExecSqlSelect("select 1 from dual where exists (" + text ' +
            '+ ")", p);'],
        ['Return ExecSqlSelect("/* сверка */ select q\'[a]\' from (" + text ' +
            '+ ") -- всё", p);'],
        ['Return ExecSqlSelect("-- сверка\\n" + text, p);']
    ]);
    /* Вместо запроса — комментарий, строка или имя в кавычках. */
    checkAll("text", [
        ['"select 1 from dual /* " + text + " */"'],
        ['"select 1 from dual -- " + text'],
        ['"select q\'[ " + text + " ]\' from dual"'],
        ['"select \'" + text + "\' from dual"'],
        ['"select 1 \\"" + text + "\\" from dual"']
    ].map(([query]) => [`Return ExecSqlSelect(${query}, p);`]));
    checkAll("text", [
        [CMD, "if (p)", 'cmd.CmdText = text + " and x = :x";', FILL, "end;",
            RUN],
        ['Var cmd = RsdCommand(text + " and x = :x");', FILL, RUN],
        ["Var cmd = RsdCommand(text + tail);", FILL, RUN],
        ['Var cmd = RsdCommand(StrSubst(text, ":a", ":b"));', FILL, RUN],
        ["Var cmd;", "if (p)", 'cmd = RsdCommand(text + " and 1 = 0");', FILL,
            "else", CMD.slice(4), "end;", RUN],
        ["if (not p)", "Return ExecSqlSelect(text);", "end;",
            'Var cmd = RsdCommand(text + " and 1 = 0");', FILL, RUN]
    ]);
});

test("значения параметров меняет и сама процедура", () => {
    checkAll("text", [
        [CMD, FILL, 'cmd.Value(0) = "Y";', RUN],
        [CMD, FILL, 'cmd.Param("a").Value = "Y";', RUN],
        [CMD, "Var one = p.Value(0);", "one.Value = 1;", FILL, RUN],
        [CMD, "Var one = p[0], two = one;", "two.Value = 1;", FILL, RUN],
        [CMD, "Var one = p[0];", "Fix(one);", FILL, RUN],
        [CMD, "Fix(p[0]);", FILL, RUN],
        [CMD, "Fix(@p[0].value);", FILL, RUN],
        [CMD, "with (p[0])", "Value = 1;", "end;", FILL, RUN],
        [CMD, "for (Var one, p)", "one.Value = Trim(one.Value);", "end;",
            FILL, RUN]
    ]);
    checkAll("parameters", [
        [CMD, FILL, RUN, 'cmd.Value(0) = "Y";'],
        [CMD, "Var one = p[0];", "Println(one.name, p[1].name);", FILL, RUN],
        [CMD, FILL, RUN, "Var one = p[0];", "one.Value = cmd.Value(0);"]
    ]);
});

test("параметр OUT значения в запрос не передаёт", () => {
    const each = direction => [CMD, "for (Var one, p)",
        `cmd.AddParam(one.name, ${direction}, one.value);`, "end;", RUN];

    checkAll("text", ["RSDBP_OUT", "RSDBP_RETVAL", "2", "way",
        /* Не то свойство, другой элемент, выражение. */
        "one.direction", "one.value", "one", "one.name.type", "two.type",
        "p[0].type", "one.value.type", "one.type * 0 + RSDBP_OUT", "one.type + 1",
        "one.type + (RSDBP_OUT - RSDBP_IN)", "RSDBP_IN + 1", "-one.type",
        "Way(one.type)", "one.type(0)"].map(each));
    checkAll("parameters", ["RSDBP_IN", "RSDBP_IN_OUT", "null", "one.type",
        "(one.type)", "One.Type"].map(each));
    checkAll("text", [[CMD, ...loop("i < p.Size",
        "cmd.AddParam(p[i].name, p[0].type, p[i].value);", NEXT), RUN]]);
    checkAll("parameters", [[CMD, ...loop("i < p.Size",
        "cmd.AddParam(p[i].name, p[i].type, p[i].value);", NEXT), RUN]]);
});

test("цепочка процедур не растит работу вдвое на каждом шаге", () => {
    const chain = (name, last) => Array.from({ length: 40 }, (_, at) =>
        macro(name + at, `${name}${at + 1}(cmd, p);`,
            `if (false) ${name}${at + 1}(cmd, p); end;`)).join("") +
        macro(name + 40, ...last);
    /* В ветке, которая не выполнится, второй вызов в список не попадёт. */
    const both = Array.from({ length: 40 }, (_, at) => macro(
        `addParams${at}`, "if (flag)", `addParams${at + 1}(cmd, p);`,
        "else", `setParams${at + 1}(cmd, p);`, "end;"
    ) + macro(
        `setParams${at}`, "if (flag)", `setParams${at + 1}(cmd, p);`,
        "else", `addParams${at + 1}(cmd, p);`, "end;"
    )).join("");
    const body = [CMD, "addParams0(cmd, p);", RUN];

    assert.strictEqual(answerOf(body, chain("addParams", EACH)), "parameters");
    assert.strictEqual(answerOf(body, both + macro("addParams40", ...EACH) +
        macro("setParams40", ...EACH)), "parameters");
    assert.strictEqual(answerOf(body, both + macro("addParams40", ...EACH) +
        macro("setParams40", ...BACK)), "text");
});
