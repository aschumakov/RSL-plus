"use strict";

/**
 * Проверка готовой правки: она не портит соседний код и не вносит ошибок
 * разбора, даже если рядом такая же исправлена.
 */

const assert = require("assert");

const { harmOfRslEdits } = require("../server/out/parsing/editSafety");
const { test } = require("./helpers/suite");

const SOURCE = "Foo(1);\nPrint(17);\n\nMacro SaveSomething()\nEnd;\n";

/** Правки вида [что, чем] — по порядку текста. */
function harm(source, ...edits) {
    return harmOfRslEdits(source, edits.map(([old, text]) => {
        const start = source.indexOf(old);

        assert.ok(start >= 0, old);

        return { start, end: start + old.length, text };
    }));
}

test("скобки: важны порядок, вид и своя команда", () => {
    for (const edits of [
        [["Foo(1)", "Bar(1)) + (2"]],
        [["Foo(1)", "Bar[1)"]],
        [["Foo(1)", "Bar(1] + x[2)"]],
        [["Foo(1)", "Bar(1"], ["17", "17)"]],
        [["Foo(1)", "Bar(1"], ["Macro SaveSomething()", "Macro SaveSomething()"]]
    ]) {
        assert.strictEqual(harm(SOURCE, ...edits), "syntax", edits.join(" "));
    }

    for (const edits of [
        [["Foo(1)", "Bar((1) + (x[2]))"]],
        [["1", "Bar(1)"], ["17", "x[17]"]]
    ]) {
        assert.strictEqual(harm(SOURCE, ...edits), undefined, edits.join(" "));
    }
});

test("исправленная ошибка не скрывает новую в другом месте", () => {
    const source = "Macro T(b)\n  b = b + ;\n  b = b * 2;\n  b = (b;\nEnd;\n";

    assert.strictEqual(harm(source, ["b + ", "b + 1"]), undefined);
    assert.strictEqual(
        harm(source, ["b + ", "b + 1"], ["b * 2", "b * "]), "syntax");
    assert.strictEqual(
        harm(source, ["b * 2", "(b * 2"], ["(b;\nEnd", "b;\nEnd"]), "syntax");
    assert.strictEqual(
        harm(source, ["b * 2", "b * 3"]), undefined, "давние ошибки на местах");
});

test("прежняя ошибка, оказавшаяся у вставки, новой не считается", () => {
    const source = "Macro T(b)\n  If (b)\n    b = 1;\n  End\n  b = 2;\nEnd;\n";
    const start = source.indexOf("  b = 2");

    assert.strictEqual(harmOfRslEdits(
        source, [{ start, end: start, text: "  Var x = 1;\n" }]
    ), undefined);
});

test("процедуры вокруг правки остаются на месте", () => {
    assert.strictEqual(
        harm(SOURCE, ["Foo(1)", "Macro X()"]), "syntax");
    assert.strictEqual(
        harm(SOURCE, ["Foo(1)", "Macro X()\nEnd"]), undefined);
});
