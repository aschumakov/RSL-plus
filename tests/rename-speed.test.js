"use strict";

/**
 * F2 метода: время растёт вместе с числом обращений, а не с его квадратом.
 *
 * Чей объект слева от точки, проверяется у каждого обращения. Проверка однажды
 * перечитывала ради этого весь файл, и на 1600 обращениях F2 стал в десять раз
 * медленнее. Отсюда и набор: у каждой записи свой путь к ответу.
 */

const assert = require("assert");
const {
    findRslUsageConflict
} = require("../server/out/features/renameConflicts");
const { buildRslRenameEdit } = require("../server/out/features/renameProvider");
const { ReferenceIndex } = require("../server/out/analysis/referenceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { plan: test, runPlanned } = require("./helpers/suite");

const MAIN = "file:///d:/speed/main.mac";
const HEAD = "Class A()\nMacro Common()\nEnd;\nMacro Next()\nreturn this;\n" +
    "End;\nMacro Step()\nreturn A();\nEnd;\nEnd;\nClass B()\n" +
    "Macro Common()\nEnd;\nEnd;\nClass Box()\nVar item;\nMacro Init()\n" +
    "item = A();\nEnd;\nEnd;\nVar F;\nMacro Quiet(p)\nEnd;\n";
const SMALL = 400;
const LARGE = 1600;
/** Посередине между ростом вчетверо и вшестнадцатеро. */
const LIMIT = 8;
const ROUNDS = 12;

const BODIES = {
    "метод подряд": n => "S = A();\n" + "S.Common();\n".repeat(n),
    "скобки": n => "S = A();\n" + "(S).Common();\n".repeat(n),
    "With": n => "S = A();\nWith (S)\n" + "Common();\n".repeat(n) + "End;\n",
    "присваивание перед каждым": n => "S = A();\nS.Common();\n".repeat(n),
    "вызов перед каждым": n =>
        "S = A();\n" + "Quiet(S);\nS.Common();\n".repeat(n),
    "поле объекта": n => "Var d = Box();\n" + "d.item.Common();\n".repeat(n),
    "в цикле": n =>
        "While (S)\n" + "S = A();\nS.Common();\n".repeat(n) + "End;\n",
    "пишет другой макрос": n => "S = A();\n" + "F.Common();\n".repeat(n) +
        "End;\nMacro Fill()\n" + "F = A();\n".repeat(n),
    "цепочка с известным типом": n =>
        "S = A();\n" + "S = S.Step();\nS.Common();\n".repeat(n),
    "цепочка без типа": n =>
        "S = A();\n" + "S = S.Next();\nS.Common();\n".repeat(n),
    "одна длинная цепочка": n =>
        "S = A();\n" + "S = S.Next();\n".repeat(n) + "S.Common();\n"
};

/** Проверка готовой правки: модель каждый раз новая, иначе ответит кэш. */
async function measured(source) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    const module = index.updateOpenModule(MAIN, source, 1);
    const resolver = new RslScopeResolver(index);
    const references = new ReferenceIndex();
    const offset = source.indexOf("Common");
    const edit = await buildRslRenameEdit(
        module, index, resolver, references, offset, "Fresh"
    );
    const started = process.hrtime.bigint();

    await findRslUsageConflict(
        index, references, resolver, MAIN, offset, edit, "Fresh"
    );

    return Number(process.hrtime.bigint() - started) / 1e6;
}

test("время F2 растёт линейно от числа обращений", async () => {
    for (const [label, bodyOf] of Object.entries(BODIES)) {
        const [small, large] = [SMALL, LARGE].map(count =>
            HEAD + "Macro Go()\nVar S;\n" + bodyOf(count) + "End;\n");

        await measured(small);

        let [fast, slow] = [Infinity, Infinity];

        /* Помеха только замедляет: берётся минимум, меряем вперемешку. */
        for (let round = 0; round < ROUNDS &&
            (round < 3 || slow >= Math.max(fast, 1) * LIMIT); round++) {
            fast = Math.min(fast, await measured(small));
            slow = Math.min(slow, await measured(large));
        }

        assert.ok(
            slow < Math.max(fast, 1) * LIMIT,
            `${label}: ${fast.toFixed(1)} -> ${slow.toFixed(1)} мс`
        );
    }
});

void runPlanned();
