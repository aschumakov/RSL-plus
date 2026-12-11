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
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const {
    RslDiagnosticEngine
} = require("../server/out/diagnostics/diagnosticEngine");

function open(source) {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles(["file:///main.mac"]);
    const module = index.updateOpenModule("file:///main.mac", source, 1);

    return {
        index,
        module,
        resolver: new RslScopeResolver(index),
        diagnostics: () => new RslDiagnosticEngine().build(module, index)
    };
}

function classParameterFindings(context) {
    return context.diagnostics()
        .filter(item =>
            item.code === "class-parameter-in-method" ||
            item.code === "local-visibility-violation"
        )
        .map(item => [item.code, item.severity, item.range.start.line]);
}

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

/*
 * Параметр конструктора класса виден в теле класса, но не в методах —
 * проверено на интерпретаторе:
 *   class C(ppp) var p = ppp; macro M() return p; end; end;  — работает;
 *   class cc2(p) macro M() return p; end; end;  — «Неопределённый
 *   идентификатор p».
 * В пяти файлах рабочего проекта метод читал одноимённую переменную
 * модуля, а плагин выдавал local-visibility-violation (12 ошибок).
 */
test("поле из параметра класса видно в методе", () => {
    const context = open(
        "class C(ppp) var p = ppp; macro M() return p; end; end;\n" +
        "println(C(1).M());"
    );
    assert.deepStrictEqual(classParameterFindings(context), []);
});

test("параметр класса в методе — неопределённый идентификатор", () => {
    const context = open(
        "class cc2(p) macro M() return p; end; end;\nprintln(cc2(1).M());"
    );
    assert.deepStrictEqual(
        classParameterFindings(context),
        [["class-parameter-in-method", 1, 0]]
    );
});

test("одноимённая переменная модуля в методе — предупреждение", () => {
    const source = [
        "var rec_id = 0;",
        "class C(rec_id)",
        "  var x = rec_id;",
        "  macro M() return rec_id; end;",
        "end;",
        "println(C(1).M());"
    ].join("\n");
    const context = open(source);

    assert.deepStrictEqual(
        classParameterFindings(context),
        [["class-parameter-in-method", 2, 3]]
    );

    /* Переход из метода ведёт к переменной модуля, из тела класса — к параметру. */
    const inMethod = source.indexOf("return rec_id") + "return ".length;
    const inBody = source.indexOf("x = rec_id") + "x = ".length;
    const fromMethod = context.resolver.resolveAt(
        context.module.uri,
        context.module.symbolTree,
        inMethod
    );
    const fromBody = context.resolver.resolveAt(
        context.module.uri,
        context.module.symbolTree,
        inBody
    );

    assert.strictEqual(fromMethod.symbol.range.start, source.indexOf("rec_id"));
    assert.strictEqual(fromBody.symbol.isParameter, true);
});

test("параметр метода с тем же именем — без сообщений", () => {
    const context = open([
        "class C(p)",
        "  var x = p;",
        "  macro M(p) return p; end;",
        "end;",
        "println(C(1).x);"
    ].join("\n"));
    assert.deepStrictEqual(classParameterFindings(context), []);
});

test("подсказка в методе не предлагает параметр класса", () => {
    const source = [
        "class C(classParam)",
        "  macro M()",
        "    return ;",
        "  end;",
        "end;"
    ].join("\n");
    const context = open(source);
    const labels = context.resolver.getCompletions(
        context.module.uri,
        context.module.symbolTree,
        source.indexOf("return ;") + "return ".length
    ).map(item => item.label);

    assert.ok(!labels.includes("classParam"), labels.join(","));
});

console.log("");
console.log(`Пройдено: ${passed}`);
console.log(`Ошибок: ${failed}`);

if (failed > 0) {
    process.exitCode = 1;
}
