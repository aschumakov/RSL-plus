/**
 * Что своя ExecSql делает с текстом и массивом параметров: готовую замену на
 * SqlParam предлагают, только если массив доходит до запроса целиком, по
 * порядку и один раз.
 */

const assert = require("assert");

const { sqlRunnerOf } = require("../server/out/analysis/sql/sqlRunnerBody");
const { lexRsl, syntaxTokens } = require("../server/out/parsing/lexer");
const { test } = require("./helpers/suite");

function answerOf(body, before = "") {
    const source = before + "Macro ExecSql(text:String, p:TArray)\n" +
        body.join("\n") + "\nEnd;";
    const tokens = syntaxTokens(lexRsl(source).tokens);

    return sqlRunnerOf(
        tokens, tokens.findIndex(({ raw }) => raw === "ExecSql"), source.length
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

const checkAll = (expected, bodies, before) => {
    for (const body of bodies) {
        assert.strictEqual(answerOf(body, before), expected, body.join(" "));
    }
};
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

test("своя addParams проверяется по телу", () => {
    const own = (...body) =>
        `Macro addParams(cmd, p)\n${body.join("\n")}\nEnd;\n`;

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
    checkAll("parameters:execsqlselect", [["Return ExecSqlSelect(text, p);"]]);
    checkAll("text:execsqlselect", [["Return ExecSqlSelect(text);"]]);
    /* Что будет с текстом там, отсюда не видно, но это не показ. */
    checkAll("handed", [["Return Db.Run(text, p);"], ["Return RunIt(text);"]]);
    checkAll(undefined, [["MsgBox(text);"], ["file.WriteLn(text);"]]);
});
