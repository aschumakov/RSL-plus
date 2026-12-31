"use strict";

/**
 * Вопросы к проекту одним запросом: `Класс.Метод`, кто запускает файл, что в
 * нём не используется, кто меняет таблицу.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { plan: test, runPlanned } = require("./helpers/suite");
const { temporaryDirectory } = require("./helpers/temp");

const ROOT = temporaryDirectory("rsl-queries-");
const PROJECT = path.join(ROOT, "project");

process.env.RSL_PLUS_INDEX_DIR = path.join(ROOT, "index");

const { RslMcpTools } = require("../server/out/cli/mcpTools");
const { runRslQuery } = require("../server/out/cli/queryCommands");
const { lexRsl, syntaxTokens } = require("../server/out/parsing/lexer");
const {
    findRslTableUses, rslTableNames
} = require("../server/out/analysis/sql/sqlTables");

const write = (name, ...lines) => {
    fs.mkdirSync(path.dirname(path.join(PROJECT, name)), { recursive: true });
    fs.writeFileSync(path.join(PROJECT, name), lines.join("\r\n") + "\r\n");
};

write("lib.mac",
    "Class Outer()",
    "  Class Inner()",
    "    Macro Check(iin)",
    "      return iin;",
    "    End;",
    "  End;",
    "  Macro Save()",
    "  End;",
    "End;",
    "Class Other()",
    "  Macro Save()",
    "  End;",
    "End;",
    "Macro Used()",
    "End;",
    "Macro Lonely(a, b)",
    "End;",
    "Macro ByText()",
    "End;",
    "Private Macro Own()",
    "End;"
);
write("part.mac", "Macro Part()", "  Used();", "End;");
write("main.mac",
    "Import lib, part;",
    "Macro Main()",
    "  var o = Outer(), x = Other();",
    "  o.Save();",
    '  println("ByText");',
    "End;"
);
write("menu/start.mac",
    "Macro Start()",
    '  ExecMacroFile("part", "Part");',
    '  ExecMacroFile ("PART.MAC");',
    "End;"
);
write("lost.mac", "Macro Lost()", "  Used();", "End;");
write("bare/single.mac", "Macro Single()", "  Return 1;", "End;");
write("bare/caller.mac", "Macro Bare()", "  Return Single;", "End;");
write("bare/start.mac", "Import single, caller;");
write("same/cls.mac",
    "Class One()", "  Macro Store()", "  End;", "  Macro Go()", "    Store();",
    "  End;", "End;", "Class Two()", "  Macro Store()", "  End;", "End;"
);
write("sql/change.mac",
    "File acc (accblnc) write;",
    "Macro Change()",
    '  ExecSql("update daccblnc_dbt set t_a = 1");',
    '  var sql = "insert " + "into ";',
    '  sql = sql + "daccblnc_dbt values (1)";',
    '  // delete from daccblnc_dbt',
    "End;"
);
write("sql/read.mac",
    "Macro Read()",
    '  ExecSqlSelect("select a.t_x from dparty_dbt p, daccblnc_dbt a where 1 = 1");',
    "End;"
);

const tools = new RslMcpTools(PROJECT);
const ask = async (name, args) => { const r = await tools.call(name, args); if (process.env.SHOW) console.log(r); return r; };

test("граф ссылок построен", async () => {
    const errors = [];
    const code = await runRslQuery(
        "index", ["build", "--context", PROJECT], PROJECT,
        { stdout: () => undefined, stderr: line => errors.push(line) }
    );

    assert.strictEqual(code, 0, errors.join("\n"));
});

test("Класс.Метод и метод вложенного класса", async () => {
    const save = await ask("rsl_find", { name: "other.save" });

    assert.match(save, /^# other\.save: объявлений 1;/u);
    assert.match(save, /^lib\.mac:11 {2}macro Other\.Save\(\)/mu);

    for (const name of ["Inner.Check", "Outer.Inner.Check", "Check"]) {
        assert.match(
            await ask("rsl_find", { name, body: false }),
            /^lib\.mac:3 {2}macro Outer\.Inner\.Check\(iin\)$/mu, name
        );
    }

    assert.match(
        await ask("rsl_usages", { name: "Outer.Save" }),
        /использований 1 [^]*main\.mac:4/u
    );
});

test("вызов без своего Import: имя даёт подключающий файл", async () => {
    const used = await ask("rsl_usages", { name: "Used" });

    assert.match(used, /использований 1 в файлах: 1/u);
    assert.match(used, /^part\.mac:2 {2}Used\(\);/mu);
    /* У lost.mac такого файла нет: приписать нельзя, но и молчать тоже. */
    assert.match(used, /не учтены вызовы Used [^\n]*мест 1, файлов 1 — lost\.mac:2/u);
    assert.match(
        await ask("rsl_usages", { name: "Used", impact: true }),
        /\[1\] part\.mac: 2 Part/u
    );
});

test("метод у объекта неизвестного типа: сказано, где ещё есть имя", async () => {
    for (const impact of [false, true]) {
        const answer = await ask("rsl_usages", { name: "Other.Save", impact });

        assert.match(answer, /имя Save есть ещё в файлах: 1 — main\.mac/iu);
    }
});

test("кто запускает файл через ExecMacroFile", async () => {
    const answer = await ask("rsl_usages", { name: "part.mac" });

    assert.match(answer, /импортируют файлов 1; запускают через ExecMacroFile: мест 2/u);
    assert.match(answer, /^menu\/start\.mac:2 {2}ExecMacroFile\("part", "Part"\);$/mu);
    assert.match(answer, /^menu\/start\.mac:3 /mu);
});

test("что в файле не используется", async () => {
    const answer = await ask("rsl_file", { file: "lib.mac", view: "unused" });
    const names = answer.split("\n").filter(line => !line.startsWith("#"));

    assert.deepStrictEqual(names, [
        "lib.mac:16  macro Lonely(a, b)",
        "lib.mac:20  private macro Own()",
        "lib.mac:2  class Outer.Inner()",
        "lib.mac:3  macro Outer.Inner.Check(iin)",
        "lib.mac:11  macro Other.Save()  — вызовов не найдено, имя есть ещё в файлах: 1",
        "lib.mac:18  macro ByText()  — вызовов не найдено, имя есть ещё в файлах: 1"
    ].sort((left, right) => names.indexOf(left) - names.indexOf(right)));
});

test("вызов без скобок из файла без своего Import", async () => {
    assert.match(
        await ask("rsl_usages", { name: "Single" }),
        /использований 1 [^]*^bare\/caller\.mac:2 {2}Return Single;/mu
    );
});

test("одноимённый метод другого класса — не вызов", async () => {
    const answer = await ask("rsl_file", { file: "same/cls.mac", view: "unused" });

    assert.match(answer, /^same\/cls\.mac:9 {2}macro Two\.Store\(\)/mu);
    assert.doesNotMatch(answer, /One\.Store/u);
});

test("кто меняет и кто читает таблицу", async () => {
    for (const table of ["daccblnc_dbt", "accblnc", "ACCBLNC.DBT"]) {
        const answer = await ask("rsl_find", { table });

        assert.match(answer, /меняют мест 3 в файлах: 1; читают 1 в файлах: 1;/u, table);
        assert.match(answer, /^sql\/change\.mac:1 {2}файл RSL, на запись/mu);
        assert.match(answer, /^sql\/change\.mac:3 {2}update .*\/\/ в Change$/mu);
        assert.match(answer, /^sql\/change\.mac:5 {2}insert /mu);
        assert.match(answer, /^sql\/read\.mac:2 {2}read /mu);
    }

    assert.match(
        await ask("rsl_find", { table: "daccblnc_dbt", folder: "sql/read.mac" }),
        /в файле sql\/read\.mac: меняют мест 0; читают 1 /u
    );
});

test("таблица: длинный запрос по кускам, имена в кавычках, эмодзи", () => {
    const actions = (text, table) => findRslTableUses(
        syntaxTokens(lexRsl(text).tokens), rslTableNames(table)
    ).map(item => item.action + ":" + item.line);
    const long = "x".repeat(9000);

    for (const [text, table, expected] of [
        /* Строка или комментарий длиннее любого запаса не теряются. */
        [`s = "select '${long}";\ns = s + " update dparty_dbt '";\n` +
            's = s + " from dparty_dbt";', "dparty_dbt", ["read:2"]],
        [`s = "select /* ${long}";\ns = s + " update dparty_dbt */";\n` +
            's = s + " 1 from dparty_dbt";', "dparty_dbt", ["read:2"]],
        [`s = "select 1 -- ${long}";\ns = s + " from dparty_dbt";`,
            "dparty_dbt", []],
        /* Другое имя — другая таблица. */
        ['x("select 1 from \\"D-PARTY\\"");', "D_PARTY", []],
        ['x("select 1 from \\"D PARTY\\"");', "D_PARTY", []],
        ['x("select 1 from \\"D-PARTY\\"");', "D-PARTY", ["read:0"]],
        ['x("select d-party from t");', "D-PARTY", []],
        /* Имя, совпавшее со словом SQL, — таблица только в кавычках. */
        ['x("update \\"ORDER\\" set a = 1 order by b");', "ORDER", ["update:0"]],
        ['x("select 1 from \\"FROM\\"");', "FROM", ["read:0"]],
        ['x("delete from \\"BANK\\".\\"UPDATE\\"");', "UPDATE", ["delete:0"]],
        ['x("select 1 from \\"UPDATE\\", dparty_dbt");', "dparty_dbt", ["read:0"]],
        ['x("select 1 from \\"DPARTY_DBT\\".t");', "dparty_dbt", []],
        ['x("select \'🙂🙂\' a from dparty_dbt");', "dparty_dbt", ["read:0"]]
    ]) {
        assert.deepStrictEqual(actions(text, table), expected,
            text.replace(long, "…"));
    }
});

test("действие с таблицей видно по словам перед ней", () => {
    const actions = text => findRslTableUses(
        syntaxTokens(lexRsl(text).tokens), rslTableNames("dparty_dbt")
    ).map(item => item.action + ":" + item.line);

    for (const [text, expected] of [
        ['x("delete dparty_dbt where 1 = 1");', ["delete:0"]],
        ['x("DELETE FROM rsuser.dparty_dbt");', ["delete:0"]],
        ['x("merge into dparty_dbt d using dparty_dbt s");', ["merge:0", "read:0"]],
        ['x("insert into duser_dbt select * from dparty_dbt");', ["read:0"]],
        ['x("update /* + */ dparty_dbt set t = 1");', ["update:0"]],
        ['x("truncate table dparty_dbt");', ["truncate:0"]],
        ['x("select 1 from " + a + ", dparty_dbt p");', ["read:0"]],
        ['x("select dparty_dbt.t_name from dparty_dbt");', ["read:0"]],
        ['x("from dparty_dbt_old, my_dparty_dbt");', []],
        ['x("select 1 \\\nfrom dparty_dbt");', ["read:1"]],
        ['println("dparty_dbt");', ["mention:0"]],
        ['f = TBFile("party.dbt", "W");', ["file write:0"]],
        ['f = TBFile("party", "R");', ["file:0"]],
        ['file p ("party.dbt") key 0 write;', ["file write:0"]],
        ["file p (party) key 0;\nwrite(p);", ["file:0"]],
        ["record p (party);", []],
        /* Слова в строках и комментариях запроса — не действие. */
        ['x("select a from t /* update */, dparty_dbt");', ["read:0"]],
        ["x(\"select 'delete', a from dparty_dbt\");", ["read:0"]],
        ['x("select a -- update\\n from dparty_dbt");', ["read:0"]],
        /* Имя в кавычках и схема через пробелы. */
        ['x("update \\"BANK\\".\\"DPARTY_DBT\\" set a = 1");', ["update:0"]],
        ['x("update bank . dparty_dbt set a = 1");', ["update:0"]],
        /* SQL в квадратных скобках — тоже запрос. */
        ["q = [update dparty_dbt set a = 1];", ["update:0"]],
        /* Начало запроса в другой процедуре — не этот запрос. */
        ['Macro A()\n  sql = "update ";\nEnd;\nMacro B(sql)\n' +
            '  sql = sql + "dparty_dbt";\nEnd;', ["mention:4"]],
        /* Вложенная процедура не портит текст внешней. */
        ['Macro A()\n  sql = "select 1 from ";\n  Macro B()\n' +
            '    If (a) sql = "update "; End;\n  End;\n' +
            '  sql = sql + "dparty_dbt";\nEnd;', ["read:5"]],
        /* Текст заменили неизвестным: прежнее начало к нему не относится. */
        ['sql = "update ";\nsql = GetStart("x");\n' +
            'sql = sql + "dparty_dbt";', ["mention:2"]],
        /* Собранного много: где бы его ни обрезали, кавычки не собьются. */
        ...[0, 1, 2, 3, 4, 5].map(shift => [
            `sql = "select ${"a".repeat(shift)} from t ";\n` +
                "sql = sql + \"and b = 'x' \";\n".repeat(400) +
                'sql = sql + "and c in (select 1 from dparty_dbt)";',
            ["read:401"]
        ]),
        ['sql = "select 1 -- from ";\nsql = sql + "dparty_dbt\\n";\n' +
            'sql = sql + "from dparty_dbt";', ["read:2"]],
        /* Имя схемы начинается как команда. */
        ...["update_log", "updates", "update2", "delete_archive", "deleteX",
            "intobank", "insert$", "merge_into", "truncate_table", "from_x",
            "Bank", '\\"UPDATE\\"'
        ].map(schema => [
            `x("select 1 from ${schema}.dparty_dbt");`, ["read:0"]
        ]),
        ['x("delete fromage.dparty_dbt");', ["delete:0"]],
        /* Между словом и кавычкой пробела может не быть. */
        ...[
            ["select 1 from", "read"], ["select 1 from a join", "read"],
            ["insert into", "insert"], ["merge into", "merge"],
            ["update", "update"], ["delete", "delete"],
            ["delete from", "delete"], ["truncate table", "truncate"]
        ].flatMap(([words, action]) => ["", '\\"BANK\\".'].map(schema => [
            `x("${words}${schema}\\"DPARTY_DBT\\"");`, [action + ":0"]
        ])),
        ['x("select 1 from \\"A\\"join dparty_dbt on 1 = 1");', ["read:0"]],
        /* Имя, разрезанное склейкой. */
        ['x("select 1 from dparty" + "_dbt");', ["read:0"]],
        ['x("update ba" + "nk.dpa" +\n "rty_dbt set a = 1");', ["update:0"]],
        ['x("update " +\n "bank" + ".dparty_dbt");', ["update:1"]],
        ['x("select 1 from \\"DPARTY" + "_DBT\\"");', ["read:0"]],
        ['s = "select 1 from dparty";\ns = s + "_dbt t";', ["read:1"]],
        ['x("select 1 from dparty_dbt" + "_old");', []],
        ['x("select 1 from my" + "dparty_dbt");', []],
        ['x("select 1 from dparty_dbt" + ".t");', []],
        ['x("select 1 from dparty_dbt" + tail);', ["read:0"]],
        ['s = "select 1 from dparty_dbt";\ns = s + " where a = 1";', ["read:0"]],
        /* За именем или скобкой стоит псевдоним. */
        ['x("select 1 from other dparty_dbt");', ["mention:0"]],
        ['x("select 1 from bank.other dparty_dbt");', ["mention:0"]],
        ['x("select 1 from (select 1 from b) dparty_dbt");', ["mention:0"]],
        ['x("select 1 from other o, dparty_dbt");', ["read:0"]],
        ['x("select 1 from (dparty_dbt a join b on 1 = 1)");', ["read:0"]],
        ['x("select 1 from " + a + " dparty_dbt");', ["read:0"]],
        /* Псевдоним в кавычках — не команда. */
        ['x("select 1 as \\"update dparty_dbt\\" from dual");', []],
        ['x("select 1 as \\"update\\" , dparty_dbt");', ["mention:0"]]
    ]) {
        assert.deepStrictEqual(actions(text), expected, text);
    }
});

runPlanned();
