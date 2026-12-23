"use strict";

const assert = require("assert");
const path = require("path");
const { FormatCode } = require(path.join(
    __dirname,
    "..",
    "server",
    "out",
    "features",
    "formatting",
    "format.js"
));
const { test } = require("./helpers/suite");

test("Простой If форматируется", () => {
    const source = [
        "If a==b",
        'Message("ok");',
        "End"
    ].join("\n");

    const expected = [
        "If a == b",
        '    Message("ok");',
        "End"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Присваивания и списки получают пробелы", () => {
    const source = [
        "Macro Test()",
        "appkind =rs.value;",
        "other=value;",
        "var sql,rs;",
        "private var cmd,rs;",
        "Call(cmd,rs,\"a,b\");",
        "End;"
    ].join("\n");

    const expected = [
        "Macro Test()",
        "    appkind = rs.value;",
        "    other   = value;",
        "    var sql, rs;",
        "    private var cmd, rs;",
        "    Call(cmd, rs, \"a,b\");",
        "End;"
    ].join("\n");

    const formatted = FormatCode(source, 4);
    assert.strictEqual(formatted, expected);
    assert.strictEqual(FormatCode(formatted, 4), expected);
});

test("Else и OnError находятся на уровне владельца", () => {
    const source = [
        "Macro Test()",
        "If enabled",
        "DoFirst();",
        "Else",
        "DoSecond();",
        "End;",
        "OnError",
        "HandleError();",
        "End;"
    ].join("\n");

    const expected = [
        "Macro Test()",
        "    If enabled",
        "        DoFirst();",
        "    Else",
        "        DoSecond();",
        "    End;",
        "OnError",
        "    HandleError();",
        "End;"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Верхнеуровневый OnError задаёт отступ до конца файла", () => {
    const source = [
        "if(debugmode)",
        "exit(0);",
        "end;",
        "exit(1);",
        "onerror(x)",
        "if(rsldefcon.IsInTrans)",
        "rsldefcon.RollbackTrans;",
        "end;",
        'ExecSql("insert into log_table values(:err)",',
        'MakeArray(SQLParam("err",x.message)),false);',
        "exit(0);"
    ].join("\n");

    const expected = [
        "if(debugmode)",
        "    exit(0);",
        "end;",
        "exit(1);",
        "onerror(x)",
        "    if(rsldefcon.IsInTrans)",
        "        rsldefcon.RollbackTrans;",
        "    end;",
        '    ExecSql("insert into log_table values(:err)",',
        '            MakeArray(SQLParam("err", x.message)), false);',
        "    exit(0);"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Последовательные присваивания выравниваются по знаку равно", () => {
    const source = [
        "If hasMessage",
        "Message.id        = AMessage(i).id;",
        "Message.type      = AMessage(i).type;",
        "Message.createdAt = AMessage(i).createdAt;",
        "Message.content   = AMessage(i).content;",
        "Message.InmessLogId = a.logid;",
        "Message.ParentId  = a.parentid;",
        "End;"
    ].join("\n");

    const expected = [
        "If hasMessage",
        "    Message.id          = AMessage(i).id;",
        "    Message.type        = AMessage(i).type;",
        "    Message.createdAt   = AMessage(i).createdAt;",
        "    Message.content     = AMessage(i).content;",
        "    Message.InmessLogId = a.logid;",
        "    Message.ParentId    = a.parentid;",
        "End;"
    ].join("\n");

    const formatted = FormatCode(source, 4);
    assert.strictEqual(formatted, expected);
    assert.strictEqual(FormatCode(formatted, 4), expected);
});

test("Выравнивание не объединяет разные блоки присваиваний", () => {
    const source = [
        "shortName = first;",
        "longName = second;",
        "",
        "If left==right",
        "nested = third;",
        "muchLongerNested = fourth;",
        "End;",
        "after = fifth;"
    ].join("\n");

    const expected = [
        "shortName = first;",
        "longName  = second;",
        "",
        "If left == right",
        "    nested           = third;",
        "    muchLongerNested = fourth;",
        "End;",
        "after = fifth;"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Многострочный вызов выравнивается по скобке", () => {
    const source = [
        "Macro Test()",
        "result = Call(first,",
        "second,",
        "Nested(third,",
        "fourth));",
        "End;"
    ].join("\n");

    const expected = [
        "Macro Test()",
        "    result = Call(first,",
        "                  second,",
        "                  Nested(third,",
        "                         fourth));",
        "End;"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Объявление и конкатенация сохраняют continuation", () => {
    const source = [
        "Macro Test()",
        "private var first,",
        "second,",
        "third;",
        'sql = "select "+',
        '"from dual";',
        "End;"
    ].join("\n");

    const expected = [
        "Macro Test()",
        "    private var first,",
        "                second,",
        "                third;",
        '    sql = "select "+',
        '          "from dual";',
        "End;"
    ].join("\n");

    assert.strictEqual(FormatCode(source, 4), expected);
});

test("Строки обоих видов и SQL-блок не изменяются", () => {
    const source = [
        "If a==b",
        "value = 'a==b';",
        'other = "x!=y";',
        "[",
        "begin",
        " if x=1 then",
        "   null;",
        " end if;",
        "end;",
        "]",
        "End;"
    ].join("\n");

    const formatted = FormatCode(source, 4);

    assert.ok(formatted.includes("'a==b'"));
    assert.ok(formatted.includes('"x!=y"'));
    assert.ok(formatted.includes([
        "[",
        "begin",
        " if x=1 then",
        "   null;",
        " end if;",
        "end;",
        "]"
    ].join("\n")));
});

test("BOM, CRLF и финальный перевод строки сохраняются", () => {
    const source = "\uFEFFIf a==b\r\nDoWork();\r\nEnd;\r\n";
    const formatted = FormatCode(source, 4);

    assert.ok(formatted.startsWith("\uFEFF"));
    assert.ok(formatted.includes("\r\n"));
    assert.ok(formatted.endsWith("\r\n"));
    assert.strictEqual(formatted.replace(/\r\n/g, "").includes("\n"), false);
});

test("Форматирование идемпотентно", () => {
    const source = [
        "Macro Test()",
        "If a==b",
        "DoWork();",
        "End;",
        "End;"
    ].join("\n");
    const once = FormatCode(source, 4);
    assert.strictEqual(FormatCode(once, 4), once);
});

console.log("");
test("форматирование не дорожает быстрее размера файла", () => {
    /*
     * Каждая строка лексировалась заново до четырёх раз, причём вместе с
     * отступом. На глубокой вложенности отступ и составляет почти всю строку,
     * поэтому цена росла квадратично: 540 мс на 400 уровнях против 10 сейчас.
     *
     * Проверяется не абсолютная скорость, а её характер: удвоение вложенности
     * не имеет права дорожать вчетверо.
     */
    const nested = depth => {
        const lines = ["Macro T()"];
        for (let level = 0; level < depth; level++) {
            lines.push(`  If (c${level})`);
        }
        lines.push("    x = 1;");
        for (let level = 0; level < depth; level++) {
            lines.push("  End;");
        }
        lines.push("End;");
        return lines.join("\n");
    };

    const measure = source => {
        const started = process.hrtime.bigint();
        FormatCode(source, 4);
        return Number(process.hrtime.bigint() - started) / 1e6;
    };

    /* Прогрев: первый вызов платит за компиляцию. */
    measure(nested(50));

    const shallow = Math.max(measure(nested(100)), 0.5);
    const deep = measure(nested(400));

    assert.ok(
        deep < shallow * 12,
        "рост вложенности в 4 раза не должен дорожать больше чем в 12: " +
            `${shallow.toFixed(1)} мс против ${deep.toFixed(1)} мс`
    );
});

/* Разбиение строк: однострочный IF и длинная конкатенация. */
function lines(...items) {
    return items.join("\n") + "\n";
}

function formatTwice(source, options = {}) {
    const once = FormatCode(source, 3, options);

    assert.strictEqual(
        FormatCode(once, 3, options),
        once,
        "повторное форматирование обязано ничего не менять"
    );

    return once;
}

test("два IF в одной строке разбиваются, хвостовой комментарий остаётся", () => {
    const source = lines(
        "macro M()",
        "if ({oper} != 640) if (not (FlagRExit)) ExecMacroFile (\"CheckCass.mac\", \"CreateReport\", MainDlg.RepDate); end; end; // хвост",
        "x = 1;",
        "end;"
    );

    assert.strictEqual(formatTwice(source), lines(
        "macro M()",
        "   if ({oper} != 640)",
        "      if (not (FlagRExit))",
        "         ExecMacroFile (\"CheckCass.mac\", \"CreateReport\", MainDlg.RepDate);",
        "      end;",
        "   end; // хвост",
        "   x = 1;",
        "end;"
    ));
});

test("два IF подряд в одной строке тоже разбиваются", () => {
    assert.strictEqual(
        formatTwice(lines("if (a) x = 1; end; if (b) y = 2; else y = 3; end;")),
        lines(
            "if (a)",
            "   x = 1;",
            "end;",
            "if (b)",
            "   y = 2;",
            "else",
            "   y = 3;",
            "end;"
        )
    );
});

test("короткий одиночный IF остаётся в одну строку", () => {
    const source = lines(
        "if (a) x = 1; end;",
        "if (a) x = 1; else x = 2; end;",
        "if (a) x = 1; elif (b) x = 2; end;"
    );

    assert.strictEqual(formatTwice(source), source);
});

test("длинный одиночный IF разбивается по настройке длины", () => {
    const source = lines("if (first == second) result = Compute(first, second); end;");
    const split = lines(
        "if (first == second)",
        "   result = Compute(first, second);",
        "end;"
    );

    assert.strictEqual(formatTwice(source, { maxLineLength: 40 }), split);
    assert.strictEqual(formatTwice(source, { maxLineLength: 80 }), source);
    assert.strictEqual(
        formatTwice(source, { maxLineLength: 0 }),
        source,
        "0 — по длине не разбивать"
    );
});

test("IF без скобок, с and после скобки и с чужим блоком не трогается", () => {
    const source = lines(
        "if a == 1 if (b) y; end; end;",
        "if (a) and (b) if (c) y; end; end;",
        "if (a) macro M() y; end; end;",
        "while (a) y; else z; end; if (b) c; end;",
        "if (a) /* c */ if (b) y; end; end;"
    );
    const once = FormatCode(source, 3, {});

    assert.strictEqual(
        once.split("\n").length,
        source.split("\n").length,
        "число строк не меняется"
    );
});

test("WHILE и FOR в одной строке разбиваются так же, как IF", () => {
    assert.strictEqual(
        formatTwice(lines("while (i < n) if (a[i]) k = k + 1; end; i = i + 1; end;")),
        lines(
            "while (i < n)",
            "   if (a[i])",
            "      k = k + 1;",
            "   end;",
            "   i = i + 1;",
            "end;"
        )
    );
    assert.strictEqual(
        formatTwice(lines("For (pian, 1, pNum) pAnyKey = pAnyKey + \" \"; end;"), { maxLineLength: 30 }),
        lines(
            "For (pian, 1, pNum)",
            "   pAnyKey = pAnyKey + \" \";",
            "end;"
        )
    );
});

test("короткий одиночный цикл и пустой цикл ожидания остаются в одну строку", () => {
    const source = lines(
        "WHILE (GetInt(Sum, \"Введите тариф\") != TRUE) end;",
        "For (pian, 1, pNum) pAnyKey = pAnyKey + \" \"; end;",
        "Macro OnSetFocus ( Event ) End;"
    );

    assert.strictEqual(formatTwice(source), source);
});

test("короткие аргументы укладываются по нескольку, строки равной ширины", () => {
    assert.strictEqual(
        formatTwice(
            lines("SetParams(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15);"),
            { maxLineLength: 40 }
        ),
        lines(
            "SetParams(a1, a2, a3, a4, a5, a6,",
            "          a7, a8, a9, a10, a11,",
            "          a12, a13, a14, a15);"
        )
    );
});

test("длинные аргументы — по одному на строку", () => {
    assert.strictEqual(
        formatTwice(
            lines("ExecMacroFile(\"CheckCassReport.mac\", \"CreateReportForDate\", MainDlg.RepDate.Value, last);"),
            { maxLineLength: 60 }
        ),
        lines(
            "ExecMacroFile(\"CheckCassReport.mac\",",
            "              \"CreateReportForDate\",",
            "              MainDlg.RepDate.Value,",
            "              last);"
        )
    );
});

test("вложенный вызов режется снаружи внутрь", () => {
    assert.strictEqual(
        formatTwice(
            lines("sql = ExecSqlSelect(sql, MakeArray (SqlParam (\"a\", PaymentObj.PayerAccount), SqlParam (\"b\", PaymentObj.PayerFIID)), false);"),
            { maxLineLength: 100 }
        ),
        lines(
            "sql = ExecSqlSelect(sql,",
            "                    MakeArray (SqlParam (\"a\", PaymentObj.PayerAccount),",
            "                               SqlParam (\"b\", PaymentObj.PayerFIID)),",
            "                    false);"
        )
    );
});

test("не уложившийся аргумент — на своей строке, короткие соседи вместе", () => {
    assert.strictEqual(
        formatTwice(
            lines("RunScroll(cmd1, 11, col1, null, Title(\"Монитор переводов\", da0, \"за период\"), 2, true);"),
            { maxLineLength: 40 }
        ),
        lines(
            "RunScroll(cmd1, 11, col1, null,",
            "          Title(\"Монитор переводов\",",
            "                da0, \"за период\"),",
            "          2, true);"
        )
    );
});

test("строка внутри открытой выше скобки режется по своим запятым", () => {
    const source = lines(
        "x = Exec(sql,",
        "         SqlParam(\":1\", first), SqlParam(\":2\", second), SqlParam(\":3\", third));"
    );

    assert.strictEqual(formatTwice(source, { maxLineLength: 60 }), lines(
        "x = Exec(sql,",
        "         SqlParam(\":1\", first),",
        "         SqlParam(\":2\", second),",
        "         SqlParam(\":3\", third));"
    ));
});

test("вызов посреди длинного условия и форма вывода по аргументам не режутся", () => {
    const source = lines(
        "if ((SubStr(locked, IfThenElse(needKZ, FIRST_FIELD, SECOND_FIELD), 1) == \" \") and (left.Date != right.Date)) x = 1; end;",
        "[######## ########## ###########################] (first, second, third);"
    );
    const once = formatTwice(source, { maxLineLength: 60 });

    assert.ok(
        once.indexOf("SubStr(locked, IfThenElse(needKZ, FIRST_FIELD, SECOND_FIELD), 1) == \" \"") >= 0,
        "вызов внутри условия остаётся целым"
    );
    assert.ok(once.indexOf("(first, second, third);") >= 0, "форма вывода не тронута");
});

test("выровненное присваивание сдвигает и свои продолжения", () => {
    const source = lines(
        "a = 1;",
        "longName = Call(first,",
        "                second);"
    );

    assert.strictEqual(formatTwice(source), lines(
        "a        = 1;",
        "longName = Call(first,",
        "                second);"
    ));
    assert.strictEqual(formatTwice(lines(
        "longName = 1;",
        "a = Call(first,",
        "         second);"
    )), lines(
        "longName = 1;",
        "a        = Call(first,",
        "                second);"
    ));
});

test("продолжение после строки, кончающейся «+» внутри скобок, держит выражение", () => {
    assert.strictEqual(formatTwice(lines(
        "macro M()",
        "nSum = Oramoney(Exec(\"Name\",",
        "V_MONEY))+",
        "getBsCardPayout(in_pid);",
        "end;"
    )), lines(
        "macro M()",
        "   nSum = Oramoney(Exec(\"Name\",",
        "                        V_MONEY))+",
        "          getBsCardPayout(in_pid);",
        "end;"
    ));
});

test("IF внутри продолжения выражения не разбивается", () => {
    const source = lines(
        "x = Call(a,",
        "         if (a) b; end; if (c) d; end;"
    );

    assert.strictEqual(
        FormatCode(source, 3, {}).split("\n").length,
        source.split("\n").length
    );
});

test("длинная конкатенация переносится после + и выравнивается", () => {
    const source = lines(
        "macro M(v)",
        "var q = \"select aaaa, bbbb, cccc, \" + v + \", dddd from eeee t where t.id = \" + v + \" and t.x = 1\";",
        "Foo(\"select aaaa, bbbb, cccc, \" + v + \", dddd from eeee t where t.id = \" + v);",
        "end;"
    );

    assert.strictEqual(formatTwice(source, { maxLineLength: 70 }), lines(
        "macro M(v)",
        "   var q = \"select aaaa, bbbb, cccc, \" + v +",
        "           \", dddd from eeee t where t.id = \" + v + \" and t.x = 1\";",
        "   Foo(\"select aaaa, bbbb, cccc, \" + v +",
        "       \", dddd from eeee t where t.id = \" + v);",
        "end;"
    ));
});

test("+ без строкового литерала рядом и короткая строка не переносятся", () => {
    const source = lines(
        "total = firstValueOfTheSum + secondValueOfTheSum + thirdValueOfTheSum + fourth;",
        "",
        "s = \"a\" + b;"
    );

    assert.strictEqual(formatTwice(source, { maxLineLength: 40 }), source);
});

test("литерал длиннее строки: перенос перед ним не ставится", () => {
    const source = lines(
        "sql = sql + \"select something_long, something_longer from some_table where id = 1\";"
    );

    assert.strictEqual(formatTwice(source, { maxLineLength: 60 }), source);
});

test("литерал, продолженный слешом, не разбивается", () => {
    const source = "x = \"aaaa \\\nbbbb\" + v + \"cccc dddd eeee ffff\";\n";

    assert.strictEqual(FormatCode(source, 3, { maxLineLength: 20 }), source);
});

test("else if и IF после условия открывают свой блок: отступ ниже не уезжает", () => {
    const source = lines(
        "macro Check(code)",
        "if (code == 1)",
        "x = 1;",
        "else if (code == 2)",
        "x = 2;",
        "else",
        "x = 3;",
        "end;",
        "end;",
        "if (a) if (b) y = 1; end; end;",
        "return x;",
        "end;"
    );
    const formatted = formatTwice(source, { maxLineLength: 200 });
    const result = formatted.split(/\r?\n/);

    assert.strictEqual(result[3], "   else if (code == 2)");
    assert.strictEqual(result[4], "         x = 2;");
    assert.strictEqual(result[7], "      end;");
    assert.strictEqual(result[8], "   end;");
    /* Строка после цепочки — на уровне тела макроса, END макроса — с краю. */
    assert.ok(result.includes("   return x;"), formatted);
    assert.strictEqual(result[result.length - 2], "end;");
});

test("табуляция: выравнивание «=» не съедает код", () => {
    const options = { insertSpaces: false };
    const source = lines(
        "Macro T()", "abc = rs.value(1);", "longname = 2;", "End;"
    );
    const result = FormatCode(source, 4, options);

    assert.strictEqual(result, lines(
        "Macro T()", "\tabc      = rs.value(1);", "\tlongname = 2;", "End;"
    ));
    assert.strictEqual(FormatCode(result, 4, options), result);
});

test("текст строки, продолженной слешом, не меняется", () => {
    const source = lines(
        "Macro T()",
        "sql=\"select 'a,b',  1 \\",
        "  from t  where x=1,2 \\",
        " and y in ('q,w') \"+Name(a,b);",
        "x=1;",
        "End;"
    );

    assert.strictEqual(formatTwice(source, {}), lines(
        "Macro T()",
        "   sql = \"select 'a,b',  1 \\",
        "  from t  where x=1,2 \\",
        " and y in ('q,w') \"+Name(a, b);",
        "   x = 1;",
        "End;"
    ));
});

test("комментарий после «+» и между строками не сбивает продолжение", () => {
    /* formatTwice сама требует, чтобы второй проход ничего не менял. */
    for (const tail of ["// хвост,  ", "/* блок */  ", "// хвост"]) {
        const result = formatTwice(lines(
            "Macro T()", "sql = \"a\" + " + tail, "// пояснение", "\"b\";",
            "x = 1;", "End;"
        ), {}).split(/\r?\n/);

        assert.strictEqual(result[3], "         \"b\";", tail);
        assert.strictEqual(result[4], "   x = 1;", tail);
    }
});
