"use strict";

/**
 * Аргументов больше, чем параметров.
 *
 * Проверяется только избыток и только у процедур, объявленных в том же файле.
 * Каждое из этих ограничений стоит на замере по проекту макросов:
 *
 *   недостаток аргументов встречается у 3,9% вызовов с известной сигнатурой —
 *   столько настоящих ошибок там быть не может, и это согласуется с тем, что
 *   хвостовые аргументы разрешено опускать. Ни одного параметра со значением
 *   по умолчанию среди 31 314 просмотренных объявлений не нашлось, то есть
 *   правил необязательности подтвердить нечем;
 *
 *   сверка с платформенными сигнатурами давала 2586 находок в 272 файлах из
 *   400 — их каталог неполон, и спорить с ним бессмысленно. С ограничением до
 *   своего файла остаётся 180 находок в 31 файле;
 *
 *   процедура, объявленная без параметров, не проверяется вовсе: так выглядят
 *   точки входа и конструкции, которых модель не знает.
 */

const assert = require("assert");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    RslDiagnosticEngine
} = require("../server/out/diagnostics/diagnosticEngine");
const { test } = require("./helpers/suite");

const MAIN = "file:///d:/args/main.mac";
const LIBRARY = "file:///d:/args/library.mac";

/** Находки правила в файле; зависимость подключается при необходимости. */
function findings(source, options = {}) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, LIBRARY]);

    if (options.library) {
        index.updateExternalModule(LIBRARY, options.library, 1);
    }

    const module = index.updateOpenModule(MAIN, source, 1);

    return new RslDiagnosticEngine()
        .buildLocal(module, index, options.settings)
        .filter(item => item.code === "argument-count");
}

function body(lines) {
    return [
        "Macro Target(first, second, third)",
        "  return first + second + third;",
        "End;",
        "",
        "Macro Run()",
        ...lines,
        "  return 1;",
        "End;",
        ""
    ].join("\n");
}

test("лишний аргумент находится", () => {
    const found = findings(body(["  Target(1, 2, 3, 4);"]));

    assert.strictEqual(found.length, 1, "одна находка");
    assert.strictEqual(found[0].severity, 2, "по умолчанию предупреждение");
    assert.ok(
        found[0].message.includes("передано 4") &&
        found[0].message.includes("объявлено 3"),
        "сообщение обязано называть оба числа: " + found[0].message
    );
});

test("верный и неполный вызов молчат", () => {
    assert.deepStrictEqual(
        findings(body(["  Target(1, 2, 3);"])),
        [],
        "точное число аргументов"
    );
    assert.deepStrictEqual(
        findings(body(["  Target(1, 2);"])),
        [],
        "недостаток не проверяется: правил необязательности подтвердить нечем"
    );
});

test("лишний null ничего не теряет, лишнее значение — теряет", () => {
    for (const extra of ["null", "NULL", "null, null", ", null"]) {
        assert.deepStrictEqual(
            findings(body([`  Target(1, 2, 3, ${extra});`])), [], extra
        );
    }

    for (const extra of ["0", "null, 5", "\"null\"", "first.null"]) {
        assert.strictEqual(
            findings(body([`  Target(1, 2, 3, ${extra});`])).length, 1, extra
        );
    }
});

test("запятая индекса и комментария аргументов не прибавляет", () => {
    assert.deepStrictEqual(
        findings(body(["  Target(data[1, 2], 2, 3);"])),
        [],
        "запятая в индексе массива аргументы не разделяет"
    );

    const source = [
        "Macro Noted(first, // первый, главный",
        "            second)",
        "  return first + second;",
        "End;",
        "",
        "Macro Run()",
        "  Noted(1, 2, 3);",
        "  return 1;",
        "End;",
        ""
    ].join("\n");
    const found = findings(source);

    assert.strictEqual(found.length, 1, "лишний аргумент виден");
    assert.ok(
        found[0].message.includes("объявлено 2"),
        "слова комментария — не параметры: " + found[0].message
    );
});

test("процедура без параметров не проверяется", () => {
    const source = [
        "Macro Entry()",
        "  return 1;",
        "End;",
        "",
        "Macro Run()",
        "  Entry(1, 2);",
        "  return 1;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        findings(source),
        [],
        "точку входа с аргументами доказать нечем"
    );
});

test("подключённая процедура проверяется", () => {
    const source = [
        "Import library;",
        "",
        "Macro Run()",
        "  FromLibrary(1, 2, 3, 4, 5);",
        "  return 1;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        findings(source, {
            library: "Macro FromLibrary(one, two)\n  return one;\nEnd;\n"
        }).map(item => item.message),
        ["Аргументов больше, чем параметров: передано 5, объявлено 2"]
    );
});

test("процедура, читающая аргументы через GetParm, берёт любое их число", () => {
    const reader = [
        "Macro Reader(first)",
        "  Var value;",
        "  If (Parmcount > 1) GetParm(1, value); End;",
        "  return value;",
        "End;",
        ""
    ].join("\n");
    const call = "Macro Run()\n  Reader(1, 2, 3);\n  return 1;\nEnd;\n";

    assert.deepStrictEqual(findings(reader + call), [], "в своём файле");
    assert.deepStrictEqual(
        findings("Import library;\n" + call, { library: reader }), [],
        "в подключённом"
    );
});

test("объявление со скобкой вызовом не считается", () => {
    const source = [
        "Macro Target(first, second, third)",
        "  return first;",
        "End;",
        "",
        "Macro Run()",
        "  FILE Target(one, two, three, four) WRITE;",
        "  return 1;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        findings(source),
        [],
        "FILE ИМЯ(...) — это объявление, а не вызов"
    );
});

test("обращение к члену объекта не проверяется", () => {
    const source = [
        "Macro Target(first)",
        "  return first;",
        "End;",
        "",
        "Macro Run(document)",
        "  document.Target(1, 2, 3);",
        "  return 1;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        findings(source),
        [],
        "метод объекта — не одноимённая процедура файла"
    );
});

test("правило выключается настройкой и меняет уровень", () => {
    const source = body(["  Target(1, 2, 3, 4);"]);

    assert.deepStrictEqual(
        findings(source, { settings: { argumentCount: false } }),
        [],
        "булева настройка выключает проверку"
    );
    assert.deepStrictEqual(
        findings(source, { settings: { rules: { "argument-count": "none" } } }),
        [],
        "уровень none тоже"
    );
    assert.strictEqual(
        findings(source, {
            settings: { rules: { "argument-count": "error" } }
        })[0].severity,
        1,
        "уровень меняется настройкой"
    );
});

test("подавление комментарием действует", () => {
    const source = [
        "Macro Target(first, second, third)",
        "  return first;",
        "End;",
        "",
        "Macro Run()",
        "  // rsl-disable-next-line argument-count",
        "  Target(1, 2, 3, 4);",
        "  Target(1, 2, 3, 4);",
        "  return 1;",
        "End;",
        ""
    ].join("\n");
    const found = findings(source);

    assert.strictEqual(found.length, 1, "погашена одна из двух строк");
    assert.strictEqual(found[0].range.start.line, 7);
});

test("текст в квадратных скобках — тоже аргумент", () => {
    const count = call => findings(body([`  ${call};`])).length;

    for (const extra of ["[abc],null", "null,[abc]", "[abc],[def]", "[abc]"]) {
        assert.strictEqual(count(`Target(1,2,3,${extra})`), 1, extra);
    }

    assert.strictEqual(count("Target(1,[abc],3)"), 0);
    assert.strictEqual(count("Target(1,2,3,null)"), 0);
    /* Встроенной функции он тоже передан. */
    assert.strictEqual(count("StrLen([abc])"), 0);
});

test("повторный анализ не удваивает находки", () => {
    const index = new WorkspaceIndex();
    const source = body(["  Target(1, 2, 3, 4);"]);

    index.registerWorkspaceFiles([MAIN]);

    const engine = new RslDiagnosticEngine();
    const first = engine.buildLocal(index.updateOpenModule(MAIN, source, 1), index);
    const second = engine.buildLocal(index.updateOpenModule(MAIN, source, 2), index);

    assert.deepStrictEqual(
        second.filter(item => item.code === "argument-count").length,
        first.filter(item => item.code === "argument-count").length,
        "повторный расчёт обязан дать столько же"
    );
});

test("строка вместо числа и даты", () => {
    const types = lines => {
        const index = new WorkspaceIndex();
        const module = index.updateOpenModule(MAIN, [
            "Macro Sum(a: Integer, d: Date, s: String, m: @Money, any)",
            "  return a;",
            "End;",
            ...lines
        ].join("\n") + "\n", 1);

        return new RslDiagnosticEngine().buildLocal(module, index)
            .filter(item => item.code === "argument-type")
            .map(({ range, message }) =>
                [range.start.character, message.split(",")[0]]);
    };

    assert.deepStrictEqual(types(["Sum(\"текст\", \"завтра\", 1, \"много\");"]), [
        [4, "Параметр 1 объявлен как integer"],
        [13, "Параметр 2 объявлен как date"],
        [26, "Параметр 4 объявлен как money"]
    ]);
    /* Это RSL приводит сам. */
    for (const call of [
        "Sum(\"12\", \"31.12.2010\", 5, \"-1.5\", \"x\");",
        "Sum(\" 7 \", \"20101231\", \"x\", \"1,5\");",
        "Sum(\"\", \"\", \"\", \"\");",
        "Sum(\"текст\" + 1);", "Sum(,,\"x\");", "Sum(a);"
    ]) {
        assert.deepStrictEqual(types([call]), [], call);
    }
});
