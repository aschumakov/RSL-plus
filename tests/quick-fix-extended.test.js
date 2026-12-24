"use strict";

const assert = require("assert");

const { createSymbolTree } = require("./test-helpers");
const {
  applyProjectDiagnosticRules
} = require("../server/out/diagnostics/diagnosticPostProcessor");
const {
  buildEnhancedRslCodeActions
} = require("../server/out/features/codeActions/enhancedCodeActions");
const {
  RslQuickFixRegistry
} = require("../server/out/features/codeActions/quickFixRegistry");
const { buildRslDiagnostics } = require("../server/out/diagnostics");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { test } = require("./helpers/suite");

function createModule(source) {
  const index = new WorkspaceIndex();
  const uri = "file:///main.mac";
  const module = index.updateOpenModule(uri, source, 1);
  return { index, module };
}

function diagnosticsFor(source) {
  const { index, module } = createModule(source);
  const diagnostics = applyProjectDiagnosticRules(
    module,
    buildRslDiagnostics(module, index)
  );
  return { index, module, diagnostics };
}

function actionParams(module, diagnostic) {
  return {
    textDocument: { uri: module.uri },
    range: diagnostic.range,
    context: { diagnostics: [diagnostic] }
  };
}

function offsetAt(source, position) {
  const lines = source.split(/\r?\n/);
  let offset = 0;

  for (let line = 0; line < position.line; line++) {
    offset += lines[line].length;
    offset += source.includes("\r\n") ? 2 : 1;
  }

  return offset + position.character;
}

function applyFirstAction(source, module, diagnostic) {
  const actions = buildEnhancedRslCodeActions(
    module,
    actionParams(module, diagnostic)
  );
  assert.strictEqual(actions.length, 1);
  const edit = actions[0].edit.changes[module.uri][0];
  const start = offsetAt(source, edit.range.start);
  const end = offsetAt(source, edit.range.end);
  return source.substring(0, start) + edit.newText + source.substring(end);
}

test("Quick Fix удаляет последний элемент составного Var", () => {
  const source = [
    "Macro Test()",
    "  var param:TArray = TArray(), sqlp:SQLParam = NULL;",
    "  param.Add(1);",
    "End;"
  ].join("\n");
  const { module, diagnostics } = diagnosticsFor(source);
  const diagnostic = diagnostics.find(item =>
    item.code === "unused-declaration" && /sqlp/i.test(item.message)
  );
  assert.ok(diagnostic);

  const updated = applyFirstAction(source, module, diagnostic);
  assert.ok(updated.includes("var param:TArray = TArray();"));
  assert.ok(!/sqlp/i.test(updated));
});

test("Quick Fix удаляет одиночное многострочное объявление", () => {
  const source = [
    "Private var ListCheck3 = \"2202-2208,2211,2213,2215,2217,2219,2223,2023,2123,2124,2125,2127,2130,\"+",
    "                         //2024_03 RSBD-4839 бсч. 2242",
    "                         \"2133,2222,2022,2024,2122,2135,2138,2224,2225,2226,2231,2232,2242\";",
    "Macro Test()",
    "End;"
  ].join("\n");
  const { module, diagnostics } = diagnosticsFor(source);
  const diagnostic = diagnostics.find(item =>
    item.code === "unused-declaration" && /ListCheck3/i.test(item.message)
  );
  assert.ok(diagnostic);

  const updated = applyFirstAction(source, module, diagnostic);
  assert.strictEqual(updated, ["Macro Test()", "End;"].join("\n"));
});

test("Повторный Import имеет уровень Warning", () => {
  const source = "Import utils, utils;\nMacro Test()\nEnd;";
  const { diagnostics } = diagnosticsFor(source);
  const diagnostic = diagnostics.find(item => item.code === "duplicate-import");
  assert.ok(diagnostic);
  assert.strictEqual(diagnostic.severity, 2);
});

test("Quick Fix удаляет повторную точку с запятой", () => {
  const source = [
    "import InsCarryDoc, globals, inc_utils, inc_access, inc_icm_lib;;",
    "private record inc (inc_ords);"
  ].join("\n");
  const { module, diagnostics } = diagnosticsFor(source);
  const diagnostic = diagnostics.find(item =>
    item.code === "duplicate-semicolon"
  );

  assert.ok(diagnostic);
  assert.strictEqual(diagnostic.severity, 2);

  const updated = applyFirstAction(source, module, diagnostic);
  assert.strictEqual(updated, source.replace(";;", ";"));
});

test("Quick Fix добавляет пропущенные разделители", () => {
  for (const [source, code, expected] of [
    ["Var first second;", "missing-comma", "Var first, second;"],
    ["Var a, b\nb = 1;", "missing-semicolon", "Var a, b;\nb = 1;"],
    [
      "Macro Test()\n  first = 1\n  second = 2;\nEnd;",
      "missing-semicolon",
      "Macro Test()\n  first = 1;\n  second = 2;\nEnd;"
    ]
  ]) {
    const { module, diagnostics } = diagnosticsFor(source);
    const diagnostic = diagnostics.find(item => item.code === code);
    assert.ok(diagnostic, `Не найдена диагностика ${code}`);
    assert.strictEqual(
      applyFirstAction(source, module, diagnostic),
      expected
    );
  }
});

test("Quick Fix удаляет завершающую запятую", () => {
  const source = "Macro Test(first,)\nEnd;";
  const { module, diagnostics } = diagnosticsFor(source);
  const diagnostic = diagnostics.find(item => item.code === "trailing-comma");
  assert.ok(diagnostic);
  assert.strictEqual(
    applyFirstAction(source, module, diagnostic),
    "Macro Test(first)\nEnd;"
  );
});

test("Если последний параметр обработчика используется, остальные не проверяются", () => {
  const source = [
    "Macro ExecuteStep(doc, payorder, DocKind, IdOperation, NumberStep)",
    "  NumberStep = NumberStep + 1;",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  const unusedParameters = diagnostics.filter(item =>
    item.code === "unused-declaration" && item.data?.parameter
  );

  assert.deepStrictEqual(unusedParameters, []);
});

test("У стандартного обработчика параметры не проверяются: подпись задаёт ядро", () => {
  const source = [
    "Macro ExecuteStep(doc, payorder, DocKind, IdOperation, NumberStep)",
    "  Println(DocKind);",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  assert.deepStrictEqual(diagnostics.filter(item =>
    item.code === "unused-declaration" && item.data?.parameter
  ), []);
});

test("Обработчик, которому параметры не нужны вовсе, тоже не проверяется", () => {
  const source = [
    "Macro CheckStepAction(mes, primdoc, DocKind, IdOperation, IdStep)",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  const unusedParameters = diagnostics.filter(item =>
    item.code === "unused-declaration" && item.data?.parameter
  );

  assert.deepStrictEqual(unusedParameters, []);
});

test("Параметры обработчика RunDialog не проверяются", () => {
  const source = [
    'RunDialog(dlg, "DialogEvent");',
    "Macro DialogEvent(obj, cmd, id, key, tail)",
    "  Println(key);",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  assert.deepStrictEqual(diagnostics.filter(item =>
    item.code === "unused-declaration" && item.data?.parameter
  ), []);
});

test("Параметры обработчика, переданного через @, не проверяются", () => {
  const source = [
    "RunMenu(menu, @MenuEvent);",
    "Macro MenuEvent(obj, cmd, id)",
    "  Println(id);",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  const unused = diagnostics.filter(item =>
    item.code === "unused-declaration" && item.data?.parameter
  );
  assert.deepStrictEqual(unused, []);
});

test("У обычного Macro проверяются параметры после последнего нужного", () => {
  const source = [
    "Macro CustomHandler(a, b, c, d)",
    "  Println(b);",
    "End;"
  ].join("\n");
  const { diagnostics } = diagnosticsFor(source);
  const messages = diagnostics
    .filter(item => item.code === "unused-declaration" && item.data?.parameter)
    .map(item => item.message.toLowerCase());

  assert.strictEqual(messages.length, 2);
  assert.ok(messages.some(message => message.includes("параметр c")));
  assert.ok(messages.some(message => message.includes("параметр d")));
});

test("Registry выбирает AST-провайдер и fallback по коду диагностики", () => {
  const diagnostic = {
    code: "unused-declaration",
    message: "unused",
    range: {
      start: { line: 1, character: 2 },
      end: { line: 1, character: 3 }
    }
  };
  const registry = new RslQuickFixRegistry();
  registry.setFallback((_module, item) => ({
    title: "Legacy",
    diagnostics: [item]
  }));
  registry.register("unused-declaration", (_module, item) => ({
    title: "AST fix",
    diagnostics: [item]
  }));

  let actions = registry.build(
    { uri: "file:///main.mac" },
    { context: { diagnostics: [diagnostic] } }
  );
  assert.deepStrictEqual(actions.map(item => item.title), ["AST fix"]);

  actions = registry.build(
    { uri: "file:///main.mac" },
    {
      context: {
        diagnostics: [{ ...diagnostic, code: "debugbreak" }]
      }
    }
  );
  assert.deepStrictEqual(actions.map(item => item.title), ["Legacy"]);
});

test("удаление переменной не убирает вызов молча", () => {
  const KEEP = "Убрать переменную, вызов оставить";
  const cases = [
    ["Var q = Create(b);", KEEP, "Create(b);"],
    ["Var q = b.Insert;", KEEP, "b.Insert;"],
    ["Var q = 5 + F(b);", "Удалить объявление вместе с вызовом", ""],
    ["Var q = F(b), w = b; b = w;",
      "Удалить переменную вместе с вызовом", "Var w = b; b = w;"],
    ["Var q = 5 + b;", "Удалить неиспользуемое объявление", ""],
    /* Вызов без скобок: процедуру узнают по объявлению. */
    ["Var q = Own;", KEEP, "Own;"],
    ["Var q = Own + 1;", "Удалить объявление вместе с вызовом", ""],
    ["Var q = Unknown;", KEEP, "Unknown;"],
    ["Var q = common;", "Удалить неиспользуемое объявление", ""],
    /* Деление на ноль остановило бы макрос: без него макрос пойдёт дальше. */
    ["Var q = 100 / b;", "Удалить объявление вместе с вычислением, " +
      "которое может завершиться ошибкой", ""],
    ["Var q = 100 / 2;", "Удалить неиспользуемое объявление", ""]
  ];

  for (const [code, title, expected] of cases) {
    const wrap = line => "Var common = 1;\nMacro Own\n  common = 2;\nEnd;\n" +
      "Macro T(b)\n" + (line && `  ${line}\n`) +
      "  Return b;\nEnd;\n";
    const source = wrap(code);
    const { module, diagnostics } = diagnosticsFor(source);
    const found = diagnostics.find(item => item.code === "unused-declaration");
    const actions = buildEnhancedRslCodeActions(
      module, actionParams(module, found)
    );
    const [first] = actions;
    const [edit] = first.edit.changes[module.uri];

    assert.strictEqual(first.title, title, code);
    assert.strictEqual(actions.length, title === KEEP ? 2 : 1, code);
    /* «Вместе с вызовом» основным действием не предлагается. */
    assert.strictEqual(first.isPreferred, !/вместе/.test(title), code);
    assert.strictEqual(
      source.slice(0, offsetAt(source, edit.range.start)) + edit.newText +
        source.slice(offsetAt(source, edit.range.end)),
      wrap(expected),
      code
    );
  }
});
