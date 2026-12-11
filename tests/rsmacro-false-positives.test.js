"use strict";

/**
 * Ложные ошибки, найденные прогоном по рабочему проекту (версия 1.4).
 *
 * Каждый случай — исправный код из прода, на котором плагин выдавал
 * ошибку. Разбор находок: docs/plans/rsmacro-errors-2026-12-11.md.
 */

const assert = require("assert");
const {
    extractCompactDeclarations
} = require("../server/out/analysis/declarationExtractor");

let passed = 0;
let failed = 0;

function test(name, action) {
    try {
        action();
        passed++;
        console.log(`[OK] ${name}`);
    } catch (error) {
        failed++;
        console.error(`[FAIL] ${name}`);
        console.error(error);
    }
}

/*
 * Внутренний IF в одной строке с условием внешнего сканер объявлений не
 * считал: первый END закрывал внешний IF, второй — процедуру, и её локальные
 * переменные оказывались объявлениями модуля.
 */
test("сканер объявлений видит блок за скобкой условия", () => {
    const source = [
        "macro A(a, b)",
        "  if (a) if (b) Foo(1); end; end;",
        "  var z = 1;",
        "end;",
        "macro B() end;"
    ].join("\n");
    const snapshot = extractCompactDeclarations(source, { includePrivate: true });
    const names = snapshot.declarations.map(item => item.name);

    assert.deepStrictEqual(names, ["A", "B"]);
    assert.strictEqual(
        snapshot.declarations[0].end,
        source.indexOf("end;\nmacro B") + 3
    );
});

test("слово в условии не открывает блок в сканере объявлений", () => {
    const source = [
        "macro A(a)",
        "  while (a.if) a = Next(a); end;",
        "  var z = 1;",
        "end;",
        "var top = 2;"
    ].join("\n");
    const snapshot = extractCompactDeclarations(source, { includePrivate: true });

    assert.deepStrictEqual(
        snapshot.declarations.map(item => item.name),
        ["A", "top"]
    );
});

console.log("");
console.log(`Пройдено: ${passed}`);
console.log(`Ошибок: ${failed}`);

if (failed > 0) {
    process.exitCode = 1;
}
