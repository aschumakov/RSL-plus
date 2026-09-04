"use strict";

/**
 * Полнота контекста и состояния прикладных модулей.
 *
 * Проверки, делающие вывод из ОТСУТСТВИЯ, обязаны различать «ещё читается» и
 * «прочитать не удалось». Первое пройдёт само, второе нет — и второе делает
 * источник имён непрозрачным навсегда.
 *
 * Правило одно на все источники:
 *
 *     прикладной читается            -> loading
 *     прикладного нет или сбой       -> opaque
 *
 * И оно распространяется транзитивно через то, что модуль подключает сам:
 * `total` пишет у себя `Import rsd`, и состояние rsd — часть полноты total.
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

const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const {
    resolveRslImportContext,
    isRslDirectImportComplete
} = require("../server/out/analysis/resolvedImportContext");
const {
    createUnusedImportStage
} = require("../server/out/diagnostics/importChecks");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { getDefaults } = require("../server/out/defaults");

let passed = 0;
let failed = 0;
const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

const ROOT = "file:///d:/ctx/";
const MAIN = ROOT + "main.mac";
const created = [];
/* Настоящий каталог поставки возвращается на место после всех проверок. */
const REAL_PLATFORM_DIR = process.env.RSL_PLATFORM_MODULES_DIR;

function cleanup() {
    if (REAL_PLATFORM_DIR === undefined) {
        delete process.env.RSL_PLATFORM_MODULES_DIR;
    } else {
        process.env.RSL_PLATFORM_MODULES_DIR = REAL_PLATFORM_DIR;
    }

    for (const root of created.splice(0)) {
        fs.rmSync(root, {
            recursive: true,
            force: true,
            maxRetries: 20,
            retryDelay: 25
        });
    }
}

/** Каталог платформы, которому подсунут свой набор модулей. */
async function catalogWith(modules, contents) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-plat-"));

    created.push(root);
    fs.writeFileSync(
        path.join(root, "index.json"),
        JSON.stringify({ version: 3, modules }, null, 2),
        "utf8"
    );

    for (const [file, body] of Object.entries(contents)) {
        fs.writeFileSync(
            path.join(root, file),
            JSON.stringify(body, null, 2),
            "utf8"
        );
    }

    /*
     * Каталог берёт путь из переменной окружения: своего параметра у него
     * нет, и заводить его ради проверки незачем — переменная для этого и
     * существует.
     *
     * Держится она до конца проверок, а не только на чтение указателя:
     * состав модулей читается позже, и с возвращённой переменной он
     * искался бы в настоящем каталоге поставки.
     */
    process.env.RSL_PLATFORM_MODULES_DIR = root;

    const catalog = new PlatformModuleCatalog({ log: () => undefined });

    await catalog.ensureIndexLoaded();

    return { catalog, root };
}

function macro(name) {
    return "Macro " + name + "()\n  return 1;\nEnd;\n";
}

/** Имена модулей, про которые сказано «не используется». */
function unusedNames(index, module, catalog) {
    const result = [];
    const resolver = new RslScopeResolver(index, getDefaults(), catalog);
    const stage = createUnusedImportStage(module, index, resolver, result);

    while (stage(() => false, () => false) === true) {
        /* порция за порцией */
    }

    return result
        .map(item => String(item.data.moduleName))
        .map(name => name.toLowerCase().endsWith(".mac")
            ? name.slice(0, -4)
            : name);
}

test("прикладной модуль без состава делает контекст непрозрачным",
    async () => {
    /*
     * Запись в каталоге есть, а файла состава нет: прочитать его не удастся
     * никогда, и это непрозрачный источник имён, а не ожидание.
     */
    const { catalog } = await catalogWith(
        { Broken: { file: "нет-такого.json" } },
        {}
    );

    await catalog.ensureModules(["Broken"]);

    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);
    index.updateOpenModule(
        MAIN,
        "Import Broken;\nMacro Run()\n  return 1;\nEnd;\n",
        1
    );

    const context = resolveRslImportContext(index, MAIN, {
        platformModules: catalog
    });
    const direct = context.directImports[0];

    assert.strictEqual(direct.kind, "platform");
    assert.strictEqual(
        direct.completeness,
        "opaque",
        "сбой чтения состава — не ожидание: " + direct.completeness
    );
    assert.strictEqual(context.completeness, "opaque");
});

test("состояние подключённого прикладного модуля влияет транзитивно",
    async () => {
    /*
     * `Outer` подключает `Inner`, у которого состава нет. Имена Inner видны
     * через Outer — значит и непрозрачность Inner относится к Outer.
     */
    const { catalog } = await catalogWith(
        {
            Outer: { file: "outer.json", imports: ["Inner"] },
            Inner: { file: "нет-и-этого.json" }
        },
        {
            "outer.json": {
                version: 3,
                classes: [],
                procedures: [{
                    name: "FromOuter",
                    signature: "FromOuter()",
                    description: ""
                }],
                constants: []
            }
        }
    );

    await catalog.ensureModules(["Outer"]);

    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);
    index.updateOpenModule(
        MAIN,
        "Import Outer;\nMacro Run()\n  return 1;\nEnd;\n",
        1
    );

    /*
     * Пока состав Inner не пробовали читать, честный ответ — «читается»:
     * оно ещё может получиться. Непрозрачным источник становится только
     * после неудачной попытки.
     */
    assert.strictEqual(
        resolveRslImportContext(index, MAIN, {
            platformModules: catalog
        }).directImports[0].completeness,
        "loading",
        "до попытки чтения это ожидание, а не непрозрачность"
    );

    await catalog.ensureModules(["Inner"]);

    const context = resolveRslImportContext(index, MAIN, {
        platformModules: catalog
    });

    assert.strictEqual(
        context.directImports[0].completeness,
        "opaque",
        "непрозрачность подключённого модуля обязана дойти до подключающего"
    );
    assert.ok(
        context.visiblePlatformModules.some(name => /^inner$/iu.test(name)),
        "и имена подключённого модуля видны: " +
            context.visiblePlatformModules.join(", ")
    );
});

test("библиотечный модуль с тем же именем не спорит с загруженным",
    async () => {
    /*
     * В библиотеке лежит `helper.mac`, и он же уже загружен как модуль
     * проекта. Порядок решает resolver: проект сильнее, неоднозначности не
     * возникает, и Import считается полным.
     */
    const library = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-ctxlib-"));

    created.push(library);
    fs.writeFileSync(
        path.join(library, "helper.mac"),
        macro("FromLibrary"),
        "utf8"
    );

    const own = ROOT + "helper.mac";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, own]);
    index.setLibraryPaths([library]);
    index.updateExternalModule(own, macro("FromProject"), 1);

    const module = index.updateOpenModule(
        MAIN,
        "Import helper;\nMacro Run()\n  return 1;\nEnd;\n",
        1
    );
    const context = resolveRslImportContext(index, MAIN, {});
    const direct = context.directImports[0];

    assert.strictEqual(direct.kind, "workspace");
    assert.strictEqual(direct.uri, own, "побеждает файл проекта");
    assert.ok(
        isRslDirectImportComplete(direct),
        "контекст обязан быть полным: " + direct.completeness
    );
    assert.deepStrictEqual(
        unusedNames(index, module),
        ["helper"],
        "и вывод «не используется» доказуем"
    );
});

test("непрозрачный сосед не отключает проверку другого Import", async () => {
    const { catalog } = await catalogWith(
        { Broken: { file: "нет-файла.json" } },
        {}
    );

    await catalog.ensureModules(["Broken"]);

    const other = ROOT + "other.mac";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, other]);
    index.updateExternalModule(other, macro("FromOther"), 1);

    const module = index.updateOpenModule(
        MAIN,
        "Import Broken;\nImport other;\nMacro Run()\n  return 1;\nEnd;\n",
        1
    );
    const context = resolveRslImportContext(index, MAIN, {
        platformModules: catalog
    });
    const byName = new Map(context.directImports.map(item =>
        [item.name.toLowerCase(), item]));

    assert.strictEqual(
        byName.get("broken").completeness,
        "opaque",
        "сосед непрозрачен"
    );
    assert.ok(
        isRslDirectImportComplete(byName.get("other")),
        "а у второго Import полнота своя: " +
            byName.get("other").completeness
    );
    assert.deepStrictEqual(
        unusedNames(index, module, catalog),
        ["other"],
        "проверка обязана сработать по полному Import"
    );
});

test("один проход даёт и видимость, и полноту", async () => {
    /*
     * Прежде рядом стоял второй независимый расчёт полноты со своим обходом
     * того же графа: две возможности разойтись и двойная цена.
     */
    const { catalog } = await catalogWith(
        {
            Ready: {
                file: "ready.json",
                classes: 0,
                procedures: 1,
                constants: 0
            }
        },
        {
            "ready.json": {
                version: 3,
                classes: [],
                procedures: [{
                    name: "FromReady",
                    signature: "FromReady()",
                    description: ""
                }],
                constants: []
            }
        }
    );

    await catalog.ensureModules(["Ready"]);

    const deep = ROOT + "deep.mac";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, deep]);
    index.updateExternalModule(deep, macro("FromDeep"), 1);
    index.updateOpenModule(
        MAIN,
        "Import Ready;\nImport deep;\nMacro Run()\n  return 1;\nEnd;\n",
        1
    );

    const context = resolveRslImportContext(index, MAIN, {
        platformModules: catalog
    });

    assert.strictEqual(context.completeness, "complete");
    assert.strictEqual(context.state.completeness, "complete");
    assert.strictEqual(
        context.visibleWorkspaceModules.length,
        1,
        "виден один модуль проекта"
    );
    assert.deepStrictEqual(
        context.visiblePlatformModules.map(name => name.toLowerCase()),
        ["ready"]
    );
    assert.deepStrictEqual(
        context.directImports.map(item => item.kind),
        ["platform", "workspace"]
    );
});

(async () => {
    for (const item of tests) {
        try {
            await item.action();
            passed++;
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    cleanup();

    console.log(
        failed === 0
            ? "\nПройдено: " + passed
            : "\nПройдено: " + passed + ", провалено: " + failed
    );

    if (failed > 0) {
        process.exitCode = 1;
    }
})();
