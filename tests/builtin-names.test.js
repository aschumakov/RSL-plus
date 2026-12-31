"use strict";

/**
 * Публичное имя файла, занятое встроенной процедурой.
 *
 * Что из этого останавливает макрос, проверено на интерпретаторе: `var log`,
 * `var filename` и `macro GetTime()` — да, то же с Private — нет.
 */

const assert = require("assert");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    RslDiagnosticEngine
} = require("../server/out/diagnostics/diagnosticEngine");
const { test } = require("./helpers/suite");

const MAIN = "file:///d:/names/main.mac";

function found(...lines) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    return new RslDiagnosticEngine()
        .build(index.updateOpenModule(MAIN, lines.join("\n") + "\n", 1), index)
        .filter(({ code }) => code === "builtin-redefinition");
}

test("публичное имя встроенной процедуры — ошибка", () => {
    for (const [line, name] of [
        ['var log = "";', "log"],
        ['var filename = "";', "filename"],
        ["macro GetTime() return 1; end;", "GetTime"],
        ["Var total, LOG;", "LOG"],
        ["Var Mod = 5;", "Mod"],
        /* В руководстве их нет, но ядро заводит их той же таблицей. */
        ["Var AndBits;", "AndBits"],
        ["Macro Flush() End;", "Flush"]
    ]) {
        const [diagnostic, ...rest] = found("Import lib;", line, "println(1);");

        assert.ok(diagnostic && rest.length === 0, line);
        assert.strictEqual(diagnostic.severity, 1, line);
        assert.deepStrictEqual(diagnostic.range, {
            start: { line: 1, character: line.indexOf(name) },
            end: { line: 1, character: line.indexOf(name) + name.length }
        }, "подчёркивается само имя: " + line);
        assert.ok(/Private/u.test(diagnostic.message), diagnostic.message);
    }
});

test("имена ядра, которых нет в руководстве, известны", () => {
    const index = new WorkspaceIndex();
    const source = [
        "Macro Go(text, a)",
        "  Println(oem_to_ansi(text), AndBits(a, 1), ValType(NullObj));",
        "  Println(GetSystemInfo(RSL_SI_PID), utf8_to_ansi(text, 1, 2, 3));",
        "  Flush;",
        "  Return Message2(a);",
        "End;",
        ""
    ].join("\n");

    index.registerWorkspaceFiles([MAIN]);

    const messages = new RslDiagnosticEngine()
        .build(index.updateOpenModule(MAIN, source, 1), index, {
            reportUnknownVariables: true
        })
        .map(({ code, message }) => code + ": " + message);

    assert.deepStrictEqual(
        messages.filter(text => !text.startsWith("unused-")), []);
});

test("закрытое, местное и чужое имя не ошибка", () => {
    for (const lines of [
        ['private var log = "";'],
        ["Private Macro GetTime() return 1; End;"],
        ["Macro Build(filename)", "  Var log = filename;", "  Return log;", "End;"],
        ["Class Clock()", "  Var log;", "  Macro GetTime() return 1; End;", "End;"],
        ["var logs, total;"],
        /* Код после завершающего END интерпретатор не читает. */
        ["println(1);", "END;", 'var log = "";'],
        ["Macro ActiveX", "End;"]
    ]) {
        assert.deepStrictEqual(found(...lines), [], lines.join("\n"));
    }
});
