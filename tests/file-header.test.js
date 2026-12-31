"use strict";

/**
 * Строка «о чём файл» из шапки макроса: описание, а не рамка, автор или код.
 */

const assert = require("assert");
const { rslFileHeader } = require("../server/out/analysis/fileHeader");
const { plan: test, runPlanned } = require("./helpers/suite");

const text = (...lines) => rslFileHeader(lines.join("\r\n"))?.text;

test("описание с подписью главнее имени файла и автора", () => {
    const header = rslFileHeader([
        "/******************************************",
        "FILE         :     day_netting10.mac",
        "DESCRIPTION  :     Макрос шага \"Предобработка\"",
        "PROGRAMMED BY:     Автор Т.",
        "******************************************/",
        "Import utils;"
    ].join("\r\n"));

    assert.deepStrictEqual(header, {
        text: "Макрос шага \"Предобработка\"", lines: [2]
    });
    assert.strictEqual(
        text("/*", "$Name: fx_api.mac", "$Description: Доступ к данным модуля", "*/"),
        "Доступ к данным модуля"
    );
    /* Подпись есть, а само описание — строкой ниже. */
    assert.strictEqual(
        text("// Описание:", "// Отчет по закрытым счетам"), "Отчет по закрытым счетам"
    );
});

test("без подписи — первая строка со словами о файле", () => {
    assert.strictEqual(text(
        "//--------------------",
        "//   Конвертация тенге-валюта для вкладов   ",
        "//   Фамилия А",
        "//--------------------"
    ), "Конвертация тенге-валюта для вкладов");
    assert.strictEqual(text(
        "/*------------", "RSDEV-7420", "10.2021 - Фамилия Ж.", "Фамилия Имя RSBD-1",
        "Адаптация под 64 патч", "report.mac", "Отчет по индивидуальным", "тарифам", "*/"
    ), "Отчет по индивидуальным тарифам");
    assert.strictEqual(text("/* Закрытие сделки */", "Import a;"), "Закрытие сделки");
});

test("нечего сказать — нет и шапки", () => {
    for (const lines of [
        [""],
        ["Import utils;", "// Отчет по счетам"],
        ["//record pay_doc ( pay_doc );", "//import a, b;", "Var x;"],
        ["/* незакрытый"],
        ["Macro Run()", "End;"]
    ]) {
        assert.strictEqual(text(...lines), undefined, lines.join("|"));
    }
});

runPlanned();
