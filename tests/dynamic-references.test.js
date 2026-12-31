"use strict";

/**
 * Поиск использований и иерархия вызовов видят строковые вызовы.
 *
 * В RSL процедуру запросто вызывают строкой: `ExecMacro("Handler")`,
 * `ExecMacroFile("lib.mac", "Handler")`, `R2M(obj, "Method")`, имя обработчика
 * в известной позиции. Обход идентификаторов их не видит — там строка, а не
 * имя, — и «кто это вызывает» показывало неполную картину.
 *
 * Разбор общий с переходом: см. callSiteFacts.
 */

const assert = require("assert");

const {
    findRslReferencesInWorkspace
} = require("../server/out/analysis/references");
const { ReferenceIndex } = require("../server/out/analysis/referenceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { plan: test, runPlanned } = require("./helpers/suite");

const LIB = "file:///d:/dynamic/lib.mac";
const USER = "file:///d:/dynamic/user.mac";

const LIB_SOURCE = [
    "Macro Handler(value)",
    "  return value;",
    "End;",
    "",
    "Class THolder",
    "  Macro Load(id)",
    "    return id;",
    "  End;",
    "End;",
    ""
].join("\n");

/** Проект: user подключает lib и зовёт Handler разными способами. */
function project(userSource) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([LIB, USER]);
    /*
     * Оба документа открыты: у внешней сводки нет потока токенов, и поиск
     * пошёл бы за текстом на диск.
     */
    index.updateOpenModule(LIB, LIB_SOURCE, 1);
    index.updateOpenModule(USER, userSource, 1);
    index.catalog.record(index.getModule(LIB));
    index.catalog.record(index.getModule(USER));

    return index;
}

/** Использования Handler из lib: оба документа открыты, диск не нужен. */
async function referencesToHandler(userSource) {
    const index = project(userSource);
    const resolver = new RslScopeResolver(index);
    const lib = index.getModule(LIB);
    const target = lib.symbolTree.children
        .find(symbol => symbol.name === "Handler");

    const found = await findRslReferencesInWorkspace(
        index,
        resolver,
        new ReferenceIndex(),
        LIB,
        target.selectionRange.start,
        false
    );

    return found
        .filter(item => item.uri === USER)
        .map(item => item.range.start.line);
}

test("обработчик в известной позиции находится", async () => {
    const lines = await referencesToHandler(
        'Import lib;\nMacro Run()\n  RunDialog(form, "Handler");\nEnd;\n'
    );

    assert.deepStrictEqual(lines, [2]);
});

test("обычная строка использованием не считается", async () => {
    const lines = await referencesToHandler(
        'Import lib;\nMacro Run()\n  MsgBox("Handler");\nEnd;\n'
    );

    assert.deepStrictEqual(
        lines,
        [],
        "текст сообщения — не вызов"
    );
});

test("собранное на ходу имя не угадывается", async () => {
    const lines = await referencesToHandler(
        'Import lib;\nMacro Run()\n  ExecMacro(prefix + "Handler");\nEnd;\n'
    );

    assert.deepStrictEqual(lines, []);
});

test("имя из чужого модуля не притягивается", async () => {
    /*
     * Тот же текст вызова, но Import нет и файл не назван: имя ниоткуда не
     * разрешается, и показывать его использованием нельзя.
     */
    const lines = await referencesToHandler(
        'Macro Run()\n  return ExecMacro("Handler", 1);\nEnd;\n'
    );

    assert.deepStrictEqual(lines, []);
});

test("обычный вызов, ExecMacro и ExecMacroFile находятся", async () => {
    const lines = await referencesToHandler([
        "Import lib;",
        "Macro Run()",
        "  Handler(1);",
        '  ExecMacro("Handler", 2);',
        '  ExecMacroFile("lib.mac", "Handler");',
        "End;",
        ""
    ].join("\n"));

    assert.deepStrictEqual(lines, [2, 3, 4]);
});

void runPlanned();
