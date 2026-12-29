"use strict";

const assert = require("assert");
const {
    buildRslTransactionDiagnostics
} = require("../server/out/diagnostics/transactionDiagnostics");
const {
    rslDiagnosticRules
} = require("../server/out/diagnostics/ruleRegistry");
const { assertLinearGrowth } = require("./measure");
const { isFullTestRun } = require("./test-mode");

const { createSymbolTree } = require("./test-helpers");
const { getDefaults } = require("../server/out/defaults");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    buildLocalRslDiagnostics,
    buildRslDiagnostics,
    buildWorkspaceRslDiagnostics
} = require("../server/out/diagnostics");
const {
    RslDiagnosticEngine
} = require("../server/out/diagnostics/diagnosticEngine");
const { test } = require("./helpers/suite");

function createModule(index, uri, source, open = true) {
    return open
        ? index.updateOpenModule(uri, source, 1)
        : index.updateExternalModule(uri, source, 1);
}

/*
 * Обратный слеш в тексте строки — это просто символ.
 *
 * Предупреждение о «неизвестной escape-последовательности» строилось на
 * догадке о закрытом наборе последовательностей, а в реальном коде
 * репозитория такие строки — обычное дело: `\п` внутри русского
 * текста означает ровно то, что написано.
 */
test("обратный слеш в строке не даёт Problems", () => {
    const found = diagnosticsFor([
        "Macro Test()",
        '  Var text = "аресты*\\п*ретензии";',
        '  Var path = "c:\\папка\\файл.txt";',
        "  return text + path;",
        "End;",
        ""
    ].join(String.fromCharCode(10)));

    assert.deepStrictEqual(
        found.map(item => item.code + ': ' + item.message),
        [],
        "в этом тексте ошибок нет"
    );
});

function diagnosticsFor(source, setup, settings) {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles(["file:///main.mac"]);

    if (setup) {
        setup(index);
    }

    const module = createModule(index, "file:///main.mac", source);
    return buildRslDiagnostics(module, index, settings);
}

function engineDiagnosticsFor(source) {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles(["file:///main.mac"]);
    const module = createModule(index, "file:///main.mac", source);

    return new RslDiagnosticEngine().build(module, index);
}

function codes(items) {
    return items.map(item => item.code);
}

test("DEBUGBREAK выдаёт предупреждение", () => {
    const items = diagnosticsFor("Macro Test()\n DebugBreak;\nEnd;");
    const item = items.find(value => value.code === "debugbreak");
    assert.ok(item);
    assert.strictEqual(item.severity, 2);
});

test("ARRAY считается устаревшим, RECORD — нет", () => {
    const items = diagnosticsFor(
        "Array Values: Integer;\nRecord Buffer(\"buffer.dat\") normal mem;"
    );
    const deprecated = items.filter(value => value.code === "deprecated-declaration");
    assert.strictEqual(deprecated.length, 1);
    assert.ok(/ARRAY/.test(deprecated[0].message));
});

test("FILE считается устаревшим и рекомендует Tbfile", () => {
    const items = diagnosticsFor("File Texts(\"texts.dat\") normal txt 120;");
    const item = items.find(value => value.code === "deprecated-declaration");
    assert.ok(item);
    assert.ok(/Tbfile/.test(item.message));
});

test("LOCAL переменная модуля недоступна обычной процедуре", () => {
    const source = [
        "Local Var str;",
        "Macro MyProc1()",
        "  str = \"Hello!\";",
        "End;",
        "Local Macro MyMacro1()",
        "  str = \"Hello!\";",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);
    const violations = items.filter(value =>
        value.code === "local-visibility-violation"
    );
    assert.strictEqual(violations.length, 1);
    assert.strictEqual(violations[0].range.start.line, 2);
});

test("LOCAL свойство класса недоступно обычному методу", () => {
    const source = [
        "Class MyClass",
        "  Var prop1 = 200;",
        "  Local Var lvar = 300;",
        "  Macro Method1()",
        "    println(lvar);",
        "  End;",
        "  Local Macro LocProc()",
        "    println(lvar);",
        "  End;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);
    const violations = items.filter(value =>
        value.code === "local-visibility-violation"
    );
    assert.strictEqual(violations.length, 1);
    assert.strictEqual(violations[0].range.start.line, 4);
});

/*
 * Параметр Macro — не модификатор LOCAL.
 *
 * Внутренне у них одна и та же visibility "local", и правило про LOCAL модуля
 * объявляло параметр внешнего Macro недоступным во вложенном в него Macro —
 * причём сообщением про процедуру инициализации модуля, к которой параметр
 * отношения не имеет. Проверка включается только при наличии в файле хотя бы
 * одного настоящего LOCAL-объявления, поэтому оно здесь обязательно.
 */
test("параметр внешней Macro доступен во вложенной Macro", () => {
    const source = [
        "Local Var кэшМодуля;",
        "Private Macro checkException(субъект_)",
        "  Private Macro checkServkind(ptk)",
        "    if (СрокОбслуживанияКлиента(Субъект_.partyid, ptk) == 0)",
        "      return true;",
        "    End;",
        "    return false;",
        "  End;",
        "  return checkServkind(1);",
        "End;"
    ].join("\n");
    const violations = diagnosticsFor(source).filter(value =>
        value.code === "local-visibility-violation"
    );
    assert.deepStrictEqual(
        violations.map(value => value.message),
        [],
        "Параметр внешней Macro виден вложенной и не является LOCAL модуля"
    );
});

/*
 * `this.имя` — обращение к члену, и правило LOCAL к нему не относится.
 *
 * Разрешение имени намеренно разбирает `this.x` как обычное имя, чтобы
 * находить собственные поля класса. Из-за этого параметр конструктора
 * перекрывал одноимённое свойство родителя: в наследнике RsbParty
 * строка `abs(this.partyid)` объявлялась ошибкой — «локальный объект
 * конструктора», — хотя partyid там свойство базы, доступное любому
 * методу. Настоящая находка в этом же файле сторожит, что правило не
 * выключилось целиком.
 */
test("this.имя членом считается, а не локальным объектом конструктора", () => {
    const source = [
        "Local Var кэшМодуля;",
        "Class (RsbParty) URsbParty(partyid)",
        "  Macro AddOwn(own)",
        "    return Abs(this.partyid) + own;",
        "  End;",
        "  InitRsbParty(partyid);",
        "End;",
        "Private Macro Test()",
        "  return кэшМодуля;",
        "End;"
    ].join(String.fromCharCode(10));
    const violations = diagnosticsFor(source).filter(value =>
        value.code === "local-visibility-violation"
    );

    assert.deepStrictEqual(
        violations.map(value => value.message),
        [
            "кэшМодуля — локальный объект процедуры инициализации модуля; " +
                "доступен только внутри неё и local-процедур того же уровня"
        ],
        "жаловаться можно только на настоящий LOCAL модуля"
    );
});

/*
 * Справка: «Для этих целей служит стандартное свойство RSL-классов
 * _extObj, возвращающее ссылку на внешний объект. Это свойство позволяет
 * переопределять методы базового класса в дочернем и сохраняет
 * возможность вызова методов базового класса».
 */
test("_extObj — стандартное свойство, а не неизвестное имя", () => {
    const source = [
        "Class (TBFile) TBFileEx(name, mode, key)",
        "  InitTBFile(name, mode, key);",
        "  Macro GetDirect(pos)",
        "    return _extObj.GetDirect(pos);",
        "  End;",
        "End;"
    ].join(String.fromCharCode(10));
    const unknown = diagnosticsFor(source, undefined, {
        unknownVariables: "strict"
    }).filter(value =>
        value.code === "unknown-variable" &&
        String(value.data.name) === "_extObj"
    );

    assert.deepStrictEqual(unknown, []);
});

/* Параметр не должен и глушить правило: настоящее нарушение рядом с ним ловится. */
test("параметр Macro не отменяет проверку LOCAL модуля", () => {
    const source = [
        "Local Var str;",
        "Private Macro Outer(параметр_)",
        "  Private Macro Inner(p)",
        "    return параметр_ + p;",
        "  End;",
        "  str = \"Hello!\";",
        "  return Inner(1);",
        "End;"
    ].join("\n");
    const violations = diagnosticsFor(source).filter(value =>
        value.code === "local-visibility-violation"
    );
    assert.strictEqual(
        violations.length,
        1,
        "LOCAL модуля из обычной Private Macro по-прежнему недоступен"
    );
    assert.strictEqual(violations[0].range.start.line, 5);
});

test("Денежная константа без цифр — ошибка", () => {
    const items = diagnosticsFor("Macro Test()\n Var a = $146;\n Var b = $;\nEnd;");
    assert.strictEqual(
        items.filter(value => value.code === "invalid-money-constant").length,
        1
    );
});

/*
 * Норма «имя макрофайла не длиннее 24 символов» современным RSL не
 * проверяется: модули из 29 символов работают в проде. Правило выключено,
 * пока его не включат настройкой.
 */
test("длинное имя macro-файла по умолчанию не проверяется", () => {
    const index = new WorkspaceIndex();
    const longName = "a".repeat(25);
    const uri = `file:///${longName}.mac`;
    index.registerWorkspaceFiles([uri]);
    const module = createModule(index, uri, "Macro Test()\nEnd;");
    const items = buildRslDiagnostics(module, index);
    assert.ok(!items.some(value => value.code === "macro-file-name-too-long"));
});

test("длинное имя macro-файла проверяется, если правило включено", () => {
    const index = new WorkspaceIndex();
    const longName = "a".repeat(25);
    const uri = `file:///${longName}.mac`;
    index.registerWorkspaceFiles([uri]);
    const module = createModule(index, uri, "Macro Test()\nEnd;");
    const items = buildRslDiagnostics(module, index, {
        rules: { "macro-file-name-too-long": "error" }
    });
    const item = items.find(value => value.code === "macro-file-name-too-long");
    assert.ok(item);
    assert.strictEqual(item.severity, 1);
});

test("Специализированные ссылочные типы считаются устаревшими", () => {
    const source = [
        "Macro Test()",
        "  Var a: BtFileRef;",
        "  Var b: StrucRef;",
        "  Var c: ArrayRef;",
        "  Var d: TxtFileRef;",
        "  Var e: DbfFileRef;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);
    const deprecated = items.filter(value => value.code === "deprecated-declaration");
    assert.strictEqual(deprecated.length, 5);
    assert.ok(deprecated.every(item => /обобщённый объект/.test(item.message)));
});

test("Неиспользуемая локальная переменная выдаёт предупреждение", () => {
    const items = diagnosticsFor("Macro Test()\n Var unused;\nEnd;");
    const item = items.find(value => value.code === "unused-declaration");
    assert.ok(item);
    assert.strictEqual(item.severity, 2);
});

test("Использованная переменная не помечается", () => {
    const items = diagnosticsFor([
        "Macro Test()",
        " Var value;",
        " value = 1;",
        "End;"
    ].join("\n"));
    assert.ok(!codes(items).includes("unused-declaration"));
});

test("Передача локальной переменной через @ считается использованием", () => {
    const items = diagnosticsFor([
        "Macro Test(getrecive)",
        " Var opendate, proldate;",
        " GetDepositorInfo(getrecive, @opendate, @proldate);",
        "End;"
    ].join("\n"));
    const unusedMessages = items
        .filter(item => item.code === "unused-declaration")
        .map(item => item.message.toLowerCase());

    assert.ok(!unusedMessages.some(message => message.includes("opendate")));
    assert.ok(!unusedMessages.some(message => message.includes("proldate")));
});

test("SPNAME допустим в объявлении VAR", () => {
    const items = diagnosticsFor([
        "Private Var {oper};",
        "Private Var {OurBank};",
        "Macro Test()",
        " result = {oper} + {OurBank};",
        "End;"
    ].join("\n"));

    assert.ok(!items.some(item =>
        item.code === "expected-variable-name"
    ));
    assert.ok(!items.some(item =>
        item.code === "unused-declaration" &&
        /\\{oper\\}|\\{ourbank\\}/i.test(item.message)
    ));
});

test("Использование переменной до объявления является ошибкой", () => {
    const items = diagnosticsFor([
        "Macro Test()",
        " value = 1;",
        " Var value;",
        "End;"
    ].join("\n"));
    const item = items.find(value => value.code === "use-before-declaration");
    assert.ok(item);
    assert.strictEqual(item.severity, 1);
});

test("«else if» в одной строке повторным ELSE не считается", () => {
    /*
     * Внутренний IF после ELSE — свой блок со своим END. Пока слово
     * после ELSE предложения не начинало, он не считался: второй ELSE
     * приписывался внешнему IF, а последний END оказывался лишним. На
     * файле поставки от этого разъезжались границы всего класса, и
     * дальше сыпались «Идентификатор … не определён».
     */
    const items = diagnosticsFor([
        "Macro Test(Col, Width)",
        "  if (NOT ValType(Width))",
        "       if (ValType(Col) == V_INTEGER)",
        "            return 1;",
        "       else return 2;",
        "       end;",
        "  else if (ValType(Col) == V_INTEGER)",
        "            Width = 3;",
        "       else Width = 4;",
        "       end;",
        "       return Width;",
        "  end;",
        "End;"
    ].join("\n"));

    assert.deepStrictEqual(
        codes(items).filter(code =>
            code === "duplicate-else" || code === "extra-end" ||
            code === "missing-end"),
        [],
        "блоки сбалансированы: " + codes(items).join(", ")
    );
});

test("Повторный ELSE является ошибкой", () => {
    const items = diagnosticsFor([
        "Macro Test()",
        " If ready",
        " Else",
        " Else",
        " End;",
        "End;"
    ].join("\n"));
    assert.ok(codes(items).includes("duplicate-else"));
});

test("Известный неиспользуемый модуль выдаёт предупреждение", () => {
    const items = diagnosticsFor(
        "Import common;\nMacro Test()\nEnd;",
        index => createModule(
            index,
            "file:///common.mac",
            "Macro Shared()\nEnd;",
            false
        )
    );
    const item = items.find(value => value.code === "unused-import");
    assert.ok(item);
    assert.strictEqual(item.severity, 2);
});

test("Неизвестный модуль базовой поставки не считается ошибкой", () => {
    const items = diagnosticsFor(
        "Import InsCarryDoc;\nMacro Test()\nEnd;"
    );
    assert.ok(!codes(items).includes("missing-import"));
    assert.ok(!items.some(item => /не найден в проекте/i.test(item.message)));
});

test("Использованный импорт не помечается", () => {
    const items = diagnosticsFor(
        [
            "Import common;",
            "Macro Test()",
            " Shared();",
            "End;"
        ].join("\n"),
        index => createModule(
            index,
            "file:///common.mac",
            "Macro Shared()\nEnd;",
            false
        )
    );
    assert.ok(!codes(items).includes("unused-import"));
});

test("Неоднозначная ссылка из двух Import — предупреждение", () => {
    const items = diagnosticsFor(
        [
            "Import first, second;",
            "Macro Test()",
            " Shared();",
            "End;"
        ].join("\n"),
        index => {
            createModule(index, "file:///first.mac", "Macro Shared()\nEnd;", false);
            createModule(index, "file:///second.mac", "Macro Shared()\nEnd;", false);
        }
    );
    const item = items.find(value => value.code === "ambiguous-reference");
    assert.ok(item);
    /* После трансляции макрос работает: уровень тот же, что у conflicting-import. */
    assert.strictEqual(item.severity, 2);
    assert.ok(item.message.includes("first.mac"));
    assert.ok(item.message.includes("second.mac"));
});

test("Общесистемная спецпеременная {oper} не считается неоднозначной", () => {
    const source = [
        "Import first, second;",
        "Macro Test(order)",
        " If(not ЗаведующийКассы(order.fncash, {oper}))",
        " End;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source, index => {
        createModule(index, "file:///first.mac", "Macro oper()\nEnd;", false);
        createModule(index, "file:///second.mac", "Macro oper()\nEnd;", false);
    });

    assert.ok(!items.some(item =>
        item.code === "ambiguous-reference" &&
        /oper/i.test(item.message)
    ));
});

test("Общесистемные спецпеременные имеют документированные типы", () => {
    const expectedTypes = new Map([
        ["oper", "Integer"],
        ["curdate", "Date"],
        ["BPromUse", "Bool"],
        ["MFO_Bank", "String"],
        ["BranchCurDate", "String"]
    ]);

    for (const [name, expectedType] of expectedTypes) {
        const variable = getDefaults().find(`{${name}}`);
        assert.ok(variable, `Не найдена спецпеременная ${name}`);
        assert.strictEqual(variable.typeName, expectedType);
        assert.strictEqual(variable.completionItem.insertText, `{${name}}`);
    }
});

test("Обычное имя oper без фигурных скобок всё ещё проверяется", () => {
    const source = [
        "Import first, second;",
        "Macro Test()",
        " oper();",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source, index => {
        createModule(index, "file:///first.mac", "Macro oper()\nEnd;", false);
        createModule(index, "file:///second.mac", "Macro oper()\nEnd;", false);
    });

    assert.ok(items.some(item =>
        item.code === "ambiguous-reference" &&
        /oper/i.test(item.message)
    ));
});

test("Верхнеуровневый END завершает unit без ошибки extra-end", () => {
    const items = diagnosticsFor([
        "Private Var {oper};",
        "{oper} = 1;",
        "End;",
        "Println(\"этот код не выполняется\");"
    ].join("\n"));

    assert.ok(!items.some(item => item.code === "extra-end"));
    assert.ok(items.some(item =>
        item.code === "unreachable-after-unit-end" &&
        /не выполняется/i.test(item.message)
    ));
});

test("Текст после конструкции END, тут конец помечается недостижимым", () => {
    const items = diagnosticsFor([
        "Println(\"start\");",
        "End, тут конец"
    ].join("\n"));

    assert.ok(!items.some(item => item.code === "extra-end"));
    assert.ok(items.some(item =>
        item.code === "unreachable-after-unit-end"
    ));
});

/*
 * Хвост после END единицы интерпретатор не читает: весь он одно серое
 * сообщение, а ошибки лексера в нём не выдаются (custom/Pars_symbF3.mac,
 * Mac/nbrkisoutl.mac).
 */
test("хвост после END единицы гасится целиком, ошибки в нём не выдаются", () => {
    const source = [
        "Println(\"start\");",
        "End;",
        "Println(\"не выполняется\");",
        "x = \"незакрытая строка",
        "/* незакрытый комментарий"
    ].join("\n");
    const items = engineDiagnosticsFor(source);
    const tail = items.filter(item => item.code === "unreachable-after-unit-end");

    assert.deepStrictEqual(codes(items), ["unreachable-after-unit-end"]);
    assert.strictEqual(tail[0].severity, 2);
    assert.deepStrictEqual(tail[0].tags, [1]);
    assert.deepStrictEqual(tail[0].range.start, { line: 2, character: 0 });
    assert.deepStrictEqual(tail[0].range.end, { line: 4, character: 25 });
});

test("одни комментарии после END единицы — подсказка, не предупреждение", () => {
    const items = engineDiagnosticsFor([
        "Println(\"start\");",
        "End;",
        "/* незакрытый комментарий",
        "  после END"
    ].join("\n"));

    assert.deepStrictEqual(codes(items), ["unreachable-after-unit-end"]);
    assert.strictEqual(items[0].severity, 4);
    assert.deepStrictEqual(items[0].tags, [1]);
});

test("пробелы после END единицы сообщения не дают", () => {
    const items = engineDiagnosticsFor("Println(\"start\");\nEnd;\n\n   \n");
    assert.deepStrictEqual(codes(items), []);
});

test("тело процедуры и класса в одной строке с заголовком", () => {
    const sources = [
        "class C() macro M(x) return x; end; end;",
        "class (B) C() macro M(x) return x; end; end;\nclass B() end;",
        "macro M(a) if (a) return 1; end; end;\nM(1);"
    ];

    for (const source of sources) {
        const found = codes(engineDiagnosticsFor(source)).filter(code =>
            code === "extra-end" || code === "missing-end"
        );
        assert.deepStrictEqual(found, [], source);
    }
});

/*
 * По справке RSL у TXTFILE и DBFFILE физическое имя можно не указывать —
 * тогда файл открывают явным Open (cb/bicdirin.mac). У файла словаря имя
 * таблицы обязательно.
 */
test("пустое имя файла допустимо у TXT и DBF", () => {
    assert.ok(!codes(engineDiagnosticsFor("file F(\"\") txt;"))
        .includes("expected-file-name"));
    assert.ok(!codes(engineDiagnosticsFor("file F(\"\") dbf;"))
        .includes("expected-file-name"));
    assert.ok(codes(engineDiagnosticsFor("file F(\"\");"))
        .includes("expected-file-name"));
});

/*
 * null — глобальная переменная со специальным значением, this вне класса —
 * обычное имя: интерпретатор такие параметры принимает.
 */
test("параметры null и this — не ошибка разбора", () => {
    const withNull = engineDiagnosticsFor("macro M(null) return null; end;\nM(1);");
    assert.ok(!codes(withNull).includes("expected-parameter"));
    assert.deepStrictEqual(
        withNull
            .filter(item => item.code === "special-name-parameter")
            .map(item => item.severity),
        [2]
    );

    const thisOutside = engineDiagnosticsFor("macro M(this) return this; end;\nM(1);");
    assert.deepStrictEqual(codes(thisOutside), []);

    const thisInClass = engineDiagnosticsFor(
        "class C()\n  macro M(this) return 1; end;\nend;"
    );
    assert.ok(codes(thisInClass).includes("special-name-parameter"));
    assert.ok(!codes(thisInClass).includes("expected-parameter"));
});

/*
 * `var a1, a2, ;`, `var , b1;`, `var c1,, c2;` интерпретатор принимает и
 * исполняет. Пустой элемент — предупреждение с исправлением; в списке
 * констант (не проверено на интерпретаторе) — по-прежнему ошибка.
 */
test("пустой элемент в списке VAR — предупреждение", () => {
    for (const source of [
        "var a1, a2, ;\na1 = a2;",
        "var , b1;\nb1 = 1;",
        "var c1,, c2;\nc1 = c2;"
    ]) {
        const items = engineDiagnosticsFor(source);
        assert.deepStrictEqual(codes(items), ["empty-declarator"], source);
        assert.strictEqual(items[0].severity, 2, source);
    }

    /*
     * ARRAY и CONST — так же (проверено на интерпретаторе:
     * `ARRAY a1, a2, ;`, `ARRAY b1,, b2;`, `ARRAY , c1;`,
     * `const k1 = 1, k2 = 2, ;`).
     */
    for (const source of [
        "array a1, a2, ;\na1(0) = a2(0);",
        "array b1,, b2;\nb1(0) = b2(0);",
        "array , c1;\nc1(0) = 1;",
        "const k1 = 1, k2 = 2, ;\nprintln(k1, k2);"
    ]) {
        /* ARRAY устарел сам по себе: это другое правило. */
        const items = engineDiagnosticsFor(source)
            .filter(item => item.code !== "deprecated-declaration");
        assert.deepStrictEqual(codes(items), ["empty-declarator"], source);
        assert.strictEqual(items[0].severity, 2, source);
    }
});

test("var; — предупреждение, const; — ошибка", () => {
    /* `var;` в макросе интерпретатор принимает: проверено. */
    const empty = engineDiagnosticsFor(
        "macro M(x)\nvar;\n    return x + 1;\nend;\nM(1);"
    );

    assert.deepStrictEqual(codes(empty), ["empty-declaration"]);
    assert.strictEqual(empty[0].severity, 2);
    /* Исправление «удалить ','» к нему не предлагается. */
    assert.ok(!codes(engineDiagnosticsFor("const;"))
        .includes("empty-declaration"));
    assert.ok(codes(engineDiagnosticsFor("const;"))
        .includes("expected-variable-name"));
});

test("Стандартные типы RSL не считаются неоднозначными ссылками", () => {
    const standardTypes = [
        "Integer",
        "Double",
        "DoubleL",
        "String",
        "Bool",
        "Date",
        "Time",
        "DateTime",
        "MemAddr",
        "ProcRef",
        "MethodRef",
        "Decimal",
        "Numeric",
        "Money",
        "MoneyL",
        "SpecVal"
    ];
    const importedDeclarations = standardTypes
        .map(typeName => `Macro ${typeName}()\nEnd;`)
        .join("\n");
    const typedVariables = standardTypes
        .map((typeName, index) =>
            `private var value${index}:${typeName};`
        );
    const source = [
        "Import first, second;",
        ...typedVariables,
        "Macro Test(value:String):String",
        ' return "";',
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source, index => {
        createModule(
            index,
            "file:///first.mac",
            importedDeclarations,
            false
        );
        createModule(
            index,
            "file:///second.mac",
            importedDeclarations,
            false
        );
    });

    assert.ok(!items.some(item =>
        item.code === "ambiguous-reference" &&
        standardTypes.some(typeName =>
            item.message.toLowerCase().includes(typeName.toLowerCase())
        )
    ));
});

test("ValType и его стандартные коды не считаются неоднозначными", () => {
    const builtinNames = [
        "ValType",
        "V_UNDEF",
        "V_INTEGER",
        "V_MONEY",
        "V_DECIMAL",
        "V_DOUBLE",
        "V_STRING",
        "V_BOOL",
        "V_DATE",
        "V_TIME",
        "V_DTTM",
        "V_FILE",
        "V_STRUC",
        "V_ARRAY",
        "V_TXTFILE",
        "V_DBFFILE",
        "V_PROC",
        "V_R2M",
        "V_MEMADDR"
    ];
    const importedDeclarations = builtinNames
        .map(name => `Macro ${name}()\nEnd;`)
        .join("\n");
    const source = [
        "Import first, second;",
        "Macro Test(value)",
        " result = ValType(value);",
        " If result==V_STRING",
        " End;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source, index => {
        createModule(
            index,
            "file:///first.mac",
            importedDeclarations,
            false
        );
        createModule(
            index,
            "file:///second.mac",
            importedDeclarations,
            false
        );
    });

    assert.ok(!items.some(item =>
        item.code === "ambiguous-reference" &&
        builtinNames.some(name =>
            item.message.toLowerCase().includes(name.toLowerCase())
        )
    ));
});

test("Локальное объявление снимает неоднозначность Import", () => {
    const items = diagnosticsFor(
        [
            "Import first, second;",
            "Macro Shared()",
            "End;",
            "Macro Test()",
            " Shared();",
            "End;"
        ].join("\n"),
        index => {
            createModule(index, "file:///first.mac", "Macro Shared()\nEnd;", false);
            createModule(index, "file:///second.mac", "Macro Shared()\nEnd;", false);
        }
    );
    assert.ok(!codes(items).includes("ambiguous-reference"));
});

test("Отдельную диагностику можно отключить", () => {
    const items = diagnosticsFor(
        "Macro Test()\n DebugBreak;\n Var unused;\nEnd;",
        undefined,
        {
            debugBreak: false,
            unusedVariables: false
        }
    );
    assert.ok(!codes(items).includes("debugbreak"));
    assert.ok(!codes(items).includes("unused-declaration"));
});

test("Общий выключатель очищает диагностику", () => {
    const items = diagnosticsFor(
        "Macro Test()\n DebugBreak;\nEnd;",
        undefined,
        { enabled: false }
    );
    assert.deepStrictEqual(items, []);
});

test("maxProblems ограничивает список", () => {
    const items = diagnosticsFor(
        "Macro Test()\n DebugBreak;\n Var a, b, c;\nEnd;",
        undefined,
        { maxProblems: 1 }
    );
    assert.strictEqual(items.length, 1);
});

test("Ключевые слова IF и VAR не считаются переменными", () => {
    const source = [
        "Macro Test()",
        "    If ready",
        "        Var value;",
        "        value = 1;",
        "    End;",
        "End;"
    ].join("\n");
    const diagnostics = diagnosticsFor(source);
    const messages = diagnostics.map(item => item.message.toLowerCase());

    assert.ok(!messages.includes("переменная if используется до объявления"));
    assert.ok(!messages.includes("переменная var используется до объявления"));
});

test("FOR объявляет только первый аргумент после VAR", () => {
    const source = [
        "Macro Test(tag)",
        "    for (Var x, 0, tag.getElementsByTagName(\"Info/Balances\").Item(0).childNodes.Length - 1, 1)",
        "        x = x + 1;",
        "    end;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);

    assert.ok(!items.some(item =>
        item.code === "duplicate-declaration" && /tag/i.test(item.message)
    ));
    assert.ok(!items.some(item =>
        item.code === "unused-declaration" && /переменная x/i.test(item.message)
    ));
});

test("Индекс массива считается использованием переменной цикла", () => {
    const source = [
        "Macro Contains(accounts, num, w4accCnt)",
        "    for (Var i, 0, w4accCnt - 1, 1)",
        "        if (accounts[i].number == num)",
        "            return true;",
        "        end;",
        "    end;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);

    assert.ok(!items.some(item =>
        item.code === "unused-declaration" && /переменная i/i.test(item.message)
    ));
});

test("FOR по массиву объявляет элемент цикла", () => {
    const source = [
        "Macro Process(Accounts)",
        "    for (Var account, Accounts)",
        "        account.Process();",
        "    end;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);

    assert.ok(!items.some(item =>
        item.code === "unused-declaration" && /переменная account/i.test(item.message)
    ));
});

test("Поле класса в индексированном присваивании не становится локальной переменной", () => {
    const source = [
        "Private class CBlockInfo(tag)",
        "    Var BlockSum = TArray();",
        "    Macro Parse(xml)",
        "        for (Var x, 0, 1, 1)",
        "            BlockSum[BlockSum.Size] = xml.Item(x);",
        "        end;",
        "    End;",
        "End;"
    ].join("\n");
    const items = diagnosticsFor(source);

    assert.ok(!items.some(item =>
        item.code === "unused-declaration" && /BlockSum/i.test(item.message)
    ));
    assert.ok(!items.some(item =>
        item.code === "duplicate-declaration" && /BlockSum/i.test(item.message)
    ));
});

test("Верхнеуровневый ONERROR не скрывает структурные ошибки", () => {
    const onErrorItems = diagnosticsFor([
        "Macro Test()",
        "End;",
        "OnError(err)",
        "  Return err.Message;"
    ].join("\n"));
    assert.ok(!onErrorItems.some(item =>
        String(item.code || "").toLowerCase() === "onerror-outside-macro"
    ));

    const missingEndItems = diagnosticsFor(
        "If (true)\n  Var value;"
    );
    assert.ok(missingEndItems.some(item =>
        String(item.code || "").toLowerCase().includes("end")
    ));
});

test("ONERROR проверяется по допустимой области и количеству", () => {
    const nested = diagnosticsFor([
        "Macro Test()",
        "  If (true)",
        "    OnError()",
        "  End;",
        "End;"
    ].join("\n"));
    assert.ok(nested.some(item =>
        item.code === "invalid-onerror-context"
    ));

    const duplicate = diagnosticsFor([
        "Macro Test()",
        "OnError(first)",
        "  OnError(second)",
        "End;"
    ].join("\n"));
    assert.ok(duplicate.some(item =>
        item.code === "duplicate-onerror"
    ));
});

/** Неиспользуемые параметры так, как их видит пользователь. */
function unusedParameters(lines) {
    const index = new WorkspaceIndex();
    const uri = "file:///setparm.mac";
    index.registerWorkspaceFiles([uri]);
    const opened = index.updateOpenModule(
        uri,
        lines.join(String.fromCharCode(10)) + String.fromCharCode(10),
        1
    );
    const engine = new RslDiagnosticEngine();

    return [
        ...engine.buildLocal(opened, index),
        ...engine.buildWorkspace(opened, index)
    ]
        .filter(item => item.code === "unused-declaration")
        .map(item => item.message)
        .filter(message => /^Параметр /.test(message))
        .map(message => message.replace("Параметр ", "").split(" ")[0]);
}

test("SetParm отмечает позиционный параметр использованным", () => {
    /*
     * `SetParm(1, res)` записывает значение во второй параметр вызова: имя
     * параметра в тексте не встречается, но он — часть выходного контракта.
     */
    assert.deepStrictEqual(
        unusedParameters([
            "Macro Handler(pTypeClient, pClient, pResult)",
            "  Var res = 1;",
            "  SetParm(1, res);",
            "End;"
        ]),
        ["pResult"],
        "второй параметр отдан наружу, и первый перед ним не убрать"
    );
});

test("имя в OnError использовано, даже если его не читают", () => {
    const run = name => {
        const index = new WorkspaceIndex();
        const opened = index.updateOpenModule("file:///onerror.mac", [
            "Macro Test()",
            "  Var e, other;",
            "  Run();",
            `OnError(${name})`,
            "  return false;",
            "End;",
            ""
        ].join("\n"), 1);

        return new RslDiagnosticEngine().buildLocal(opened, index)
            .filter(item => item.code === "unused-declaration")
            .map(item => item.data.name);
    };

    assert.deepStrictEqual(run("e"), ["other"]);
    assert.deepStrictEqual(run("err"), ["e", "other"]);
});

test("SetParm с вычисленным номером снимает проверку параметров", () => {
    assert.deepStrictEqual(
        unusedParameters([
            "Macro Handler(pTypeClient, pClient, pResult)",
            "  Var res = 1;",
            "  Var at = 2;",
            "  SetParm(at, res);",
            "End;"
        ]),
        [],
        "какой параметр заполняется — неизвестно, значит молчим обо всех"
    );
});

test("своя SetParm и obj.SetParm на проверку не влияют", () => {
    assert.deepStrictEqual(
        unusedParameters([
            "Macro SetParm(a, b)",
            "  return a;",
            "End;",
            "Macro Handler(pTypeClient, pClient, pResult)",
            "  Var res = 1;",
            "  SetParm(2, res);",
            "End;"
        ]),
        ["b", "pTypeClient", "pClient", "pResult"],
        "встроенная SetParm тут перекрыта своей процедурой"
    );
    assert.deepStrictEqual(
        unusedParameters([
            "Macro Handler(pTypeClient, pClient, pResult)",
            "  Var obj = 1;",
            "  Var res = 2;",
            "  obj.SetParm(2, res);",
            "End;"
        ]),
        ["pTypeClient", "pClient", "pResult"],
        "член объекта с тем же именем к параметрам отношения не имеет"
    );
});

test("SetParm вложенной Macro не отмечает параметры внешней", () => {
    assert.deepStrictEqual(
        unusedParameters([
            "Macro Outer(pOuterOne, pOuterTwo, pOuterThree)",
            "  Macro Inner(pInner)",
            "    Var res = 1;",
            "    SetParm(0, res);",
            "  End;",
            "  return Inner(1);",
            "End;"
        ]),
        ["pOuterOne", "pOuterTwo", "pOuterThree"],
        "заполняется параметр вложенной процедуры, а не внешней"
    );
});

test("SetParm с выражением, пустым и неверным номером", () => {
    const handler = body => [
        "Macro Handler(p0, p1, p2)",
        "  Var value = 1;",
        ...body,
        "End;"
    ];

    /* Выражение: какой параметр заполняется — станет ясно при исполнении. */
    assert.deepStrictEqual(
        unusedParameters(handler([
            "  Var at = 0;",
            "  SetParm(2 + at, value);"
        ])),
        []
    );

    /*
     * Пустой, незавершённый, отрицательный и слишком большой номер ничего не
     * подавляют: по неполному тексту диагностику снимать нельзя.
     */
    for (const call of [
        "  SetParm();",
        "  SetParm(, value);",
        "  SetParm(-1, value);",
        "  SetParm(9, value);",
        "  SetParm(2"
    ]) {
        assert.deepStrictEqual(
            unusedParameters(handler([call])),
            ["p0", "p1", "p2"],
            call.trim()
        );
    }
});

test("одноимённая процедура из модуля не считается SetParm", () => {
    const index = new WorkspaceIndex();
    const uri = "file:///setparm-import.mac";
    const lib = "file:///setparm-lib.mac";
    index.registerWorkspaceFiles([uri, lib]);
    index.updateExternalModule(
        lib,
        [
            "Macro SetParm(num, value)",
            "  return num;",
            "End;",
            ""
        ].join(String.fromCharCode(10)),
        1
    );
    const opened = index.updateOpenModule(
        uri,
        [
            "Import setparm-lib;",
            "Macro Handler(p0, p1, p2)",
            "  Var value = 1;",
            "  SetParm(2, value);",
            "End;",
            ""
        ].join(String.fromCharCode(10)),
        1
    );
    const engine = new RslDiagnosticEngine();
    const found = [
        ...engine.buildLocal(opened, index),
        ...engine.buildWorkspace(opened, index)
    ]
        .filter(item => item.code === "unused-declaration")
        .map(item => item.message)
        .filter(message => /^Параметр /.test(message));

    assert.strictEqual(
        found.length,
        3,
        "вызвана процедура модуля, а не встроенная: " + found.join("; ")
    );
});

test("метод класса с именем SetParm не считается встроенным", () => {
    /*
     * Внутри класса имя разрешается в его собственный метод, а он к
     * параметрам вызова отношения не имеет: подавлять предупреждения нельзя.
     */
    assert.deepStrictEqual(
        unusedParameters([
            "Class TWorker()",
            "  Macro SetParm(num, value)",
            "    return num;",
            "  End;",
            "  Macro Handler(p0, p1, p2)",
            "    Var value = 1;",
            "    SetParm(2, value);",
            "  End;",
            "End;"
        ]).filter(name => /^p/.test(name)),
        ["p0", "p1", "p2"]
    );

    /* Без своего метода в том же классе работает встроенная. */
    assert.deepStrictEqual(
        unusedParameters([
            "Class TWorker()",
            "  Macro Handler(p0, p1, p2)",
            "    Var value = 1;",
            "    SetParm(1, value);",
            "  End;",
            "End;"
        ]),
        ["p2"]
    );
});

test("SetParm вне процедуры ничьих параметров не отмечает", () => {
    /*
     * Вызов стоит между процедурами: заполнять параметры ему нечего. Прежде
     * такой вызов заставлял обходить назад все процедуры файла — на файле с
     * шестнадцатью тысячами вызовов это давало квадратичный рост.
     */
    assert.deepStrictEqual(
        unusedParameters([
            "Macro Handler(p0, p1, p2)",
            "  Var value = 1;",
            "  return value;",
            "End;",
            "SetParm(2, 1);"
        ]),
        ["p0", "p1", "p2"]
    );
});

test("подключённая ExecSql стала показом — ошибка запроса уходит", () => {
    const index = new WorkspaceIndex();
    const main = "file:///d%3A/sql/main.mac";
    const lib = "file:///d%3A/sql/lib.mac";
    const engine = new RslDiagnosticEngine();
    const found = () => engine.buildLocal(index.getModule(main), index)
        .filter(({ code }) => code === "sql-syntax").length;
    const body = line => `Macro ExecSql(text, params)\n  ${line}\nEnd;\n`;

    index.registerWorkspaceFiles([main, lib]);
    index.updateOpenModule(lib, body("cmd = RsdCommand(text);"), 1);
    index.updateOpenModule(
        main, 'Import lib;\nExecSql("select 1, from dual");\n', 1
    );
    assert.strictEqual(found(), 1);
    /* Вызывающий файл не трогали. */
    index.updateOpenModule(lib, body("MsgBox(text);"), 2);
    assert.strictEqual(found(), 0);
    assert.ok(rslDiagnosticRules("local")
        .find(({ id }) => id === "sqlParameters").depends.closure);
});

test("много вызовов SetParm вне процедур — рост линейный", () => {
    if (!isFullTestRun()) {
        /* Замер времени — в полном наборе: см. tests/test-mode.js. */
        return;
    }

    const sample = count => {
        const lines = [];

        for (let index = 0; index < count; index++) {
            lines.push(
                "Macro Proc" + index + "(p0, p1, p2)",
                "  Var value = 1;",
                "  return value;",
                "End;",
                "SetParm(1, " + index + ");",
                ""
            );
        }

        return lines.join(String.fromCharCode(10));
    };
    /* Готовые контексты: см. соседний замер роста. */
    const engine = new RslDiagnosticEngine();
    const prepared = new Map([1000, 4000].map(count => {
        const index = new WorkspaceIndex();
        const uri = "file:///setparm-top.mac";
        index.registerWorkspaceFiles([uri]);

        return [count, {
            index,
            opened: index.updateOpenModule(uri, sample(count), 1)
        }];
    }));
    const measure = count => {
        const context = prepared.get(count);

        engine.buildLocal(context.opened, context.index);
    };
    assertLinearGrowth(
        assert,
        measure,
        1000,
        4000,
        "вчетверо больше: вызовов вне процедур"
    );
});

test("транзакция: цепочка вызовов — рост линейный", () => {
    if (!isFullTestRun()) {
        return;
    }

    /* Закрывает транзакцию последний, а узнать об этом обязан первый. */
    const chains = new Map([800, 1600].map(count => [count, createModule(
        new WorkspaceIndex(),
        "file:///chain.mac",
        Array.from({ length: count }, (_, at) =>
            `Macro P${at}()\n  ${at === count - 1
                ? "BeginTrans();\n  CommitTrans"
                : "P" + (at + 1)}();\nEnd;`).join("\n")
    )]));

    assertLinearGrowth(
        assert,
        count => buildRslTransactionDiagnostics(chains.get(count)),
        800,
        1600,
        "цепочка закрывающих макросов"
    );
});

test("много процедур с SetParm — рост линейный", () => {
    if (!isFullTestRun()) {
        /* Замер времени — в полном наборе: см. tests/test-mode.js. */
        return;
    }

    const sample = count => {
        const lines = [];

        for (let index = 0; index < count; index++) {
            lines.push(
                "Macro Proc" + index + "(p0, p1, p2)",
                "  Var value = 1;",
                "  SetParm(2, value);",
                "End;",
                ""
            );
        }

        return lines.join(String.fromCharCode(10));
    };
    /* Готовые контексты: см. соседний замер роста. */
    const engine = new RslDiagnosticEngine();
    const prepared = new Map([1000, 4000].map(count => {
        const index = new WorkspaceIndex();
        const uri = "file:///setparm-many.mac";
        index.registerWorkspaceFiles([uri]);

        return [count, {
            index,
            opened: index.updateOpenModule(uri, sample(count), 1)
        }];
    }));
    const measure = count => {
        const context = prepared.get(count);

        engine.buildLocal(context.opened, context.index);
    };
    assertLinearGrowth(
        assert,
        measure,
        1000,
        4000,
        "вчетверо больше: процедур"
    );
});

test("Diagnostic engine подключает правила через реестр и применяет лимит", () => {
    const source = "Macro Test()\nEnd;";
    const index = new WorkspaceIndex();
    const indexedModule = createModule(
        index,
        "file:///registry.mac",
        source
    );
    const engine = new RslDiagnosticEngine();
    engine.register({
        id: "custom-test",
        run: () => [{
            code: "custom-test",
            message: "custom",
            severity: 2,
            range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 1 }
            }
        }]
    });

    const diagnostics = engine.build(
        indexedModule,
        index,
        { maxProblems: 1 }
    );
    assert.strictEqual(diagnostics.length, 1);
    assert.strictEqual(diagnostics[0].code, "custom-test");
    assert.throws(() =>
        engine.register({ id: "custom-test", run: () => [] })
    );
});

test("Workspace-фаза не повторяет parser и локальные диагностики", () => {
    const index = new WorkspaceIndex();
    const module = index.updateOpenModule(
        "file:///split.mac",
        "Macro Broken()\n  Var unused;",
        1
    );
    const local = buildLocalRslDiagnostics(module, index);
    const workspaceOnly = buildWorkspaceRslDiagnostics(module, index);
    assert.ok(local.some(item => item.code === "missing-end"));
    assert.ok(!workspaceOnly.some(item => item.code === "missing-end"));
    assert.ok(!workspaceOnly.some(item => item.code === "unused-declaration"));
});

/*
 * Обращение к члену переменной, объявленной скалярным типом.
 *
 * Объявление типа в RSL — это приведение: у `Var sql: String` результат любого
 * присваивания приводится к строке, а у строки нет ни свойств, ни методов.
 */
const RECORDSET_SOURCE = [
    "Class Recordset",
    "  Macro MoveNext()",
    "  End;",
    "End;"
].join("\n");

test("обращение к члену строки — ошибка", () => {
    const source = [
        RECORDSET_SOURCE,
        "Macro Test(DocKind, id)",
        "    Var sql: String;",
        "    sql = \"select t_id_operation from doproper_dbt\";",
        "    sql = ExecSqlSelect (sql, MakeArray (SqlParam (\"kind\", DocKind)));",
        "    If (sql.MoveNext())",
        "        msgbox(\"1111\");",
        "    End;",
        "End;"
    ].join("\n");
    const index = new WorkspaceIndex();
    const module = index.updateOpenModule("file:///scalar.mac", source, 1);
    const found = buildRslDiagnostics(module, index)
        .filter(item => item.code === "member-on-scalar-type");

    assert.strictEqual(found.length, 1, JSON.stringify(found));
    assert.strictEqual(found[0].severity, 1, "Это ошибка, а не подсказка");
    assert.ok(
        /sql.*String.*MoveNext/.test(found[0].message),
        found[0].message
    );

    /* Подчёркивается имя члена, а не вся строка. */
    const memberStart = source.indexOf("sql.MoveNext") + 4;
    const lineStart = source.lastIndexOf("\n", memberStart) + 1;
    assert.strictEqual(
        found[0].range.start.character,
        memberStart - lineStart
    );
});

test("объявления без приведения к скаляру ошибкой не считаются", () => {
    const legal = [
        "    Var sql;",
        "    Var sql: Variant;",
        "    Var sql = \"aaa\";",
        "    Var sql: Object;",
        "    Var sql: Recordset;"
    ];

    for (const declaration of legal) {
        const source = [
            RECORDSET_SOURCE,
            "Macro Test()",
            declaration,
            "    sql = Recordset ();",
            "    If (sql.MoveNext())",
            "    End;",
            "End;"
        ].join("\n");
        const index = new WorkspaceIndex();
        const module = index.updateOpenModule("file:///legal.mac", source, 1);

        assert.deepStrictEqual(
            buildRslDiagnostics(module, index)
                .filter(item => item.code === "member-on-scalar-type")
                .map(item => item.message),
            [],
            `Декларация ${declaration.trim()} обращение к члену допускает`
        );
    }
});

/*
 * Тело блока начинается сразу за скобкой условия — и в той же строке.
 * Внутренний IF прежде не считался, его END закрывал внешний блок, и на
 * последнем END выходил «Лишний END» (Depositr/restbal_ext.mac).
 */
test("вложенный блок в одной строке с условием не даёт лишнего END", () => {
    const sources = [
        "Macro T(a, b)\n if (a) if (b) Foo(1); end; end;\nEnd;",
        "Macro T(a, b)\n if (a) while (b) b = false; end; end;\nEnd;",
        "Macro T(a, b)\n if (a) if (b)\n  Foo(1);\n end; end;\nEnd;",
        "Macro T(a, b)\n if ((a) and (b)) if (b) Foo(1); end; end;\nEnd;",
        "Macro T(a, b)\n if (a) Foo(1); elif (b) if (a) Foo(2); end; end;\nEnd;"
    ];

    for (const source of sources) {
        const found = codes(diagnosticsFor(source)).filter(code =>
            code === "extra-end" || code === "missing-end"
        );
        assert.deepStrictEqual(found, [], source);
    }
});

test("IF в условии вызова не открывает блок", () => {
    const found = codes(diagnosticsFor(
        "Macro T(a)\n if (Check(a)) Foo(1); end;\nEnd;"
    ));
    assert.ok(!found.includes("extra-end"));
    assert.ok(!found.includes("missing-end"));
});

/*
 * В скобках RECORD — имя структуры словаря, а не переменная. Переменная
 * того же имени, объявленная ниже, не делает его использованием до
 * объявления (cb/pmlib.mac).
 */
test("имя структуры в RECORD не использование переменной до объявления", () => {
    const found = codes(diagnosticsFor([
        "Macro T()",
        "  record AssigneeParty(party);",
        "  var party = 1;",
        "  return party;",
        "End;"
    ].join("\n")));
    assert.ok(!found.includes("use-before-declaration"), found.join(","));
});

/*
 * XLSX с расширением .mac давал 78 ошибок разбора. Двоичный файл получает
 * одно предупреждение, а проверки его не разбирают.
 */
test("двоичный файл даёт одно предупреждение вместо ошибок разбора", () => {
    const zip = "PK\u0003\u0004\u0014\u0000\u0006\u0000" + "\u0000(]){".repeat(50);
    const items = engineDiagnosticsFor(zip);
    assert.deepStrictEqual(codes(items), ["binary-file"]);
    assert.strictEqual(items[0].severity, 2);

    const withNulls = "Macro T()\n" + "\u0000\u0000x\u0000".repeat(40) + "\nEnd;";
    assert.deepStrictEqual(codes(engineDiagnosticsFor(withNulls)), ["binary-file"]);
});

test("одиночный нулевой символ в макросе не делает его двоичным", () => {
    const source = "Macro T()\n  var a = 1;\n  return a;\nEnd;\n// \u0000\n" +
        "// комментарий\n".repeat(20);
    assert.ok(!codes(engineDiagnosticsFor(source)).includes("binary-file"));
});
