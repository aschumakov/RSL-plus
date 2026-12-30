"use strict";

/**
 * Отчёт о качестве кода: расчёт, советы, текст и страница.
 *
 * Половина случаев — про молчание. Совет, который не к месту, учит не читать
 * и остальные, а отчёт открывают ради нескольких строк, с которых начать.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

const { createOpenModuleModel } = require("../server/out/moduleModel");
const {
    buildRslQualityReport
} = require("../server/out/quality/qualityReport");
const {
    DEFAULT_QUALITY_SETTINGS
} = require("../server/out/quality/qualityTypes");
const {
    findRepeatedCode
} = require("../server/out/quality/repeatedCode");
const {
    describeRslQuality,
    formatRslQualityText,
    reportSource
} = require("../server/out/quality/qualityText");
const { fingerprintFindings } = require("../server/out/quality/fingerprint");
const { buildRslDiagnostics } = require("../server/out/diagnostics");
const {
    extractMacroRefactor
} = require("../server/out/features/codeActions/extractMacro");
const {
    measureQuality,
    renderQualityHtml
} = require("../client/out/qualityHtml");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { createCompletionRegistry } = require("./completion-harness");
const { test } = require("./helpers/suite");

/** Отчёт по тексту; «|» отмечает курсор, settings меняет пороги. */
function analyze(marked, settings = {}, request = {}) {
    const offset = marked.indexOf("|");
    const source = marked.replace("|", "");
    const module = createOpenModuleModel(source);

    module.uri = "file:///d%3A/project/sample.mac";

    return buildRslQualityReport(module, {
        offset: offset < 0 ? undefined : offset,
        settings: { ...DEFAULT_QUALITY_SETTINGS, ...settings },
        ...request
    });
}

const of = (report, rule) =>
    report.findings.filter(item => item.rule === rule);
const lines = (count, text) =>
    Array.from({ length: count }, (_, at) => text(at)).join("\n");

async function main() {
    await test("сложность растёт с глубиной, а цепочка AND стоит единицу",
        async () => {
            const report = await analyze(`Macro Nested(a, b, c, d)
  if (a)
    if (b)
      if (c)
        if (d)
          Process();
        end;
      end;
    end;
  end;
end;
Macro Flat(a, b, c, d)
  if (not a) return; end;
  if (not b) return; end;
  if (not c) return; end;
  if (not d) return; end;
  Process();
end;
Macro Logic(a, b, c)
  if (a and b and c) x(); elif (a or b) y(); else z(); end;
end;`);

            assert.deepStrictEqual(
                report.units.map(unit =>
                    [unit.name, unit.complexity, unit.nesting]),
                [["Nested", 10, 4], ["Flat", 4, 1], ["Logic", 5, 1]]
            );
            assert.deepStrictEqual(report.findings, []);
        });

    await test("вложенный макрос и методы меряются отдельно", async () => {
        const report = await analyze(`Class Doc(id)
  Macro Save(a)
    Macro Inner() while (x) y(); end; end;
    if (a) b(); end;
  end;
end;`);

        assert.deepStrictEqual(
            report.units.map(unit => [unit.name, unit.complexity]),
            [["Doc.Save", 1], ["Doc.Save.Inner", 1]]
        );
    });

    await test("пустые строки, комментарии и текст SQL в длину не входят",
        async () => {
            const report = await analyze(`Macro Load()
  // пояснение

  sql = "select t_id " +
        "  from payments " +
        " where t_id = 1";
  /* ещё
     одно */
  return sql;
end;`);
            const [unit] = report.units;

            assert.strictEqual(unit.codeLines, 4);
            assert.strictEqual(unit.sqlLines, 2);
        });

    await test("длинный простой макрос — только про длину", async () => {
        const report = await analyze(
            "Macro Long()\n" + lines(30, at => `  a${at} = ${at};`) +
                "\nend;",
            { maxLines: 20 }
        );

        assert.deepStrictEqual(
            report.findings.map(item => [item.rule, item.level]),
            [["length", "medium"]]
        );
    });

    await test("блок, который можно вынести, назван вместе с выигрышем",
        async () => {
            const report = await analyze(`Macro Big(a, b)
  var total = 0;
  if (a)
    if (b)
      while (a)
        total = total + b;
      end;
    end;
  end;
  if (b and a)
    while (b)
      if (a)
        total = total - 1;
      end;
    end;
  end;
  return total;
end;`, { maxComplexity: 5 });
            const [finding] = of(report, "complexity");

            assert.strictEqual(finding.message, "Сложность 13 при пороге 5");
            assert.strictEqual(finding.extract.start.line, 2);
            assert.match(finding.details[0].text,
                /^сложность 13 → 7, у новой процедуры 6, передать /u);
            assert.match(finding.details[0].text, /вернуть total$/u);
        });

    await test("прогноз сбывается: вынесенный блок меряется отдельно",
        async () => {
            const source = `Macro Big(a, b)
  var total = 0;
  while (a)
    if (b)
      while (a and b)
        if (a > 1)
          total = total + b;
        else
          total = 0;
        end;
      end;
    end;
    if (b > 2)
      if (a)
        total = 5;
      end;
    end;
  end;
  return total;
end;
`;
            const module = createOpenModuleModel(source);
            const { details: [detail] } = of(
                await analyze(source, { maxComplexity: 5 }), "complexity"
            )[0];
            const [, before, rest, alone] =
                /^сложность (\d+) → (\d+), у новой процедуры (\d+)/u
                    .exec(detail.text).map(Number);
            const at = position =>
                module.lex.lineStarts[position.line] + position.character;
            const { changes } = extractMacroRefactor.resolve({
                module,
                start: at(detail.range.start),
                end: at(detail.range.end),
                options: {}
            });
            const text = Object.values(changes)[0]
                .sort((left, right) => at(right.range.start) -
                    at(left.range.start))
                .reduce((result, edit) =>
                    result.slice(0, at(edit.range.start)) + edit.newText +
                    result.slice(at(edit.range.end)), source);
            const { units } = await analyze(text);

            assert.strictEqual(before, 17);
            assert.deepStrictEqual(
                units.map(unit => unit.complexity),
                [rest, alone]
            );
            assert.ok(Math.max(rest, alone) < before);
        });

    await test("блок со всей сложностью макроса вынести не советуем",
        async () => {
            const report = await analyze(`Macro Big(a, b)
  if (a)
    x();
    if (b)
      y();
    end;
    if (a > b)
      z();
    end;
    if (a > 2)
      z();
    end;
  end;
end;`, { maxComplexity: 5 });
            const [finding] = of(report, "complexity");

            assert.strictEqual(finding.extract, undefined);
        });

    await test("вынести нельзя — назван самый сложный блок без кнопки",
        async () => {
            const report = await analyze(`Macro Big(a, b)
  if (a)
    x();
    while (b)
      if (a) return 1; end;
      if (b) return 2; end;
    end;
  end;
end;`, { maxComplexity: 5 });
            const [finding] = of(report, "complexity");

            assert.strictEqual(finding.extract, undefined);
            assert.match(finding.details[0].text, /^сложность \d+: /u);
        });

    await test("ранний выход советуем, только если после IF ничего нет",
        async () => {
            const nested = tail => `Macro Run(a, b)
  if (a)
    if (b)
      if (a) x(); end;
    end;
  end;${tail}
end;`;
            const advice = async tail =>
                of(await analyze(nested(tail), { maxNesting: 2 }), "nesting")[0]
                    .advice;

            assert.match(await advice(""), /ранним выходом.*меньше на 3/u);
            assert.match(await advice("\nOnError\n  y();"), /ранним выходом/u);
            assert.doesNotMatch(await advice("\n  Finish();"), /выход/u);

            /* Глубокое место — не в том IF, которым макрос кончается. */
            const elsewhere = await analyze(`Macro Run(a, b)
  while (a) while (b) if (a) x(); end; end; end;
  if (a) if (b) y(); end; end;
end;`, { maxNesting: 2 });

            assert.doesNotMatch(of(elsewhere, "nesting")[0].advice, /выход/u);

            /* Вне макроса RETURN пропустил бы и то, что ниже. */
            const outside = await analyze(
                "if (a)\n if (b)\n  if (c) x(); end;\n end;\nend;\nz();",
                { maxNesting: 2 }
            );

            assert.doesNotMatch(of(outside, "nesting")[0].advice, /выход/u);
        });

    await test("значение в кавычках SQL важнее числа без кавычек", async () => {
        const report = await analyze(`Macro Find(name, client)
  a = ExecSqlSelect("select t_id from users where t_name = '" + name + "'");
  b = ExecSqlSelect("select t_id from users where t_client = " + client);
end;`);

        assert.deepStrictEqual(
            of(report, "sql-value").map(item => [item.level, item.message]),
            [
                ["high", "В кавычки запроса вклеено: name"],
                ["low", "В запрос вклеено: client"]
            ]
        );
    });

    await test("запрос, собранный по частям, — одно замечание", async () => {
        const report = await analyze(`Macro Find(name, city)
  sql = "select t_id from users where t_name = '" + name;
  sql = sql + "' and t_city = '" + city + "'";
  return ExecSqlSelect(sql);
end;`);
        const [finding, ...rest] = of(report, "sql-value");

        assert.deepStrictEqual(rest, []);
        assert.strictEqual(
            finding.message,
            "В кавычки запроса вклеено: name, city"
        );
        assert.strictEqual(finding.details.length, 2);
    });

    await test("о том, что параметром не передать, молчим", async () => {
        const report = await analyze(`const LIMIT = 5;
Macro Quiet(table, sort, where, ids, value)
  a = "select t_id from " + table + " order by " + sort;
  b = "select t_id from users" + where;
  c = "select t_id from users where t_id in (" + ids + ")";
  d = "select t_id " + "from users where t_state = " + CF_CLOSED;
  e = "select t_id from users where t_state = " + LIMIT + " and t_a = " + 1;
  f = "select t_id from users where t_date = " + SqlDate(value);
  g = "select t_id from users where t_id = :id" + " and t_state = :state";
  MsgBox("select t_id from users where t_name = '" + value + "'");
end;`);

        assert.deepStrictEqual(of(report, "sql-value"), []);
    });

    await test("соседний макрос о переменной ничего не говорит", async () => {
        const find = `Macro Find(name: String)
  return ExecSqlSelect("select a from t where b = '" + name + "'");
End;
`;
        const levels = async source =>
            of(await analyze(source), "sql-value").map(item => item.level);

        for (const other of [
            "", "Macro Other(name: Integer)\n  return name;\nEnd;\n",
            "Macro Other()\n  Const name = \"abcd\";\n  return name;\nEnd;\n",
            /* Свой параметр закрывает одноимённую константу файла. */
            "Const name = \"abcd\";\n"
        ]) {
            assert.deepStrictEqual(await levels(other + find), ["high"], other);
        }

        const shared = find.replace("name: String", "");

        assert.deepStrictEqual(
            await levels("Const name = \"abcd\";\n" + shared), []
        );
        assert.deepStrictEqual(
            await levels("Var name: Integer;\n" + shared), ["low"]
        );
        assert.deepStrictEqual(await levels(
            "Class A()\n  Var name: Integer;\n" + shared + "End;\n"
        ), ["low"]);
    });

    await test("пароля нет нигде в отчёте", async () => {
        const value = "Qwerty987";
        const line = `"Provider=X;Password=${value}"`;
        const source = `Const pwd = "${value}";
Macro T(a)
  var password: string = "${value}";
  var dbPassword = ("${value}"), unused = "${value}";
  if (a == ${line}) b = 1; end;
  if (a == ${line}) b = 2; end;
  if (a == ${line}) b = 3; end;
  a.Password = "${value}"; ExecSql("select a from t where b = '" + a + "'");
End;
`.replace(`, unused = "${value}"`, ", unused = 1");
        const module = createOpenModuleModel(source);
        const problems = [2, 3, 4, 7].map(at => ({
            code: "unused-declaration",
            severity: 2,
            message: "Не используется",
            range: {
                start: { line: at, character: 2 },
                end: { line: at, character: 5 }
            }
        }));
        const report = await analyze(source, { maxComplexity: 1 }, { problems });

        assert.strictEqual(of(report, "constant").length, 1);

        for (const text of [
            JSON.stringify(report),
            formatRslQualityText(report, reportSource(module, report))
        ]) {
            assert.ok(text.includes("*".repeat(value.length)));
            assert.ok(!text.includes(value), text);
        }
    });

    await test("готовый вариант с SqlParam", async () => {
        const fix = async (...body) => {
            const report = await analyze(
                ["Macro T(id, name, day: Date)", ...body, "End;"].join("\n")
            );

            return of(report, "sql-value")
                .flatMap(item => item.fix || []).map(item => item.text);
        };

        assert.deepStrictEqual(await fix(
            "  return ExecSqlSelect(\"select a from t where b = '\" + name + \"' and c = \" + id);"
        ), [
            "return ExecSqlSelect(\"select a from t where b = :name and c = :id\", " +
                "MakeArray(SqlParam(\"name\", name), SqlParam(\"id\", id)));"
        ]);

        /* Имена разные, хотя значение одно; слово Oracle именем не станет. */
        assert.deepStrictEqual(await fix(
            "  var sql = \"update t set a = \" + rs.value(\"date\") + \", b = '\" + name +",
            "    \"' where c = '\" + name + \"'\";",
            "  ExecSql(sql, null, false);"
        ), [
            "var sql = \"update t set a = :p_date, b = :name where c = :name2\";\n" +
                "ExecSql(sql, MakeArray(SqlParam(\"p_date\", rs.value(\"date\")), " +
                "SqlParam(\"name\", name), SqlParam(\"name2\", name)), false);"
        ]);

        /* Значение уехало бы в MakeArray — после GetClause: порядок другой. */
        assert.deepStrictEqual(await fix(
            "  ExecSql(\"select x from t where b = '\" + GetVal() + \"'\" + GetClause());"
        ), []);
        /* GetClause может изменить и переменную файла, местную — нет. */
        assert.deepStrictEqual(await fix(
            "  ExecSql(\"select x from t where b = '\" + calls + \"'\" + GetClause());"
        ), []);
        assert.strictEqual((await fix(
            "  ExecSql(\"select x from t where b = '\" + name + \"'\" + GetClause());"
        )).length, 1);
        assert.deepStrictEqual(await fix(
            "  ExecSql(\"select x from t where b = '\" + name + \"'\" + GetClause(name));"
        ), [], "вызов меняет само значение");
        assert.strictEqual((await fix(
            "  ExecSql(\"select x \" + GetClause() + \" where b = '\" + GetVal() + \"'\");"
        )).length, 1, "вызов слева и так выполнялся раньше");

        /* В кавычках база получала строку: дата остаётся строкой. */
        assert.deepStrictEqual(await fix(
            "  ExecSql(\"delete from t where b < to_date('\" + day + \"', 'dd.mm.yyyy') and c = \" + String(id));"
        ), [
            "ExecSql(\"delete from t where b < to_date(:day, 'dd.mm.yyyy') and c = :id\", " +
                "MakeArray(SqlParam(\"day\", String(day)), SqlParam(\"id\", id)));"
        ]);

        for (const body of [
            /* Шаблон LIKE и DATE '…' — не целое значение. */
            ["  ExecSql(\"delete from t where b like '%\" + name + \"%'\");"],
            ["  ExecSql(\"delete from t where b = date '\" + name + \"'\");"],
            /* Параметры уже есть: важен их порядок. */
            ["  ExecSql(\"delete from t where a = :a and b = '\" + name + \"'\", MakeArray(SqlParam(\"a\", id)));"],
            ["  ExecSql(\"delete from t where a = '\" + name + \"'\", id);"],
            /* Текст собирают по частям или применяют дважды. */
            ["  var sql = \"delete from t where a = '\" + name + \"'\";", "  if (id) sql = sql + \" and b = 1\"; end;", "  ExecSql(sql);"],
            ["  var sql = \"delete from t where a = '\" + name + \"'\";", "  ExecSql(sql);", "  ExecSql(sql);"],
            ["  var sql = \"delete from t where a = '\" + name + \"'\";", "  name = 1;", "  ExecSql(sql);"],
            ["  ExecSql(\"begin update t set a = '\" + name + \"' where b = 1; end;\");"]
        ]) {
            assert.deepStrictEqual(await fix(...body), [], body.join("\n"));
        }

        /* Команда схемы параметров не принимает: и советовать нечего. */
        assert.deepStrictEqual(of(await analyze(`Macro T(name)
  var sql = "create or replace view v as select a from t ";
  sql = sql + " where b = '" + name + "'";
  ExecSql(sql);
  ExecSql("create view v as select a from t where b = '" + name + "'");
End;`), "sql-value"), []);
    });

    await test("окно внутри открытой транзакции", async () => {
        const waits = async source =>
            of(await analyze(source), "transaction-wait")
                .map(item => [item.level, item.range.start.line]);

        assert.deepStrictEqual(await waits(`Macro Ask()
  return ConfWin("Да?");
End;
Macro T(id)
  MsgBox("до");
  BeginTrans();
  if (id)
    MsgBox("внутри");
  end;
  CommitTrans();
  MsgBox("после");
End;
Macro U(id)
  BeginTrans();
  Ask();
  RollbackTrans();
  Ask();
End;`), [["medium", 7], ["low", 14]]);

        /* Свой Run окон не показывает, хотя встроенный — показывает. */
        assert.deepStrictEqual(await waits(`Macro Run(id)
  return id;
End;
Macro T(id)
  BeginTrans();
  Run(id);
  CommitTrans();
End;`), []);

        /* Транзакция могла закрыться: наверняка сказать нельзя. */
        assert.deepStrictEqual(await waits(`Macro T(id)
  BeginTrans();
  if (id) CommitTrans(); end;
  MsgBox("?");
  dlg.Run();
End;`), []);
    });

    await test("было и стало: видно только изменение", async () => {
        const source = `Macro Big(a)
  if (a)
    if (a > 1)
      x = 1;
    end;
  end;
End;`;
        const before = await analyze(source, {}, { problems: [] });
        const after = await analyze(
            source.replace("if (a > 1)", "if (true) y = 1; end; if (a > 1)"),
            {}, { problems: [] }
        );
        const page = (report, baseline) => renderQualityHtml(
            report, { nonce: "n", fileLink: false, baseline }
        );
        const metrics = measureQuality(before);

        assert.ok(!page(before).includes("Было и стало"));
        assert.ok(!page(before, metrics).includes("Было и стало"));

        const html = page(after, metrics);

        assert.ok(html.includes("Было и стало"));
        assert.match(html, /Наибольшая сложность макроса<\/th><td class="number">3<\/td><td class="number">5<\/td><td class="number over">\+2</u);
        assert.ok(html.includes("data-command=\"remember\""));
        assert.match(page(before, measureQuality(after)), /number better">−2</u);
        /* Пока проверка не закончена, счёт замечаний неполный. */
        assert.ok(!page({ ...after, problemsPending: true }, metrics)
            .includes("Было и стало"));
    });

    await test("склейку SQL можно выключить", async () => {
        const source = "Macro A(n)\n  s = \"select a from b where c = '\" + n;\n" +
            "end;";

        assert.strictEqual(of(await analyze(source), "sql-value").length, 1);
        assert.strictEqual(
            of(await analyze(source, { sqlConcatenation: false }), "sql-value")
                .length,
            0
        );
    });

    await test("запрос в цикле, но не до него", async () => {
        const report = await analyze(`Macro Run(list)
  rs = ExecSqlSelect("select t_id from users");
  cmd = RsdCommand("update users set t_a = 1");
  while (rs.MoveNext())
    ExecSql("update users set t_a = 1");
    cmd.execute();
    list.execute();
  end;
end;`);
        const [finding] = of(report, "sql-loop");

        assert.strictEqual(finding.message, "Запросов на каждом шаге цикла: 2");
        assert.deepStrictEqual(
            finding.details.map(item => item.range.start.line),
            [4, 5]
        );
    });

    await test("ONERROR: пустой, молчаливый и с обработкой", async () => {
        const report = await analyze(`Macro A() x(); OnError end;
Macro B() x(); OnError (e) return false; end;
Macro C() x(); OnError (e) MsgBox(e.message); return false; end;`);

        assert.deepStrictEqual(
            of(report, "onerror").map(item => [item.unit, item.level]),
            [[0, "medium"], [1, "low"]]
        );
    });

    await test("одинаковые ветви IF; разный текст — не одинаковые",
        async () => {
            const report = await analyze(`Macro A(a)
  if (a) x = 1; y("Да"); else X = 1; Y("Да") end;
  if (a) x = 1; elif (b) x = 1; else x = 1; end;
  if (a) y("Да"); else y("ДА"); end;
  if (a) x = 1; elif (b) x = 1; end;
  if (a) else end;
end;`);

            assert.deepStrictEqual(
                of(report, "same-branches").map(item => item.range.start.line),
                [1, 2]
            );
        });

    await test("длинное условие и лишние параметры", async () => {
        const report = await analyze(`Macro A(a, b, c, d, e, f, g, h)
  if ((a == 1) or (a == 2) or (a == 3) or (a == 4) or (a == 5) or (a == 6))
    x();
  end;
end;`);

        assert.deepStrictEqual(
            report.findings.map(item => item.message),
            ["Параметров 8 при пороге 7", "В условии 5 AND и OR"]
        );
    });

    await test("повтор находится сквозь пробелы, комментарии и регистр",
        async () => {
            const body = lines(16, at => `  Total${at} = Load(${at}, name);`);
            const report = await analyze(
                `Macro A(name)\n${body}\n  a();\nend;\n` +
                `Macro B(name)\n  b();\n` +
                body.toLowerCase().replace(/;/gu, " ; // то же") + "\nend;"
            );
            const [finding, ...rest] = of(report, "repeat");

            assert.deepStrictEqual(rest, []);
            assert.strictEqual(
                finding.message,
                "Одинаковый код в 2 местах, строк 16"
            );
            assert.deepStrictEqual(
                finding.compare.map(range => range.start.line),
                [1, 21]
            );
            assert.deepStrictEqual(
                finding.details.map(item => item.text),
                ["A", "B"]
            );
        });

    await test("большая таблица чисел не сверяется с собой заново",
        () => {
            const { syntax } = createOpenModuleModel(
                "a = MakeArray(\n" + "0,\n".repeat(3000) + "0);"
            );
            let reads = 0;

            findRepeatedCode(new Proxy(syntax.tokens, {
                get(target, name) {
                    reads++;

                    return Reflect.get(target, name);
                }
            }));
            assert.ok(reads < syntax.tokens.length * 40, "чтений " + reads);
        });

    await test("закомментированный код, но не пояснение", async () => {
        const code = lines(5, at => `  // a${at} = Load(${at});`);
        const prose = lines(6, at => `  // пункт ${at};`);

        assert.strictEqual(
            of(await analyze(`Macro A()\n${code}\nend;`), "commented-code")
                .length,
            1
        );
        assert.strictEqual(
            of(await analyze(`Macro A()\n${prose}\nend;`), "commented-code")
                .length,
            0
        );
    });

    await test("отчёт о макросе не берёт чужого с той же строки", async () => {
        const at = (start, end) => ({
            start: { line: 0, character: start },
            end: { line: 0, character: end }
        });
        const old = "/*\n" + "  x = Call(y);\n".repeat(6) + "*/";
        const source = "Macro A() x = 1; end; Macro B() y = 2; end; " + old;
        const problems = ["x", "y"].map(name => ({
            code: "unknown-variable", severity: 2, message: name,
            range: at(source.indexOf(name + " ="), source.indexOf(name + " =") + 1)
        }));
        const found = async unitName => (await analyze(
            source, {}, { problems, unitName }
        )).findings.map(({ rule, message, unit }) =>
            [rule === "problem" ? message : rule, unit]);

        assert.deepStrictEqual(await found("A"), [["x", 0]]);
        assert.deepStrictEqual(await found("B"), [["y", 0]]);
        /* В отчёте о файле у каждого замечания свой макрос. */
        assert.deepStrictEqual(await found(undefined), [
            ["x", 0], ["y", 1], ["commented-code", undefined]
        ]);
    });

    await test("номера макроса те же, что в отчёте о файле", async () => {
        const body = name => `Macro ${name}(q)\n  q = 1;\n  q = 1;\nend;\n`;
        const module = source => createOpenModuleModel(source);
        const idsOf = (source, name) => {
            const from = source.indexOf(`Macro ${name}(`);
            const lineOf = source.slice(0, from).split("\n").length - 1;

            return (lines, all) => fingerprintFindings(
                "a.mac", module(source), all.map(line => ({
                    rule: "x", range: {
                        start: { line, character: 2 },
                        end: { line, character: 7 }
                    }
                }))
            ).filter((_, at) => lines.includes(all[at] - lineOf));
        };
        const alone = idsOf(body("B"), "B")([1, 2], [1, 2]);
        const beside = idsOf(body("A") + body("B"), "B")([1, 2], [1, 2, 5, 6]);

        assert.deepStrictEqual(beside, alone);
        assert.strictEqual(new Set(alone).size, 2);
        assert.strictEqual(new Set(fingerprintFindings(
            "a.mac", module(body("A") + body("B")), [1, 5].map(line => ({
                rule: "x", range: {
                    start: { line, character: 2 }, end: { line, character: 7 }
                }
            }))
        )).size, 2);
    });

    await test("блок под курсором: метод, класс и пустое место", async () => {
        const source = `var g;
Class Doc()
  var id;
  Macro Save() if (g) x(); end; end;
end;
`;
        const method = await analyze(source.replace("x()", "|x()"));
        const owner = await analyze(source.replace("var id", "var |id"));
        const nothing = await analyze(source.replace("var g", "v|ar g"));

        assert.deepStrictEqual([method.scope, method.title], ["macro", "Doc.Save"]);
        assert.strictEqual(method.complexity.length, 1);
        assert.deepStrictEqual([owner.scope, owner.title], ["class", "Doc"]);
        assert.deepStrictEqual(owner.units.map(unit => unit.name), ["Doc.Save"]);
        assert.strictEqual(nothing, undefined);
    });

    await test("ноль выключает порог, отмена прекращает расчёт", async () => {
        const source = "Macro A(a, b, c, d, e, f, g, h)\nend;";

        assert.deepStrictEqual(
            (await analyze(source, { maxParameters: 0 })).findings,
            []
        );
        assert.strictEqual(
            await analyze(source, {}, { isCancelled: () => true }),
            undefined
        );
    });

    await test("значение, которое сравнивают трижды, просится в константу",
        async () => {
            const three = value => `Macro A(k, name)
  if (k == ${value}) x(); end;
  if (${value} != k) x(); end;
  if (f(k) == ${value}) x(); end;
end;`;
            const messages = async source =>
                of(await analyze(source), "constant").map(item => item.message);

            assert.deepStrictEqual(await messages(three("27")), [
                "Значение 27: сравнений 3, строки 2, 3, 4"
            ]);
            assert.deepStrictEqual(
                await messages("Const OurBIC = \"EURIKZKA\";\n" +
                    three("\"EURIKZKA\"")),
                ["Значение \"EURIKZKA\": сравнений 3, строки 3, 4, 5; " +
                    "константа уже есть: OurBIC"]
            );

            /* Значение общее для макросов: одному из них не приписывается. */
            const [shared] = of(
                await analyze(three("27") + "\n" +
                    three("27").replace("Macro A", "Macro B")),
                "constant"
            );

            assert.ok(shared.message.startsWith("Значение 27: сравнений 6"));
            assert.strictEqual(shared.unit, undefined);

            for (const plain of ["1", "10", "100", "0.01", "0.00", "\"\"", "\"X\"", "\"--\""]) {
                assert.deepStrictEqual(await messages(three(plain)), [], plain);
            }

            /* Длина строки, присваивание и два сравнения — не повод. */
            assert.deepStrictEqual(await messages(`Macro A(k)
  if (StrLen(k) == 12) x(); end;
  if (12 == StrLen(k)) x(); end;
  if (StrLen(Trim(k)) == 12) x(); end;
  a = 12; b = 12; c = 12;
  if ((k == 12) or (a == 12)) x(); end;
end;`), []);
            assert.deepStrictEqual(
                of(await analyze(three("27"), { repeatedValues: 0 }), "constant"),
                []
            );
        });

    await test("сообщения Problems: мелочь одной строкой, важное по одному",
        async () => {
            const source = `Macro A(aa, bb)
  x();
end;
Macro B(cc)
  y();
end;`;
            const problem = (line, start, code, severity, message) => ({
                range: {
                    start: { line, character: start },
                    end: { line, character: start + 2 }
                },
                code, severity, message
            });
            const problems = [
                problem(0, 8, "unused-declaration", 2, "Параметр aa лишний"),
                problem(0, 12, "unused-declaration", 2, "Параметр bb лишний"),
                problem(3, 8, "unused-declaration", 2, "Параметр cc лишний"),
                problem(1, 2, "duplicate-branch-condition", 2, "Уже проверено"),
                problem(4, 2, "duplicate-branch-condition", 2, "Уже проверено"),
                problem(4, 2, "missing-end", 1, "Нет END"),
                /* О вклеенных значениях отчёт говорит сам. */
                problem(4, 2, "sql-value", 3, "Вклеено")
            ];
            const show = report => of(report, "problem")
                .map(item => [item.level, item.unit, item.message]);
            const file = await analyze(source, {}, { problems });

            assert.deepStrictEqual(show(file), [
                ["high", 1, "Нет END"],
                ["medium", 0, "Уже проверено"],
                ["medium", 1, "Уже проверено"],
                ["low", undefined,
                    "Объявлено, но не используется: aa, bb, cc"]
            ]);
            assert.deepStrictEqual(
                of(file, "problem")[3].details.map(item => item.text),
                ["Параметр aa лишний", "Параметр bb лишний",
                    "Параметр cc лишний"]
            );
            assert.strictEqual(file.problemsPending, undefined);

            const block = await analyze(source.replace("x()", "|x()"), {}, {
                problems
            });

            assert.deepStrictEqual(show(block), [
                ["medium", 0, "Уже проверено"],
                ["low", 0, "Объявлено, но не используется: aa, bb"]
            ]);

            const pending = await analyze(source);

            assert.ok(pending.problemsPending);
            assert.ok(formatRslQualityText(pending).includes("Проверка файла"));
            assert.ok(renderQualityHtml(pending, { nonce: "a", fileLink: false })
                .includes("Проверка файла ещё идёт"));
        });

    await test("запрос в цикле виден, как бы его ни запускали", async () => {
        const loop = async (...body) => (await analyze(
            `Macro A(x)\nwhile (x)\n${body.join("\n")}\nx = x - 1;\nend;\nEnd;`
        ));

        for (const body of [
            ['Var cmd = RsdCommand("select 1 from dual");', "cmd.Execute();"],
            ['Var cmd:RsdCommand = RsdCommand("select 1 from dual");',
                "cmd.Execute();"],
            ['RsdCommand("delete from t").Execute();'],
            ['Var rs = RsdRecordset("select 1 from dual");'],
            ['Var sql:String = "select 1 from dual";',
                "Var rs = TRsbDataSet(sql);"],
            ['Var one = CRsdCommand("select 1 from dual", V_INTEGER);'],
            ['Var cmd = RsdCommand("select 1 from dual");', "cmd.Execute;"],
            ['Var cmd = RsdCommand("select 1 from dual");',
                "Var rs = RsdRecordset(cmd);"],
            ['Var cmd = RsdCommand("select ? from dual");',
                "Var rs = RsdRecordset(cmd);", 'cmd.AddParam("a", 1, x);',
                "cmd.Execute;"],
            ['Var rs = RsdRecordset(RsdCommand("select 1 from dual"));'],
            ['Var sql = "select 1 from dual";',
                "Var rs = RsdRecordset(Trim(sql));"],
            ['Var sql:String = "select 1 from dual";', "Var q = sql;",
                "Var rs = RsdRecordset(q);"]
        ]) {
            const report = await loop(...body);

            assert.strictEqual(report.units[0].sqlCalls, 1, body[0]);
            assert.strictEqual(of(report, "sql-loop").length, 1, body[0]);
        }

        /* Команду создают до цикла, а выполняют в нём. */
        assert.strictEqual(of(await analyze(
            'Macro A(x)\nVar cmd = RsdCommand("select ? from dual");\n' +
                "bindParams(cmd, x);\nwhile (x)\n" +
                "cmd.Value(0) = x;\ncmd.Execute;\nx = x - 1;\nend;\nEnd;"
        ), "sql-loop").length, 1);

        /* Набор читают в одной ветке, команду выполняют в другой. */
        assert.strictEqual(of(await loop(
            'Var cmd = RsdCommand("select 1 from dual");', "if (y)",
            "Var rs = RsdRecordset(cmd);", "rs.MoveNext;", "else",
            "cmd.Execute;", "end;"
        ), "sql-loop")[0]?.message, "Запросов на каждом шаге цикла: 2");
        /* Один набор, прочтённый в двух ветках, — один запрос. */
        assert.strictEqual((await loop(
            'Var cmd = RsdCommand("select 1 from dual");',
            "Var rs = RsdRecordset(cmd);", "if (y)", "rs.MoveNext;", "else",
            "rs.MoveLast;", "end;"
        )).units[0].sqlCalls, 1);

        /* Своя процедура с тем же именем запрос не выполняет. */
        assert.strictEqual((await analyze(
            "Macro CRsdCommand(text, kind)\nMsgBox(text);\nEnd;\n" +
                'CRsdCommand("select 1 from dual", 1);'
        )).units.find(unit => unit.kind === "body")?.sqlCalls ?? 0, 0);

        /* Набор по выполненной команде — не второй запрос. */
        assert.strictEqual((await loop(
            'Var cmd = RsdCommand("select 1 from dual");', "cmd.Execute();",
            "Var rs = RsdRecordset(cmd);"
        )).units[0].sqlCalls, 1);
    });

    await test("показанному тексту SqlParam не нужен", async () => {
        const count = async (declared, ...use) => of(await analyze(
            `Macro A(name)\nVar ${declared} = "delete from t where b = '" + ` +
                `name + "'";\n${use.join("\n")}\nEnd;`
        ), "sql-value").length;

        for (const declared of ["sql", "sql:String"]) {
            assert.strictEqual(await count(declared, "MsgBox(sql);"), 0);
            assert.strictEqual(await count(
                declared, 'sql = sql + " or 1 = 0";', "MsgBox(Trim(sql));"
            ), 0);
            assert.strictEqual(await count(
                declared, "MsgBox(sql);", "MyQuery(sql);"
            ), 1);
        }

        /* Объявление с типом готовому варианту не мешает. */
        const report = await analyze(
            "Macro A(name)\nVar sql:String = \"delete from t where b = '\" + " +
                "name + \"'\";\nExecSql(sql);\nEnd;"
        );

        assert.match(of(report, "sql-value")[0].fix[0].text,
            /^Var sql:String = "delete from t where b = :name";\nExecSql\(sql, MakeArray\(SqlParam\("name", name\)\)\);$/u);
    });

    await test("своей процедуре ExecSql массив параметров не предлагают",
        async () => {
            const uri = "file:///d%3A/project/main.mac";
            const lib = "file:///d%3A/project/lib.mac";
            const call = "ExecSql(\"delete from t where b = '\" + name + \"'\");";
            const macro = (signature, ...body) =>
                `Macro ExecSql(${signature})\n${body.join("\n")}\nEnd;\n`;
            const cases = [
                /* Второй параметр — заголовок окна, а не массив. */
                [macro("text, caption", "MsgBox(text, caption);"), 0, 0],
                [macro("text", "cmd = RsdCommand(text);"), 0, 1],
                [macro("text, caption", "cmd = RsdCommand(text);",
                    "MsgBox(caption);"), 0, 1],
                [macro("text, list", "cmd = RsdCommand(text);",
                    "addParams(cmd, list);", "cmd.Execute;"), 1, 1],
                [macro("text, p:TArray", "q = \"/**/\" + text;",
                    "cmd.CmdText = q;"), 0, 1],
                [macro("text, p", "Var q:String = text;",
                    "cmd = RsdCommand(q);", "addParams(cmd, p);",
                    "Return RsdRecordset(cmd);"), 1, 1],
                /* Массив есть, но до этой команды он не доходит. */
                [macro("text, p:TArray", "MsgBox(p.Size);",
                    "Var cmd:RsdCommand = RsdCommand(text);"), 0, 1],
                [macro("text, p:TArray", "Var cmd = RsdCommand(text);",
                    "Var other = RsdCommand(\"x\");",
                    "addParams(other, p);"), 0, 1],
                [macro("text, caption:String", "MsgBox(caption[1]);",
                    "cmd = RsdCommand(text);", "addParams(cmd, caption);"),
                    0, 1],
                [macro("text, p:TArray", "cmd = RsdCommand(text);",
                    "logParams(p);"), 0, 1],
                /* А здесь доходит: как в oralib и её копиях. */
                [macro("text:String, p:TArray, throw:Bool",
                    "Var cmd:RsdCommand = RsdCommand(RslDefCon, text);",
                    "cmd.NullConversion = false;", "addParams(cmd, p);",
                    "cmd.Execute();"), 1, 1],
                [macro("text:String, p:TArray",
                    "Var rs = ExecSqlSelect(String(\"select 1 from dual " +
                        "where exists (\", text, \")\"), p, false);"), 1, 1],
                [macro("text, list", "Var p = list;",
                    "cmd = RsdCommand(Trim(text));", "addParams(cmd, p);",
                    "cmd.Execute();"), 1, 1],
                [macro("text, p:TArray", "Var i = 0, one;",
                    "Var cmd = RsdCommand(text);", "while (i < p.Size)",
                    "one = p.Value(i);",
                    "cmd.AddParam(one.name, one.type, one.value);",
                    "i = i + 1;", "end;", "cmd.Execute();"), 1, 1],
                [macro("text, p:TArray", "Var cmd = RsdCommand(text);",
                    "if (p != null and p.Size > 0)", "addParams(cmd, p);",
                    "end;", "cmd.Execute();"), 1, 1],
                [macro("text, p:TArray", "if (p == null)", "p = TArray();",
                    "end;", "Var cmd = RsdCommand(text);",
                    "Var rs = RsdRecordset(cmd);", "addParams(cmd, p);",
                    "cmd.Execute();"), 1, 1],
                /* Массив доходит до команды, но не до каждого её запуска. */
                ...[
                    ["cmd.Execute();", "addParams(cmd, p);"],
                    ["cmd.Execute();", "Return cmd;", "addParams(cmd, p);"],
                    ["if (false)", "addParams(cmd, p);", "end;",
                        "cmd.Execute();"],
                    ["if (p and flag)", "addParams(cmd, p);", "end;",
                        "cmd.Execute();"],
                    ["cmd.Execute();", "addParams(cmd, p);", "cmd.Execute();"],
                    ["cmd.AddParam(\"n\", 1, p.Size);", "cmd.Execute();"],
                    ["cmd.AddParam(\"n\", 1, p.Value(0));", "cmd.Execute();"],
                    ["Var i = 0;", "while (i < p.Size)", "if (i > 3)", "break;",
                        "end;", "cmd.AddParam(\"\", 1, p.Value(i));",
                        "i = i + 1;", "end;", "cmd.Execute();"],
                    ["PrintParams(cmd, p);", "cmd.Execute();"],
                    ["p.Size = 0;", "addParams(cmd, p);", "cmd.Execute();"]
                ].map(body => [macro(
                    "text, p:TArray", "Var cmd = RsdCommand(text);", ...body
                ), 0, 1]),
                /* Выполняют другой запрос, а этот текст только показывают. */
                [macro("text", "Var q = Build();", "ExecSqlSelect(q);",
                    "MsgBox(text);"), 0, 0],
                /* Отдают дальше — решает та процедура, а не её имя. */
                ...[
                    [["Var cmd = RsdCommand(q);", "cmd.Execute();"], 0, 1],
                    [["Var cmd = RsdCommand(q);", "addParams(cmd, list);",
                        "cmd.Execute();"], 1, 1],
                    [["MsgBox(q);"], 0, 0],
                    /* И та отдаёт неизвестно кому. */
                    [["Return RunIt(q, list);"], 0, 0],
                    /* Зовут друг друга по кругу. */
                    [["Return ExecSql(q, list);"], 1, 1]
                ].map(([body, fixes, runs]) => [
                    macro("text, p:TArray", "Return ExecSqlSelect(text, p);") +
                        "Macro ExecSqlSelect(q, list:TArray)\n" +
                        body.join("\n") + "\nEnd;\n",
                    fixes, runs
                ]),
                /* Похоже на запуск, но текст в базу не уходит. */
                [macro("text", "Var CmdText = text;", "MsgBox(CmdText);"),
                    0, 0],
                [macro("text", "Var q = text;", "q = \"select 1 from dual\";",
                    "cmd = RsdCommand(q);"), 0, 0],
                [macro("text", "Macro Inner()", "cmd = RsdCommand(text);",
                    "End;", "MsgBox(text);"), 0, 0],
                [macro("text, other", "if (other)", "q = text;", "else",
                    "q = \"x\";", "end;", "cmd = RsdCommand(q);"), 0, 1],
                /* В базу ушла соседняя переменная, а не текст. */
                [macro("text", "Var c = \"x\", q = text;",
                    "cmd = RsdCommand(c);"), 0, 0]
            ];

            for (const [body, fixes, runs] of cases) {
                for (const isOwn of [true, false]) {
                    const index = new WorkspaceIndex();

                    index.registerWorkspaceFiles([uri, lib]);
                    index.updateOpenModule(lib, isOwn ? "" : body, 1);
                    index.updateOpenModule(
                        uri, "Import lib;\n" + (isOwn ? body : "") + call, 1
                    );

                    const report = await buildRslQualityReport(
                        index.getModule(uri), {
                            settings: DEFAULT_QUALITY_SETTINGS, index
                        }
                    );
                    const where = body + (isOwn ? "свой файл" : "другой файл");

                    assert.strictEqual(
                        of(report, "sql-value").filter(item => item.fix).length,
                        fixes, where
                    );
                    /* Само объявление — не запуск. */
                    assert.strictEqual(
                        report.units.find(unit => unit.kind === "body").sqlCalls,
                        runs, where
                    );
                }
            }
        });

    await test("возможные ошибки — отдельно от мелочей и debugbreak",
        async () => {
            const problem = (line, code, severity) => ({
                range: {
                    start: { line, character: 2 }, end: { line, character: 5 }
                },
                code, severity, message: "Сообщение " + code
            });
            const report = await analyze(
                "Macro A()\n  aaa;\n  bbb;\n  ccc;\n  ddd;\nend;", {}, {
                    problems: [
                        problem(1, "debugbreak", 2),
                        problem(2, "argument-count", 2),
                        problem(3, "unused-declaration", 2),
                        problem(4, "unknown-member", 1),
                        /* Уровень подняли в настройках: это всё равно мелочь. */
                        problem(1, "unused-import", 1)
                    ]
                }
            );
            const text = formatRslQualityText(report);

            /* Ошибка среди важных второй раз не считается. */
            assert.deepStrictEqual(report.totals,
                { defects: 2, high: 1, medium: 1, low: 1 });
            assert.deepStrictEqual(measureQuality(report).slice(-3), [
                ["Ошибки и возможные ошибки", 2], ["Важные замечания", 1],
                ["Всего замечаний", 5]
            ]);

            const html = renderQualityHtml(report, {
                nonce: "a", fileLink: false
            });

            assert.deepStrictEqual(
                report.findings.map(item => [item.code, item.defect]), [
                    ["unknown-member", true], ["argument-count", true],
                    ["unused-import", undefined], ["debugbreak", undefined],
                    ["unused-declaration", undefined]
                ]
            );
            assert.match(text, new RegExp(
                "Ошибки и возможные ошибки:\n.*unknown-member\n" +
                    ".*argument-count\n\nВажно:", "u"
            ));
            assert.ok(html.includes("Ошибки и возможные ошибки (2)</button>"));
            assert.ok(html.includes("Прочее из Problems (3)</button>"));
            assert.match(html,
                /<h3>Ошибки и возможные ошибки<\/h3><ul><li class="high"/u);
        });

    await test("однотипное в макросе собрано в одно замечание", async () => {
        const commented = lines(5, at => `  // a${at} = Load(${at});`);
        const report = await analyze(`Macro A(first, second)
  ExecSql("update t set a = 1 where b = '" + first + "'");
  ExecSql("update t set a = 2 where b = '" + second + "'");
${commented}
  x();
${commented}
end;`);

        assert.deepStrictEqual(report.findings.map(item => item.message), [
            "В кавычки запроса вклеено: first, second (запросов: 2)",
            "Закомментированный код: операторов 10, мест 2"
        ]);
        assert.deepStrictEqual(
            report.findings.map(item => item.details.length),
            [2, 2]
        );
    });

    await test("недописанный код отчёт не роняет", async () => {
        for (const source of [
            "", "Macro", "Macro A(", "Macro A() if (", "if (a) else",
            "s = \"select a from b where c = \" +", "Macro A() OnError",
            "Class", "x = (((", "const", "Macro A() s = \"where a = '\" + );"
        ]) {
            assert.ok(await analyze(source), source);
        }
    });

    await test("текст отчёта: важное сверху, строки с единицы", async () => {
        const text = formatRslQualityText(await analyze(`Macro A(n)
  s = "select a from b where c = '" + n + "'";
OnError
end;`));

        assert.ok(text.startsWith("Качество кода: sample.mac"));
        /* Пустой ONERROR — возможная ошибка: она не среди советов. */
        assert.ok(text.indexOf("Ошибки и возможные ошибки:") > 0);
        assert.ok(text.indexOf("Ошибки и возможные ошибки:") <
            text.indexOf("Важно:"));
        assert.match(text, /- строка 2, A: В кавычки запроса вклеено: n\./u);
    });

    await test("текст для ИИ: дефекты раньше советов, со строкой кода",
        async () => {
            const source = `Macro A(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o)
  return false;
  pwd = "Secret123";
  ExecSql(a, null, false);
end;`;
            const problem = (line, code, severity) => ({
                range: {
                    start: { line, character: 2 }, end: { line, character: 5 }
                },
                code, severity, message: "Сообщение " + code
            });
            const report = await analyze(source, {}, {
                problems: [
                    problem(1, "transaction-not-closed", 2),
                    problem(2, "hardcoded-password", 2),
                    problem(3, "sql-error-ignored", 3)
                ]
            });
            const text = formatRslQualityText(
                report,
                reportSource(createOpenModuleModel(source), report)
            );

            assert.deepStrictEqual(
                report.findings.map(item => [item.code || item.rule, item.level]),
                [
                    ["transaction-not-closed", "high"],
                    ["hardcoded-password", "medium"],
                    ["sql-error-ignored", "medium"],
                    ["parameters", "low"]
                ]
            );
            assert.ok(text.includes(
                "- строка 2, A [transaction-not-closed]: Сообщение " +
                "transaction-not-closed\n    > return false;"
            ), text);
            assert.ok(text.includes("    > ExecSql(a, null, false);"));
            assert.ok(!text.includes("Secret"));
        });

    await test("страница не исполняет текст из файла", async () => {
        const report = await analyze(`Macro A(n)
  s = "select a from b where c = '" + f("<img src=x onerror=alert(1)>") + "'";
end;`);

        report.title = "<script>alert(1)</script>.mac";

        const html = renderQualityHtml(report, { nonce: "abc", fileLink: false });

        assert.strictEqual(html.match(/<script/gu).length, 1);
        assert.ok(!html.includes("<img"));
        assert.ok(html.includes("script-src 'nonce-abc'"));
        assert.ok(!/ style="/u.test(html), "политика запрещает стили в тегах");
    });

    await test("запрос редактора: блок, файл и пустое место", async () => {
        const uri = "file:///d%3A/project/sample.mac";
        /* Первые два раза проверка ещё идёт: отчёт её дожидается. */
        let asked = 0;
        const stand = createCompletionRegistry({
            uri,
            source: "var g;\nMacro A(n)\n  if (n) x(); end;\nend;\n",
            getProblems: () => ++asked < 3 ? undefined : []
        });
        const ask = position => stand.handlers["rsl/quality"](
            { textDocument: { uri }, position },
            { isCancellationRequested: false }
        );
        const block = await ask({ line: 2, character: 5 });

        assert.strictEqual(block.report.scope, "macro");
        assert.ok(block.text.startsWith("Качество кода: A"));
        assert.strictEqual(block.report.problemsPending, undefined);
        assert.strictEqual(asked, 3);
        assert.strictEqual((await ask()).report.scope, "file");
        assert.strictEqual(await ask({ line: 0, character: 1 }), null);
    });

    await test("одноимённые методы: у каждого своё «Было и стало»", async () => {
        const source = "Class A\n  Macro Run(x)\n    return x;\n  End;\nEnd;\n" +
            "Class B\n  Macro Run(x)\n    if (x) return 1; end;\n  End;\nEnd;\n";
        const first = await analyze(source.replace("return x", "ret|urn x"));
        const second = await analyze(source.replace("return 1", "ret|urn 1"));

        assert.deepStrictEqual([first.title, second.title], ["A.Run", "B.Run"]);
        assert.deepStrictEqual(
            [first.units[0].name, second.units[0].name],
            ["A.Run", "B.Run"]
        );
    });

    await test("SqlParam: только когда запрос выполняется сразу", async () => {
        const fixes = async (...body) => of(await analyze(
            ["Macro T(rs, id, x)", ...body, "End;"].join("\n")
        ), "sql-value").map(item => !!item.fix);
        const sql = 'var sql = "select a from p where id = " + ';

        for (const next of [
            "return ExecSqlSelect(sql);",
            "var r = ExecSqlSelect(sql);",
            "if (ExecSql(sql)) x(); end;"
        ]) {
            assert.deepStrictEqual(await fixes(sql + "id;", next), [true], next);
        }

        for (const next of [
            "if (rs.MoveNext()) return ExecSqlSelect(sql); end;",
            "while (x) ExecSql(sql); end;",
            "while (ExecSql(sql)) x(); end;",
            "if (x and ExecSql(sql)) id = 1; end;",
            "Log(rs.MoveNext(), ExecSql(sql));"
        ]) {
            assert.deepStrictEqual(
                await fixes(sql + 'rs.value("id");', next), [false], next
            );
        }

        /* Текст в переменной файла прочтёт и другой макрос. */
        const shared = await analyze("var sql;\nMacro T(id)\n" +
            '  sql = "select a from p where id = " + id;\n' +
            "  ExecSql(sql);\nEnd;\n");

        assert.deepStrictEqual(
            of(shared, "sql-value").map(item => !!item.fix), [false]
        );
    });

    await test("скрытые строки: ни значений, ни комментариев", async () => {
        const source = `Macro T(kind, id) // SECRET_NOTE
  if (kind == "SECRET_VALUE") a(); end;
  if (kind == "SECRET_VALUE") b(); end; // SECRET_TAIL
  if (kind == "SECRET_VALUE") c(); end;
  ExecSql("delete from t where a = '" + F("SECRET_ARG", id) + "'");
End;
`;
        const uri = "file:///d%3A/project/sample.mac";
        const index = new WorkspaceIndex();

        index.updateOpenModule(uri, source, 1);

        const module = index.getModule(uri);
        const problems = buildRslDiagnostics(module, index);
        const texts = [];

        for (const hideStrings of [false, true]) {
            const report = await buildRslQualityReport(module, {
                settings: { ...DEFAULT_QUALITY_SETTINGS, hideStrings },
                problems
            });

            texts.push(JSON.stringify(report) +
                describeRslQuality(report, reportSource(module, report)));
        }

        assert.ok(/SECRET_VALUE/u.test(texts[0]) && /SECRET_ARG/u.test(texts[0]));
        assert.ok(!/SECRET/u.test(texts[1]), texts[1]);
        assert.ok(texts[1].includes("sql-value") && texts[1].includes("constant"));
    });

    await test("«Вынести в процедуру» зовёт действие по его названию", () => {
        const source = "Macro A(a)\n  if (a)\n    x();\n  end;\nend;";
        const [action] = extractMacroRefactor.applies({
            module: createOpenModuleModel(source),
            start: source.indexOf("if"),
            end: source.indexOf("  end;") + 6
        });
        const client = fs.readFileSync(
            path.join(__dirname, "../client/src/qualityView.ts"),
            "utf8"
        );

        assert.ok(client.includes(JSON.stringify(action.title)));
    });

}

void main();
