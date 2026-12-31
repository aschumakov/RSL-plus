"use strict";

/*
 * Тип результата процедуры без объявленного типа — по её return.
 *
 * Синглтон RSL пишется без `: Тип`, и после `transactionW4Service.` подсказка
 * была пустой, а переход к члену не работал. Здесь закреплено, когда тип
 * выводится, когда нет и что предупреждение «нет такого члена» на выведенном
 * типе пока не строится.
 */

const assert = require("assert");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { RslTypeEngine } = require("../server/out/analysis/typeEngine");
const { buildRslDiagnostics } = require("../server/out/diagnostics");
const { getDefaults } = require("../server/out/defaults");
const {
    extractCompactDeclarations
} = require("../server/out/analysis/declarationExtractor");
const {
    createExternalModuleSummary
} = require("../server/out/moduleModel");
const {
    computeRslModuleInterface
} = require("../server/out/indexing/moduleInterface");
const {
    createCompletionRegistry,
    completeAfter
} = require("./completion-harness");
const { test } = require("./helpers/suite");

const SOURCE = [
    "Private var inst;",
    "Private class CSvc()",
    "  macro Send(a) end;",
    "  var errorMessage = \"\";",
    "End;",
    "Class COther() var z; End;",
    "Macro svc",
    "  if (inst == NULL)",
    "    inst = CSvc();",
    "  end;",
    "  return inst;",
    "End;",
    "Macro Factory()",
    "  return CSvc();",
    "End;",
    "Macro Wrap() return (Factory()); End;",
    "Macro Mixed(k)",
    "  if (k) return CSvc(); end;",
    "  return COther();",
    "End;",
    "Macro Text() return \"a\"; End;",
    "Macro Loop() return Loop(); End;",
    "Macro Test()",
    "  svc.Send(1);",
    "  var f = Factory();",
    "  f.Send(1);",
    "  var w = Wrap();",
    "  w.errorMessage = \"\";",
    "  var m = Mixed(1);",
    "  m.z = 1;",
    "  var t = Text();",
    "  var l = Loop();",
    "  f.NoSuchMember();",
    "  svc.AlsoMissing = 1;",
    "End;",
    ""
].join("\n");
const URI = "file:///d:/infer/main.mac";

function stand(source, uri, others) {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles([uri, ...(others || []).map(item => item.uri)]);

    for (const item of others || []) {
        index.updateExternalModule(item.uri, item.text, 1);
    }

    const module = index.updateOpenModule(uri, source, 1);
    const resolver = new RslScopeResolver(index, getDefaults());

    return {
        index,
        module,
        resolver,
        engine: new RslTypeEngine(index, resolver)
    };
}

/** Тип имени в первой точке, где стоит этот текст. */
function typeAt(context, text, shift) {
    const offset = SOURCE.indexOf(text) + (shift || 0);

    assert.ok(offset >= 0, text);
    return context.engine.typeOfSymbolAt(URI, offset);
}

(async () => {
    await test("синглтон: после имени процедуры — члены её класса", async () => {
        const completion = createCompletionRegistry({
            uri: URI,
            source: SOURCE.replace("  svc.Send(1);", "  svc.")
        });
        const list = await completeAfter(completion, "  svc.");
        const labels = list.items.map(item => item.label);

        assert.deepStrictEqual(labels.sort(), ["Send", "errorMessage"]);
    });

    await test("фабрика, скобки вокруг значения, переменная из присваивания", () => {
        const context = stand(SOURCE, URI);

        assert.strictEqual(typeAt(context, "f = Factory").toLowerCase(), "csvc");
        assert.strictEqual(typeAt(context, "w = Wrap").toLowerCase(), "csvc");
    });

    await test("ветки расходятся, литерал, рекурсия — тип неизвестен", () => {
        const context = stand(SOURCE, URI);

        for (const text of ["m = Mixed", "t = Text", "l = Loop"]) {
            const type = typeAt(context, text);

            assert.ok(!type || type === "variant", text + ": " + type);
        }
    });

    await test("объявленный тип сильнее return", () => {
        const source = SOURCE.replace("Macro Factory()", "Macro Factory() : COther");
        const context = stand(source, URI);
        const offset = source.indexOf("f = Factory");

        assert.strictEqual(context.engine.typeOfSymbolAt(URI, offset).toLowerCase(), "cother");
    });

    await test("переход к члену из другого файла, класс Private", () => {
        const lib = "file:///d:/infer/lib.mac";
        const main = "file:///d:/infer/user.mac";
        const user = [
            "Import lib;",
            "Macro Use()",
            "  svc.Send(1);",
            "End;",
            ""
        ].join("\n");
        const context = stand(user, main, [{ uri: lib, text: SOURCE }]);
        const found = context.resolver.resolveMemberReference(
            main,
            context.module.symbolTree,
            user.indexOf("svc.Send"),
            "Send"
        );

        assert.ok(found, "член не найден");
        assert.strictEqual(found.uri, lib);
        assert.strictEqual(found.symbol.name, "Send");
    });

    await test("«нет такого члена» на выведенном типе не выдаётся", () => {
        const context = stand(SOURCE, URI);
        const messages = buildRslDiagnostics(context.module, context.index)
            .filter(item => item.code === "unknown-member")
            .map(item => item.message);

        assert.ok(
            !messages.some(message => /NoSuchMember|AlsoMissing/.test(message)),
            messages.join("; ")
        );
    });

    await test("а на объявленном типе — по-прежнему выдаётся", () => {
        const source = SOURCE.replace("Macro Factory()", "Macro Factory() : CSvc");
        const context = stand(source, URI);
        const messages = buildRslDiagnostics(context.module, context.index)
            .filter(item => item.code === "unknown-member")
            .map(item => item.message);

        assert.ok(
            messages.some(message => /NoSuchMember/.test(message)),
            messages.join("; ") || "предупреждений нет"
        );
    });

    await test("сводка return: что оставляет сканер внешнего файла", () => {
        const snapshot = extractCompactDeclarations(SOURCE);
        const byName = name => snapshot.declarations
            .find(item => item.name.toLowerCase() === name);

        assert.deepStrictEqual(byName("svc").returnHints, ["call:CSvc"]);
        /* Класс закрыт, но объект его видно: он среди объявлений файла. */
        assert.strictEqual(byName("csvc").visibility, "private");
        assert.ok(
            byName("csvc").children.some(item => item.name === "Send")
        );
        assert.deepStrictEqual(byName("wrap").returnHints, ["call:Factory"]);
        /* Литерал — сводки нет; ветки с разными классами — сводка есть, а
         * отказ выносит сервер, когда разрешит имена. */
        assert.strictEqual(byName("text").returnHints, undefined);
        assert.deepStrictEqual(
            byName("mixed").returnHints.sort(),
            ["call:COther", "call:CSvc"]
        );
    });

    await test("сводка: присваивание внутри Macro важнее соседних", () => {
        /* Как LnGetRecordSet в ora_func.mac: rs есть и в соседней процедуре. */
        const text = [
            "Macro Query(q)",
            "  Var rs = NULL;",
            "  rs = RsdRecordset(q);",
            "  return rs;",
            "End;",
            "Macro Other()",
            "  Var rs = NULL;",
            "  rs = TArray();",
            "End;",
            ""
        ].join("\n");
        const query = extractCompactDeclarations(text).declarations
            .find(item => item.name === "Query");

        assert.deepStrictEqual(query.returnHints, ["call:RsdRecordset"]);
    });

    await test("закрытие открытого файла сохраняет сводку и класс", () => {
        const index = new WorkspaceIndex();
        const lib = "file:///d:/infer/closed.mac";
        index.registerWorkspaceFiles([lib]);
        index.updateOpenModule(lib, SOURCE, 1);

        const closed = index.compactModule(lib);
        const svc = closed.symbolTree.children
            .find(item => item.name === "svc");

        assert.ok(svc.returnHints.length > 0, "сводка потеряна");
        assert.ok(closed.symbolTree.children
            .some(item => item.name === "CSvc" && item.isPrivate));
    });

    await test("сводка раскрывает процедуры, которых снаружи не видно", () => {
        const text = [
            "Class TDoc()", "End;",
            "Private Macro Mk()", "  return TDoc();", "End;",
            "Private Macro Typed(): TDoc", "  return Load();", "End;",
            "Private Macro Loop()", "  return Loop();", "End;",
            "Macro A()", "  return Mk();", "End;",
            "Macro B()", "  return Typed();", "End;",
            "Macro C()", "  return Loop();", "End;",
            "Macro D()", "  Macro In()", "    return 1;", "  End;",
            "  return TDoc();", "End;",
            "Macro E()", "  Class (TDoc) TIn()", "    Private Var id;",
            "    Local Var tmp;", "    Macro Go(p)", "    End;", "  End;",
            "  return TIn();", "End;",
            "Macro F()", "  Class TIn()", "  End;", "End;",
            "Macro A()", "  return TDoc();", "End;", ""
        ].join("\n");
        const uri = "file:///d:/infer/hidden.mac";
        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([uri]);
        index.updateOpenModule(uri, text, 1);

        const byText = createExternalModuleSummary(text);
        const closed = index.compactModule(uri);
        const shape = ({ children, name, returnHints }) =>
            [name, returnHints.join(), children.map(shape)];

        assert.deepStrictEqual(byText.symbolTree.children.map(shape), [
            ["TDoc", "", []],
            ["A", "call:TDoc", []],
            ["B", "type:TDoc", []],
            ["C", "", []],
            ["D", "call:TDoc", []],
            ["E", "call:TIn", [["TIn", "", [["id", "", []], ["Go", "", []]]]]],
            ["F", "", []],
            ["A", "call:TDoc", []]
        ]);
        /* Файл, закрытый после правки, обязан дать то же самое. */
        assert.deepStrictEqual(
            closed.symbolTree.children.map(shape),
            byText.symbolTree.children.map(shape)
        );
    });

    await test("правка закрытой процедуры меняет интерфейс, если её отдают", () => {
        const text = "Private Macro Mk()\n  return TOne();\nEnd;\n" +
            "Macro Go()\n  return Mk();\nEnd;\n";
        const print = source => {
            const index = new WorkspaceIndex();

            return computeRslModuleInterface(index.updateOpenModule(
                "file:///d:/infer/open.mac", source, 1
            )).fingerprint;
        };

        assert.notStrictEqual(print(text), print(text.replace("TOne", "TTwo")));
    });

    await test("правка return меняет интерфейс модуля", () => {
        const before = computeRslModuleInterface(
            createExternalModuleSummary(SOURCE)
        ).fingerprint;
        const after = computeRslModuleInterface(createExternalModuleSummary(
            SOURCE.replace("  return CSvc();", "  return COther();")
        )).fingerprint;
        const body = computeRslModuleInterface(createExternalModuleSummary(
            SOURCE.replace("macro Send(a) end;", "macro Send(a) a = 1; end;")
        )).fingerprint;

        assert.notStrictEqual(before, after);
        /* Правка тела, не задевающая return, интерфейс по-прежнему не меняет. */
        assert.strictEqual(before, body);
    });

    await test("подсказка в другом файле по закрытому модулю", async () => {
        const lib = "file:///d:/infer/lib2.mac";
        const main = "file:///d:/infer/user2.mac";
        const user = "Import lib2;\nMacro Use()\n  svc.\nEnd;\n";
        const completion = createCompletionRegistry({
            uri: main,
            source: user,
            workspace: [{ uri: lib, text: SOURCE }]
        });
        const list = await completeAfter(completion, "  svc.");

        assert.deepStrictEqual(
            list.items.map(item => item.label).sort(),
            ["Send", "errorMessage"]
        );
    });
})();
