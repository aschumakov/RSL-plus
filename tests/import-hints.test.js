"use strict";

/**
 * Подсказки об Import: лишние, неиспользуемые, конфликтующие.
 *
 * И общее условие проверок «такого имени нет»: пока Import дочитываются, они
 * молчат, а не показывают то, что исчезнет через секунду.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { getDefaults } = require("../server/out/defaults");
const {
    buildWorkspaceRslDiagnostics
} = require("../server/out/diagnostics");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const {
    removeRedundantImportsFixRefactor,
    removeUnusedImportsRefactor
} = require("../server/out/features/codeActions/importSourceActions");
const { removeTree } = require("./helpers/temp");

let failed = 0;
let passed = 0;

async function test(name, action) {
    try {
        await action();
        passed++;
        console.log("[OK] " + name);
    } catch (error) {
        failed++;
        console.error("[FAIL] " + name + "\n" + (error.stack || error));
    }
}

const MAIN = "file:///d:/hints/main.mac";
const at = name => "file:///d:/hints/" + name + ".mac";
const macro = (name, body = "") => `Macro ${name}()\n${body}End;\n`;

/** Проект: открыт main, остальное — закрытые модули. */
function project(main, files, options = {}) {
    const index = new WorkspaceIndex();
    const names = Object.keys(files);
    const hidden = options.unread || [];

    if (options.ready !== false) {
        index.registerWorkspaceFiles([MAIN, ...names.map(at)]);
    }

    names.filter(name => !hidden.includes(name)).forEach(name =>
        index.updateExternalModule(at(name), files[name], 1));

    const module = index.updateOpenModule(MAIN, main, 1);
    const resolver = new RslScopeResolver(
        index,
        getDefaults(),
        options.platform
    );

    return {
        index,
        module,
        resolver,
        find: code => buildWorkspaceRslDiagnostics(
            index.getModule(MAIN),
            index,
            { unknownVariables: "strict" },
            undefined,
            resolver
        ).filter(item => item.code === code).map(item => item.message)
    };
}

const context = (stand, start = 0) => ({
    module: stand.index.getModule(MAIN),
    index: stand.index,
    start,
    end: start,
    options: {},
    isCancelled: () => false
});

(async () => {
    const platform = new PlatformModuleCatalog({ log: () => undefined });

    await platform.ensureModules(["PTInter"]);

    await test("пока Import читается, «не определён» не показывается", () => {
        const main = "Import lib;\n" + macro("Run", "  Unknown();\n");
        const files = { lib: macro("Helper") };

        assert.deepStrictEqual(
            project(main, files, { unread: ["lib"] }).find("unknown-variable"),
            []
        );
        assert.deepStrictEqual(
            project(main, files, { ready: false }).find("unknown-variable"),
            [],
            "состав проекта ещё не обойдён"
        );
        assert.strictEqual(
            project(main, files).find("unknown-variable").length,
            1,
            "прочитано — ошибка на месте"
        );
    });

    await test("без Import ждать нечего: ошибка видна сразу", () => {
        const stand = project(
            macro("Run", "  Unknown();\n"), {}, { ready: false });

        assert.strictEqual(stand.find("unknown-variable").length, 1);
    });

    await test("«модуль не подключён» тоже ждёт чтения Import", () => {
        const main = "Import lib;\n" + macro("Run", "  Var p = RSBParty;\n");
        const files = { lib: "Import PTInter;\n" + macro("Helper") };
        const code = "platform-module-not-imported";

        assert.deepStrictEqual(
            project(main, files, { platform, unread: ["lib"] }).find(code), []);
        assert.deepStrictEqual(
            project(main, files, { platform }).find(code), []);
        assert.strictEqual(
            project(main, { lib: macro("Helper") }, { platform })
                .find(code).length,
            1
        );
    });

    await test("Import нужен ради модуля платформы из его цепочки", () => {
        const main = "Import lib, other;\n" +
            macro("Run", "  Var p = RSBParty;\n");
        const unused = project(main, {
            lib: "Import PTInter;\n" + macro("Helper"),
            other: macro("Other")
        }, { platform }).find("unused-import");

        assert.strictEqual(unused.length, 1, unused.join("; "));
        assert.ok(/other/u.test(unused[0]));

        assert.strictEqual(
            project("Import PTInter, lib;\n" +
                macro("Run", "  Var p = RSBParty;\n"), {
                lib: "Import PTInter;\n" + macro("Helper")
            }, { platform }).find("unused-import").length,
            1,
            "PTInter подключён и сам: lib ради него не нужен"
        );
    });

    await test("Import нужен тем, кто подключает этот файл", () => {
        const main = "Import lib;\n" + macro("Run");
        const lib = macro("Helper");
        const needed = project(main, {
            lib,
            user: "Import main;\n" + macro("Use", "  Helper();\n")
        });

        assert.deepStrictEqual(needed.find("unused-import"), []);
        assert.strictEqual(
            removeUnusedImportsRefactor.resolve(context(needed)),
            undefined,
            "и действие его не удаляет"
        );
        assert.deepStrictEqual(
            project(main, {
                lib,
                user: "Import main, lib;\n" + macro("Use", "  Helper();\n")
            }).find("unused-import"),
            [],
            "прямой Import lib в user лишний: он приходит через main"
        );
        assert.strictEqual(
            project(main, {
                lib,
                also: "Import lib;\n" + macro("Also"),
                user: "Import main, also;\n" + macro("Use", "  Helper();\n")
            }).find("unused-import").length,
            1,
            "у подключающего есть другой путь к lib"
        );
    });

    await test("лишний Import виден и рядом с ненайденным модулем", () => {
        const files = {
            lib: macro("Helper"),
            via: "Import lib;\n" + macro("Via")
        };

        assert.strictEqual(
            project("Import via, lib, NoSuchRsm;\n", files)
                .find("redundant-import").length,
            1
        );
        assert.strictEqual(
            project("Import lib, via;\n", files)
                .find("redundant-import").length,
            1,
            "порядок не важен, пока имена не повторяются"
        );
    });

    await test("удаление, меняющее порядок одноимённых, не предлагается", () => {
        const files = {
            lib: macro("Helper"),
            twin: macro("Helper"),
            via: "Import twin, lib;\n" + macro("Via")
        };

        assert.deepStrictEqual(
            project("Import lib, via;\n", files).find("redundant-import"),
            [],
            "без первого lib раньше загрузился бы twin"
        );
        assert.deepStrictEqual(
            project("Import via, lib;\n", files).find("redundant-import"),
            [],
            "свой Import ближе: без него Helper нашёлся бы в twin"
        );
        assert.deepStrictEqual(
            project("Import via, lib, twin;\n", {
                ...files, via: "Import lib;\n" + macro("Via")
            }).find("redundant-import"),
            [],
            "без него первым стал бы свой Import twin"
        );
        assert.strictEqual(
            project(
                "Import via, lib;\n" + macro("Helper"), files
            ).find("redundant-import").length,
            1,
            "своё объявление сильнее обоих"
        );
    });

    await test("все лишние Import убираются одним действием", () => {
        const main = "Import via, lib, base;\n" + macro("Run");
        const stand = project(main, {
            base: macro("Base"),
            lib: "Import base;\n" + macro("Helper"),
            via: "Import lib;\n" + macro("Via")
        });
        const here = context(stand, main.indexOf("lib"));
        const offered = removeRedundantImportsFixRefactor.applies(here);

        assert.strictEqual(offered.length, 1);
        assert.ok(/\(2\)/u.test(offered[0].title), offered[0].title);
        assert.deepStrictEqual(
            removeRedundantImportsFixRefactor
                .applies(context(stand, main.length - 2)),
            [],
            "вне строки Import не предлагается"
        );

        const edits = removeRedundantImportsFixRefactor
            .resolve(here, offered[0]).changes[MAIN];
        const lines = main.split("\n");
        const offset = point => lines.slice(0, point.line)
            .reduce((sum, line) => sum + line.length + 1, 0) + point.character;
        const text = [...edits]
            .sort((a, b) => offset(b.range.start) - offset(a.range.start))
            .reduce((value, item) => value.slice(0, offset(item.range.start)) +
                item.newText + value.slice(offset(item.range.end)), main);

        assert.ok(/^Import via\s*;/iu.test(text), JSON.stringify(text));
    });

    await test("одна функция в двух Import: вызывает третий модуль", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-conflict-"));

        try {
            const files = {
                "one.mac": macro("Shared"),
                "two.mac": macro("Shared"),
                "caller.mac": "Import one;\n" + macro("Call", "  Shared();\n"),
                "silent.mac": "Import one;\n" + macro("Quiet"),
                "both.mac": "Import caller, two;\n" + macro("Both")
            };
            const uri = name => pathToFileURL(path.join(root, name)).toString();
            const index = new WorkspaceIndex();
            const main = uri("main.mac");

            index.registerWorkspaceFiles([main, ...Object.keys(files).map(uri)]);
            Object.entries(files).forEach(([name, text]) => {
                fs.writeFileSync(path.join(root, name), text);
                index.updateExternalModule(uri(name), text, 1);
            });

            let version = 0;
            const ask = text => {
                const module = index.updateOpenModule(main, text, ++version);

                return buildWorkspaceRslDiagnostics(module, index, {})
                    .filter(item => item.code === "conflicting-import");
            };
            const found = ask("Import caller, two;\n");

            assert.strictEqual(found.length, 1);
            assert.ok(
                /Shared .*two\.mac, и в one\.mac \(через caller\.mac\).*переопределение идентификатора.*сработает из one\.mac, как и нужно caller\.mac$/u
                    .test(found[0].message),
                found[0].message
            );
            assert.strictEqual(found[0].range.start.character, 15);
            /* Проверено на интерпретаторе: caller получает чужую Shared. */
            assert.match(
                ask("Import two, caller;\n")[0].message,
                /сработает из two\.mac, а caller\.mac рассчитан на one\.mac$/u
            );
            assert.strictEqual(
                ask("Import silent, two;\n").length, 0, "никто не вызывает");

            /* Проверено на интерпретаторе: своя функция — тоже повтор. */
            const own = ask("Import silent, two;\n" + macro("Shared"));

            assert.deepStrictEqual(own.map(item => [
                item.range.start.character, item.message.split(". ")[0]
            ]).sort(), [
                [15, "Функция Shared объявлена и в этом файле, и в two.mac"],
                [7, "Функция Shared объявлена и в этом файле, " +
                    "и в one.mac (через silent.mac)"]
            ]);
            assert.match(own[0].message, /остановится: «переопределение идентификатора».*Private$/u);
            assert.deepStrictEqual(
                ask("Import two;\nPrivate " + macro("Shared")), [],
                "приватная никому не мешает: проверено на интерпретаторе"
            );
            assert.match(
                ask("Import caller, two;\nPrivate " + macro("Shared"))[0]?.message || "",
                /two\.mac, и в one\.mac/u,
                "но и чужой конфликт не снимает"
            );
            assert.deepStrictEqual(ask("Import two;\n" + macro("Other")), []);
            assert.strictEqual(
                ask("Import both;\n").length,
                0,
                "конфликт целиком внутри both: там о нём и скажут"
            );
        } finally {
            removeTree(root);
        }
    });

    await test("закрытый модуль: private строкой выше и печатная форма", () => {
        const index = new WorkspaceIndex();
        const module = index.updateExternalModule(at("lib"), [
            "private",
            "Macro Hidden(x)",
            "End;",
            "Macro Total",
            "[ Итого: # ]",
            "(Sum:a, Count:a);",
            "End;",
            "Macro Usual /* [x] */ (a, b)",
            "End;",
            "Class T",
            "  private",
            "  Macro Inner()",
            "  End;",
            "End;",
            ""
        ].join("\n"), 1);
        const symbols = module.symbolTree.children;

        assert.deepStrictEqual(
            symbols.filter(item => !item.isPrivate).map(item => item.name),
            ["Total", "Usual", "T"]
        );
        assert.strictEqual(symbols.find(item =>
            item.name === "Total").parameterText, "");
        assert.strictEqual(symbols.find(item =>
            item.name === "Usual").parameterText, "(a, b)");
        assert.strictEqual(symbols.find(item =>
            item.name === "T").children[0].visibility, "private");
    });

    console.log(`\nПройдено: ${passed}, провалено: ${failed}`);
    process.exitCode = failed ? 1 : 0;
})();
