"use strict";

/**
 * Ответы инструментов Claude: страницы, пометки мест, скрытие номеров.
 *
 * Длинный ответ раньше обрезался без продолжения, и вопрос повторяли по
 * каталогам; место записи в переменную и колонку в запросах искали своими
 * скриптами. А номер счёта в ответе обрывал всю переписку: шлюз такой запрос
 * не пропускает.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const { RslMcpTools } = require("../server/out/cli/mcpTools");
const { plan: test, runPlanned } = require("./helpers/suite");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-answers-"));
const IIN = "990101" + "300123";
const IBAN = "KZ12" + "345K" + "ZT00" + "1234" + "5678";

process.env.RSL_PLUS_INDEX_DIR =
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-answers-index-"));

function write(name, lines) {
    fs.writeFileSync(path.join(ROOT, name), lines.join("\r\n") + "\r\n");
}

write("rsl-plus.json", ["{}"]);
write("log.mac", [
    "var olog, list;",
    "Macro Save(text)",
    "End;",
    "Macro Work()",
    "  olog = 1;",
    "  if (olog == 1) Save(olog); end;",
    "  list[0] = 2;",
    "  Save(@olog);",
    "  olog.x = 3;",
    "End;",
    "Class Box(id)",
    "  Macro Open()",
    "  End;",
    "End;"
]);
write("sql.mac", [
    "Macro Read()",
    '  var sql = "select t_name from dparty_dbt ";',
    '  sql = sql + "where t_kind = 1";',
    "  ExecSqlSelect(sql);",
    '  sql = "select t_code from dparty_dbt";',
    "  ExecSqlSelect(sql);",
    '  ExecSql("update dparty_dbt set t_kindred = 1 where t_id = 2");',
    "End;"
]);
write("many.mac", ["import log;", "Macro Many()",
    ...Array.from({ length: 300 }, (_, at) =>
        `  Save("${at} ${"x".repeat(90)}");`),
    "End;"
]);
write("numbers.mac", [
    "Macro Pay()",
    `  if (iin == "${IIN}") return "${IBAN}"; end;`,
    '  return "12345";',
    "End;"
]);

const tools = new RslMcpTools(ROOT);

test("длинный ответ делится на страницы без потерь", async () => {
    const all = new Set();
    let page = 1;
    let answer;

    do {
        answer = await tools.call("rsl_usages", { name: "Save", page });
        assert.ok(answer.length < 17000, String(answer.length));
        [...answer.matchAll(/many\.mac:(\d+)/gu)]
            .forEach(([, line]) => all.add(line));
        page++;
    } while (answer.includes("дальше — page: " + page));

    assert.ok(page > 2);
    assert.strictEqual(all.size, 300);
    await assert.rejects(
        tools.call("rsl_usages", { name: "Save", page }), /страниц в ответе/u
    );
});

test("найденный текст: код, строка или комментарий; страницы", async () => {
    const first = await tools.call("rsl_find", { text: "xxx" });
    const second = await tools.call("rsl_find", { text: "xxx", page: 2 });

    assert.match(first, /показаны 1–40;/u);
    assert.match(first, /many\.mac:3 {2}строка {2}/u);
    assert.match(second, /показаны 41–80;/u);
    assert.match(second, /many\.mac:43 /u);
    assert.doesNotMatch(second, /many\.mac:42 /u);
    assert.match(await tools.call("rsl_find", { text: "olog" }),
        /log\.mac:5 {2}код {2}olog = 1;/u);
});

test("у переменной видно, где в неё пишут", async () => {
    const answer = await tools.call("rsl_usages", { name: "olog" });

    assert.match(answer, /пишут в неё мест: 2,/u);
    assert.match(answer, /log\.mac:5 {2}запись {2}olog = 1;/u);
    assert.match(answer, /log\.mac:8 {2}запись {2}Save\(@olog\);/u);
    assert.match(answer, /log\.mac:9 {2}olog\.x = 3;/u);
    assert.match(await tools.call("rsl_usages", { name: "list" }),
        /log\.mac:7 {2}запись {2}list\[0\] = 2;/u);
});

test("таблица и колонка в её запросах", async () => {
    const all = await tools.call("rsl_find", { table: "dparty_dbt" });
    const kind = await tools.call("rsl_find", {
        table: "dparty_dbt", text: "t_kind"
    });

    assert.match(all, /меняют мест 1 в файлах: 1; читают 2 /u);
    /* Колонка стоит в дописанном куске; t_kindred — другая. */
    assert.match(kind, /меняют мест 0; читают 1 /u);
    assert.match(kind, /sql\.mac:2 /u);
});

test("rsl_file показывает и класс", async () => {
    const answer = await tools.call("rsl_file", { file: "log.mac", macro: "Box" });

    assert.match(answer, /11\tClass Box\(id\)[^]*14\tEnd;/u);
});

test("номера счетов, ИИН и БИН скрываются по настройке", async () => {
    const ask = () => tools.call("rsl_file", { file: "numbers.mac" });

    assert.ok((await ask()).includes(IIN), "по умолчанию текст не меняется");

    write("rsl-plus.json", ['{ "answers": { "hideAccountNumbers": true } }']);

    const answer = await ask();

    assert.ok(!answer.includes(IIN) && !answer.includes(IBAN), "номер в ответе");
    assert.match(answer, /iin == "\[номер скрыт\]"\) return "\[номер скрыт\]"/u);
    assert.match(answer, /"12345"/u);

    const printed = execFileSync(process.execPath, [
        path.join(__dirname, "..", "bin", "rsl-plus.js"),
        "text", "iin ==", "--context", ROOT
    ], { encoding: "utf8" });

    assert.match(printed, /\[номер скрыт\]/u);
    assert.ok(!printed.includes(IIN));

    /* Номер на краю укороченной строки и в отказе: ни целиком, ни частью. */
    const parts = [IIN.slice(0, 6), IBAN.replace(/ /gu, "").slice(0, 9)];
    const isClean = text => parts.every(part =>
        !text.replace(/ /gu, "").includes(part));

    for (let gap = 130; gap < 162; gap++) {
        write("edge.mac", [
            "// edge " + "x ".repeat(gap / 2) + (gap % 2 ? "y " : "") + IBAN,
            "// edge " + "x ".repeat(gap / 2) + (gap % 2 ? "y " : "") + IIN
        ]);

        const cut = await tools.call("rsl_find", { text: "edge" });

        assert.match(cut, /edge\.mac:2/u);
        assert.ok(isClean(cut), cut);

        /* Похожие строки в отказе на правку; значение переменной в outline. */
        await assert.rejects(
            tools.call("rsl_edit", {
                file: "edge.mac", old: "// edge  none", new: "x"
            }),
            error => /Похожие строки/u.test(error.message) &&
                isClean(error.message)
        );
        write("value.mac", [
            'const LONG = "' + "x ".repeat((gap - 50) / 2) +
                (gap % 2 ? "y " : "") + IIN + " " + "z ".repeat(30) + '";'
        ]);

        const outline = await tools.call("rsl_file", {
            file: "value.mac", view: "outline"
        });

        assert.match(outline, /LONG/u);
        assert.ok(isClean(outline), outline);
    }

    fs.rmSync(path.join(ROOT, "value.mac"));

    fs.rmSync(path.join(ROOT, "edge.mac"));
    await assert.rejects(
        tools.call("rsl_file", { file: IIN + ".mac" }),
        error => isClean(error.message) && /номер скрыт/u.test(error.message)
    );

    /* Увиденный текст назад в файл не годится: он стёр бы номер. */
    const before = fs.readFileSync(path.join(ROOT, "numbers.mac"));

    await assert.rejects(tools.call("rsl_edit", {
        file: "numbers.mac", old: 'return "[номер скрыт]"', new: "return 1"
    }), /настоящий номер/u);
    assert.ok(before.equals(fs.readFileSync(path.join(ROOT, "numbers.mac"))));
});

test("опечатка в настройке скрытия названа", () => {
    const {
        parseRslProjectSettings
    } = require("../server/out/config/projectSettingsFile");

    assert.match(
        parseRslProjectSettings('{ "answers": { "hideNumbers": true } }',
            "rsl-plus.json", ROOT).problems.join(), /hideAccountNumbers/u
    );
});

runPlanned();
