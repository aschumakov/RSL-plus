/**
 * Команда SQL от создания до запуска: параметры через `cmd` и `rs.Command`,
 * отложенный запуск набора, ветки, циклы, другое имя той же команды.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createSqlCallScan } = require("../server/out/analysis/sql/sqlCalls");
const { runRslCheck } = require("../server/out/cli/checkCommand");
const { lexRsl, syntaxTokens } = require("../server/out/parsing/lexer");
const { assertLinearGrowth } = require("./measure");
const { test } = require("./helpers/suite");
const { removeTree } = require("./helpers/temp");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-plus-command-"));

process.on("exit", () => removeTree(root));

/** Сообщения о запросе: `missing:2` — код без начала и строка в процедуре. */
function found(lines) {
    fs.writeFileSync(path.join(root, "main.mac"), [
        "Macro T(id, flag)", ...lines, "End;", "T(1, 2);"
    ].join("\r\n"));

    const out = [];

    runRslCheck(["--context", root, "--format", "jsonl", "main.mac"], root, {
        stdout: line => out.push(JSON.parse(line)), stderr: () => undefined
    });

    return out
        .filter(({ code }) =>
            /^sql-(?:parameter|syntax|without)/u.test(code || ""))
        .map(({ code, start }) =>
            `${code.replace(/^sql-(?:parameter-)?/u, "")}:${start.line - 1}`)
        .join(" ");
}

const CMD = 'Var cmd = RsdCommand("select :a, :b from dual");';
const OPEN = "Var rs = RsdRecordset(cmd);";
const add = (name, owner = "cmd") =>
    `${owner}.AddParam("${name}", RSDBP_IN, value_${name});`;
const A = add("a");
const B = add("b");
const RS_A = add("a", "rs.Command");
const RS_B = add("b", "rs.Command");

const checkAll = cases => {
    for (const [expected, ...lines] of cases) {
        assert.strictEqual(found(lines), expected, lines.join(" "));
    }
};

test("параметры добавляют и через набор", () => checkAll([
    ["", CMD, OPEN, RS_A, RS_B, "rs.Open();"],
    ["", CMD, OPEN, A, RS_B, "rs.MoveNext;"],
    ["missing:2", CMD, OPEN, A, "rs.Open();"],
    ["missing:2", CMD, OPEN, RS_A, "rs.MoveNext;"],
    ["order:2", CMD, OPEN, B, A, "rs.Open();"],
    ["order:2", CMD, OPEN, RS_B, RS_A, "rs.Open();"],
    /* Набор прямо по тексту и по команде без имени. */
    ["missing:1", 'Var rs = RsdRecordset("select :a from dual");',
        "rs.MoveNext;"],
    ["", 'Var rs = RsdRecordset("select :a from dual");', RS_A,
        "rs.MoveNext;"],
    ["missing:1", 'Var rs = RsdRecordset(RsdCommand("select :a from dual"));',
        "rs.MoveNext;"]
]));

test("запрос уходит при первом чтении набора", () => checkAll([
    ["missing:2", CMD, OPEN, "RunScroll(rs, 2);"],
    ["missing:2", CMD, OPEN, "while (rs.MoveNext)", "id = rs.Value(0);", "end;"],
    ["missing:2", CMD, OPEN, "Return rs;"],
    ["missing:2", CMD, "Return RsdRecordset(cmd);"],
    ["missing:2", CMD, OPEN, "rs.MoveNext;", A, B],
    /* Что было потом, прежнему запросу не помогает. */
    ["missing:2", CMD, OPEN, "rs.MoveNext;", "Return 1;", "cmd.Execute;"],
    ["missing:2", CMD, OPEN, "rs.MoveNext;",
        'cmd.CmdText = "select 1 from dual";', "cmd.Execute;"],
    ["missing:2", CMD, OPEN, 'cmd = RsdCommand("select 1 from dual");',
        "rs.MoveNext;", "cmd.Execute;"],
    ["missing:2", CMD, "cmd = RsdRecordset(cmd);", "cmd.MoveNext;"],
    /* Вышли, так и не прочитав. */
    ["", CMD, OPEN, "if (flag)", "Return 0;", "end;", A, B, "rs.MoveNext;"]
]));

test("набор не прочли — запрос не ушёл", () => checkAll([
    ["", CMD, OPEN],
    ["", CMD, OPEN, "Return;"],
    ["", CMD, OPEN, "if (false)", "rs.Open();", "end;"],
    ["", CMD, OPEN, 'rs = RsdRecordset("select 1 from dual");', "rs.Open();"],
    ["", CMD, OPEN, "MsgBox(rs.Command.CmdText);"],
    ["", CMD, "while (flag)", OPEN, "end;"],
    ["missing:2", CMD, OPEN, "if (flag)", "rs.MoveNext;", "end;"]
]));

test("лишние скобки связь не рвут", () => checkAll([
    ...["(cmd)", "((cmd))", "(rs.Command)", "(rs).Command"].map(command =>
        ["", CMD, OPEN, `Var c = ${command};`, add("a", "c"), B, "rs.Open();"]),
    ["missing:4", CMD, "Var c = (cmd);", add("a", "c"), "c.Execute;"],
    ["missing:2", CMD, "Var rs = RsdRecordset((cmd));", A, "rs.Open();"],
    ["", CMD, OPEN, "Var r = (rs);", add("a", "r.Command"), B, "r.Open();"],
    ["", CMD, "FillIt((cmd));", "cmd.Execute;"],
    ["", CMD, OPEN, "FillIt((rs));", "rs.Open();"],
    ["", CMD, "id.cmd = (cmd);", "id.Fill();", "cmd.Execute;"],
    ["", CMD, "with ((cmd))", 'AddParam("a", 1, 1);', 'AddParam("b", 1, 1);',
        "end;", "cmd.Execute;"],
    ["", CMD, add("a", "(cmd)"), "if (flag)", add("b", "(cmd)"), "else", B,
        "end;", "cmd.Execute;"],
    ["missing:3", CMD, A, "(cmd).Execute;"],
    ["missing:2", CMD, OPEN, "Return (rs);"],
    ["missing:2", CMD, OPEN, "while ((rs).MoveNext)", "id = 1;", "end;"],
    ["missing:2", 'Var p = (MakeArray((SqlParam("a", 1))));',
        'ExecSql(("select :a, :b " + "from dual"), (p));'],
    ["", 'Var p = MakeArray(SqlParam("a", 1));', "FillIt((p));",
        'ExecSql("select :a, :b from dual", p);']
]));

test("массив параметров меняют и под другим именем", () => checkAll(
    [
        ["id.p = p;", "id.Fill();"],
        ["Var all = MakeArray(p);", "FillAll(all);"],
        ["Var all = TArray();", "all[0] = p;", "FillAll(all);"],
        ["with (p)", 'Value(1) = SqlParam("b", 1);', "end;"]
    ].map(lines => ["", 'Var p = MakeArray(SqlParam("a", 1));', ...lines,
        'ExecSql("select :a, :b from dual", p);'])
));

test("у каждой ветки свой запуск", () => checkAll([
    ["missing:3", CMD, "if (flag)", OPEN, "rs.Open();", "rs.MoveNext;",
        "else", A, B, "cmd.Execute;", "end;"],
    /* Один набор прочли в двух ветках: сообщение одно. */
    ["missing:2", CMD, OPEN, "if (flag)", "rs.MoveNext;", "else",
        "rs.MoveNext;", "end;"],
    ["missing:4", "Var cmd, rs;", "if (flag)",
        'cmd = RsdCommand("select :a from dual");',
        "rs = RsdRecordset(cmd);", "end;", "rs.MoveNext;"],
    /* Два IF с одним условием друг о друге не знают. */
    ["", CMD, OPEN, A, "if (flag)", B, "end;", "rs.MoveNext;"],
    ["", CMD, "if (false)", "cmd.Execute;", "end;", A, B, "cmd.Execute;"],
    ["", CMD, "if (0)", "cmd.Execute;", "end;"]
]));

test("одна команда под разными именами", () => checkAll([
    ["", CMD, "Var c = cmd;", add("a", "c"), add("b", "c"), "cmd.Execute;"],
    ["missing:4", CMD, "Var c = cmd;", add("a", "c"), "c.Execute;"],
    ["", CMD, OPEN, "Var c = rs.Command;", add("a", "c"), add("b", "c"),
        "rs.MoveNext;"],
    ["", CMD, "with (cmd)", 'AddParam("a", 1, 1);', 'AddParam("b", 1, 1);',
        "end;", "cmd.Execute;"],
    ["", CMD, "id.cmd = cmd;", "id.Fill();", "cmd.Execute;"],
    ["", CMD, OPEN, "with (rs)", 'Command.AddParam("a", 1, 1);',
        'Command.AddParam("b", 1, 1);', "end;", "rs.MoveNext;"],
    ["", CMD, "Var all = TArray();", "all[0] = cmd;", "FillAll(all);",
        "cmd.Execute;"],
    ["", CMD, "Var all = MakeArray(cmd);", "FillAll(all);", "cmd.Execute;"],
    ["", CMD, OPEN, "Var all = TArray();", "all[0] = rs;", "FillAll(all);",
        "rs.MoveNext;"],
    /* В ветках это имя значит разное. */
    ["", CMD, "Var c;", "if (flag)", "c = cmd;", "else",
        'c = RsdCommand("select 1 from dual");', "end;", add("a", "c"),
        add("b", "c"), "cmd.Execute;"],
    ["", CMD, 'Var two = RsdCommand("select 1 from dual"), c;', "if (flag)",
        "c = cmd;", "else", "c = two;", "end;", add("a", "c"), "two.Execute;"],
    ["", CMD, "FillIt(cmd);", "cmd.Execute;"],
    ["", CMD, OPEN, "FillIt(rs);", "rs.MoveNext;"],
    /* Параметры чужая процедура добавить может, а текст не меняет. */
    ["syntax:3", 'Var cmd = RsdCommand("select 1, from dual");',
        "FillIt(cmd);", "cmd.Execute;"]
]));

test("команду и массив готовят до цикла, а выполняют в нём", () => checkAll([
    ["missing:5", CMD, A, "while (id)", "cmd.Value(0) = id;", "cmd.Execute;",
        "id = id - 1;", "end;"],
    ["", CMD, A, B, "while (id)", "cmd.Value(0) = id;", "cmd.Execute;",
        "id = id - 1;", "end;"],
    ["", CMD, "while (id)", "cmd.AddParam(id, RSDBP_IN, 1);", "id = id - 1;",
        "end;", "cmd.Execute;"],
    ["missing:3", 'Var p = MakeArray(SqlParam("a", 1));', "while (id)",
        'ExecSql("select :a, :b from dual", p);', "id = id - 1;", "end;"],
    ["", 'Var p = MakeArray(SqlParam("a", 1));', "while (id)", "Fill(p);",
        'ExecSql("select :a, :b from dual", p);', "id = id - 1;", "end;"],
    ["", 'Var p = MakeArray(SqlParam("a", 1));', "while (id)",
        'p[p.Size] = SqlParam("b", 1);',
        'ExecSql("select :a, :b from dual", p);', "id = id - 1;", "end;"]
]));

test("тысячи наборов по одной команде — за линейное время", () => {
    for (const line of [
        "x = RsdRecordset(cmd);",
        "cmd = RsdCommand(sql); x = RsdRecordset(cmd);",
        "if (x) return 1; end; x = RsdRecordset(cmd);"
    ]) {
        const tokensOf = new Map([1000, 4000].map(count => [
            count,
            syntaxTokens(lexRsl(
                'Macro R(x)\nVar sql = "select 1 from dual";\n' +
                    "Var cmd = RsdCommand(sql);\n" +
                    (line + "\n").repeat(count) + "End;"
            ).tokens)
        ]));

        assertLinearGrowth(assert, count => {
            const scan = createSqlCallScan(tokensOf.get(count));

            while (scan.step());

            assert.strictEqual(
                new Set(scan.calls.map(({ token }) => token.start)).size, count
            );
        }, 1000, 4000, line);
    }
});

const LIST = ["Var p = TArray(), copy;", 'p[0] = SqlParam("a", 1);'];
const MORE = 'p[p.Size] = SqlParam("b", 2);';
const SEND = 'ExecSql("select :a, :b from dual", copy);';

test("массив под двумя именами меняют под любым из них", () => checkAll([
    ["missing:4", ...LIST, "copy = p;", SEND],
    ["", ...LIST, "copy = p;", MORE, SEND],
    ["", ...LIST, "copy = p;", "Fill(p);", SEND],
    ["", ...LIST, "copy = p;", "if (flag)", MORE, "end;", SEND],
    ["", ...LIST, "copy = p;", "Var third = p;", 'third[1] = 1;', SEND],
    ["", ...LIST, "while (flag)", "if (id)", SEND, "end;", MORE,
        "copy = p;", "end;"]
]));

const LOST = 'Var rs = RsdRecordset("select a, from dual");';

test("об ошибке в тексте говорят, только если запрос уйдёт", () => checkAll([
    ["", LOST],
    ["", LOST, "rs.Close();"],
    ["", LOST, "rs = null;"],
    ["", LOST, "if (false)", "rs.Open();", "end;"],
    ["", 'Var cmd = RsdCommand("select a, from dual");', OPEN],
    ["", 'Var rs = RsdRecordset("delete from doc_dbt");'],
    ["without-where:1", 'Var rs = RsdRecordset("delete from doc_dbt");',
        "rs.Open();"],
    ["syntax:1", LOST, "rs.Open();"],
    ["syntax:1", LOST, "if (flag)", "Return 0;", "end;", "rs.Open();"],
    /* Прочесть могут и там, где этого не видно. */
    ["syntax:1", LOST, "Return rs;"],
    ["syntax:1", LOST, "Show(rs);"],
    ["syntax:1", LOST, "Println(rs(0));"],
    ["syntax:1", LOST, "id.rs = rs;"],
    ["syntax:1", 'id.rs = RsdRecordset("select a, from dual");'],
    ["syntax:1", LOST, "for (Var row, rs)", "Println(row);", "end;"],
    ["syntax:2", 'Var cmd = RsdCommand("select a, from dual");', OPEN,
        "Return cmd;"],
    ["syntax:1", LOST, "Macro In()", "rs.Open();", "End;", "In();"],
    ["syntax:1", LOST, "OnError(e)", "rs.MoveNext();"],
    ["syntax:1", LOST.replace(";", ", found = rs.MoveNext;")]
]));
