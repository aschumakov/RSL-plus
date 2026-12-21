"use strict";

/**
 * Предупреждения, которые на рабочих макросах оказались ложными.
 *
 * Каждый случай взят из проекта банка или из поставки RS-Bank: код там
 * работает годами, а плагин на него жаловался. Рядом с каждым «молчит»
 * стоит похожая настоящая ошибка — она обязана находиться и дальше.
 */

const assert = require("assert");

const serverModulePath = require.resolve("../server/out/server");

require.cache[serverModulePath] = {
    id: serverModulePath,
    filename: serverModulePath,
    loaded: true,
    exports: {
        getTree: () => [],
        GetFileByNameRequest: () => undefined
    }
};

const { buildRslDiagnostics } = require("../server/out/diagnostics");
const {
    buildUnknownVariableDiagnostics
} = require("../server/out/diagnostics/unknownVariableDiagnostics");
const {
    buildRslUndeclaredAssignmentDiagnostics
} = require("../server/out/diagnostics/undeclaredAssignmentDiagnostics");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");

const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

const MAIN = "file:///d:/false/main.mac";
const LIB = "file:///d:/false/lib.mac";

function project(source, library) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles(library === undefined ? [MAIN] : [MAIN, LIB]);

    if (library !== undefined) {
        index.updateExternalModule(LIB, library.join("\n") + "\n", 1);
    }

    return {
        index,
        module: index.updateOpenModule(MAIN, source.join("\n") + "\n", 1)
    };
}

function messages(source, library, code, settings) {
    const { index, module } = project(source, library);

    return buildRslDiagnostics(module, index, settings)
        .filter(item => item.code === code)
        .map(item => item.message);
}

const STRICT = { unknownVariables: "strict" };

/* comiss/sfhist.mac: CContractList наследует CDynamicData. */
const PRIVATE_BASE = [
    "Class CDynamicData",
    "  Private Var DataForvard;",
    "  Private Macro Load(id)",
    "    return id;",
    "  End;",
    "  Var Open;",
    "End;",
    "Private Var ModuleSecret;"
];

test("приватные члены базы из другого файла видны наследнику", () => {
    const source = [
        "Import lib;",
        "Class (CDynamicData) CContractList",
        "  Macro Next()",
        "    Var own;",
        "    own = DataForvard;",
        "    DataForvard = Load(own);",
        "    return own;",
        "  End;",
        "End;"
    ];

    for (const code of ["unknown-variable", "undeclared-variable"]) {
        assert.deepStrictEqual(
            messages(source, PRIVATE_BASE, code, STRICT), [], code
        );
    }
});

test("вне наследника приватные имена другого файла закрыты", () => {
    const found = messages([
        "Import lib;",
        "Macro Outside()",
        "  return DataForvard + ModuleSecret;",
        "End;"
    ], PRIVATE_BASE, "unknown-variable", STRICT);

    assert.strictEqual(found.length, 2, found.join("; "));
});

test("база неизвестна: об именах внутри класса сказать нечего", () => {
    const body = [
        "  Macro Next()",
        "    return Mystery;",
        "  End;",
        "End;"
    ];

    assert.deepStrictEqual(messages(
        ["Class (TNowhere) TChild", ...body],
        undefined, "unknown-variable", STRICT
    ), []);
    assert.strictEqual(messages(
        ["Class TAlone", ...body], undefined, "unknown-variable", STRICT
    ).length, 1, "без базы имя по-прежнему проверяется");
});

test("приватный метод базы наследник переопределяет как хочет", () => {
    const source = [
        "Import lib;",
        "Class (CDynamicData) CContractList",
        "  Macro Load(id, date)",
        "    return id + date;",
        "  End;",
        "End;"
    ];

    assert.deepStrictEqual(
        messages(source, PRIVATE_BASE, "incompatible-override"), []
    );
    assert.strictEqual(messages(
        source,
        PRIVATE_BASE.map(line => line.replace("Private Macro", "Macro")),
        "incompatible-override"
    ).length, 1, "расхождение с открытым методом находится");
});

test("скобки из тела метода параметрами не считаются", () => {
    const library = [
        "Class CDynamicData",
        "  Var DataBack;",
        "  Macro moveLast",
        "    if (DataBack == 0)",
        "      return FALSE;",
        "    end;",
        "    return TRUE;",
        "  End;",
        "End;",
        "Macro Plain",
        "  if (1 == 2) return 1; end;",
        "End;",
        "Class Bare",
        "  Var First = TArray(3);",
        "End;"
    ];
    const source = [
        "Import lib;",
        "Class (CDynamicData) CContractList",
        "  Macro moveLast",
        "    return TRUE;",
        "  End;",
        "End;",
        "Macro Run()",
        "  Var bare: Bare = Bare();",
        "  Plain();",
        "  return bare.First;",
        "End;"
    ];

    for (const code of [
        "incompatible-override", "argument-count", "unknown-member"
    ]) {
        assert.deepStrictEqual(messages(source, library, code), [], code);
    }
});

test("имя в OnError повтором объявления не считается", () => {
    const body = second => [
        "Macro Run()",
        "  Var err;" + second,
        "  err = 1;",
        "  return err;",
        "OnError(err)",
        "  return err;",
        "End;"
    ];

    assert.deepStrictEqual(
        messages(body(""), undefined, "duplicate-declaration"), []
    );
    assert.ok(messages(
        body(" Var err;"), undefined, "duplicate-declaration"
    ).length > 0, "второй VAR остаётся повтором");
});

test("член наследника из библиотеки допустим у параметра базового типа", () => {
    const library = [
        "Class SPFirst",
        "  Var Kind;",
        "End;",
        "Class (SPFirst) SPFirstDoc",
        "  Var comm;",
        "End;"
    ];
    const source = [
        "Import lib;",
        "Macro Run(FD: SPFirst)",
        "  return FD.comm;",
        "End;"
    ];

    assert.deepStrictEqual(messages(source, library, "unknown-member"), []);
    assert.strictEqual(messages(
        source, library.slice(0, 3), "unknown-member"
    ).length, 1, "без наследников описка находится");
});

test("в FD = Doc(FD.comm) справа ещё прежний FD", () => {
    const library = ["Class SPFirstDoc(id)", "  Var Kind;", "End;"];
    const run = body => messages(
        ["Import lib;", "Macro Run(FD)", ...body, "End;"],
        library, "unknown-member"
    );

    assert.deepStrictEqual(run([
        "  FD = SPFirstDoc(int(FD.comm));",
        "  return FD.Kind;"
    ]), []);
    assert.strictEqual(run([
        "  FD = SPFirstDoc(1);",
        "  return FD.comm;"
    ]).length, 1, "после присваивания тип новый");
    assert.strictEqual(run([
        "  if ((FD = SPFirstDoc(1)) and (FD.comm == 1))",
        "    return 1;",
        "  end;"
    ]).length, 1, "за скобкой присваивания тип тоже новый");
});

async function withCatalog(source) {
    const catalog = new PlatformModuleCatalog({ log: () => undefined });

    await catalog.ensureIndexLoaded();

    const { index, module } = project(source);

    return {
        module,
        resolver: new RslScopeResolver(index, undefined, catalog)
    };
}

test("имена ядра неопределёнными не считаются", async () => {
    const { module, resolver } = await withCatalog([
        "Macro Run()",
        "  Var kind;",
        "  kind = LEG_KIND_DL_TICK;",
        "  kind = LEG_KIND_DL_TICKK;",
        "  return kind;",
        "End;"
    ]);

    assert.deepStrictEqual(
        buildUnknownVariableDiagnostics(module, resolver, { mode: "strict" })
            .map(item => String(item.data.name)),
        ["LEG_KIND_DL_TICKK"],
        "описка в имени ядра находится"
    );
});

test("ответ ядру через OC_RESULT объявления не требует", async () => {
    const { module, resolver } = await withCatalog([
        "Macro Run()",
        "  Var own;",
        "  own = 1;",
        "  OC_RESULT = own;",
        "  OC_RESULTT = own;",
        "End;"
    ]);

    assert.deepStrictEqual(
        buildRslUndeclaredAssignmentDiagnostics(module, resolver)
            .map(item => String(item.data.name)),
        ["OC_RESULTT"]
    );
});

(async () => {
    let failed = 0;

    for (const { name, action } of tests) {
        try {
            await action();
            console.log("[OK] " + name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + name);
            console.error(error);
        }
    }

    console.log(`\nПройдено: ${tests.length - failed}. Ошибок: ${failed}.`);
    process.exitCode = failed > 0 ? 1 : 0;
})();
