"use strict";

/**
 * Переименование не портит чужой код.
 *
 * Файл: правятся ссылки именно на него, а не на одноимённый из другого
 * каталога; перенос без смены имени правит записанный путь.
 *
 * Символ: новое имя проверяется там, где символ объявлен, и там, где он
 * используется. Раньше смотрели только файл, в котором нажали F2.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const {
    buildRslFileRenameEdit
} = require("../server/out/features/fileRenameProvider");
const {
    buildRslRenameEdit,
    findRslRenameConflict,
    findRslUsageConflict
} = require("../server/out/features/renameProvider");
const { ReferenceIndex } = require("../server/out/analysis/referenceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");

const ROOT = "file:///d:/proj/";
const tests = [];

function test(name, action) {
    tests.push([name, action]);
}

/** Тексты новых ссылок в main.mac после переименования файла. */
async function renameFile(source, from, to, others = []) {
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";

    index.registerWorkspaceFiles(
        [main, ROOT + from, ...others.map(item => ROOT + item)]
    );
    index.catalog.record(index.updateOpenModule(main, source, 1));

    const edit = await buildRslFileRenameEdit(
        { index, getDocument: () => undefined },
        [{ oldUri: ROOT + from, newUri: ROOT + to }]
    );

    return (edit?.changes?.[main] || []).map(item => item.newText);
}

test("одноимённый файл из другого каталога не трогается", async () => {
    const source = 'Import "a/lib.mac";\nImport "b/lib.mac";\n';

    assert.deepStrictEqual(
        await renameFile(source, "a/lib.mac", "a/util.mac", ["b/lib.mac"]),
        ["a/util.mac"]
    );
});

test("имя без пути при двух одноимённых файлах не трогается", async () => {
    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "a/lib.mac", "a/util.mac", ["b/lib.mac"]),
        []
    );
});

test("ссылка с путём находится и в строке ExecMacroFile", async () => {
    assert.deepStrictEqual(
        await renameFile(
            'Macro Run()\n  ExecMacroFile("a/lib.mac", "X");\nEnd;\n',
            "a/lib.mac",
            "a/util.mac"
        ),
        ['"a/util.mac"']
    );
});

test("перенос без смены имени правит записанный путь", async () => {
    const move = (written, to) =>
        renameFile('Import "' + written + '";\n', "a/b/LIB.mac", to);

    assert.deepStrictEqual(
        await move("a/b/lib.mac", "a/c/LIB.mac"),
        ["a/c/lib.mac"]
    );
    /* Начало пути — каталог установки, в проекте его нет. */
    assert.deepStrictEqual(
        await move("..\\\\user\\\\a\\\\b\\\\lib.mac", "x/LIB.mac"),
        ["..\\\\user\\\\x\\\\lib.mac"]
    );
    assert.deepStrictEqual(
        await move("b/lib.mac", "x/y/LIB.mac"),
        ["y/lib.mac"],
        "файл ушёл из общего каталога: пишется столько же уровней"
    );
    assert.deepStrictEqual(
        await move("lib.mac", "x/LIB.mac"),
        [],
        "путь не записан — менять нечего"
    );
});

test("имя, которое без кавычек не прочтётся, берётся в кавычки", async () => {
    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "lib.mac", "my-lib.mac"),
        ['"my-lib.mac"']
    );
});

/* ── Символ ─────────────────────────────────────────────────────────────── */

/** Причина отказа переименовать символ под меткой ^ в файле main. */
async function symbolConflict(files, newName, { open = ["main.mac"] } = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-f2-"));

    try {
        const index = new WorkspaceIndex();
        const uriOf = name =>
            pathToFileURL(path.join(directory, name)).toString();
        const offset = files["main.mac"].indexOf("^");
        const names = Object.keys(files);

        index.registerWorkspaceFiles(names.map(uriOf));

        for (const name of names) {
            const text = files[name].replace("^", "");

            fs.writeFileSync(path.join(directory, name), text);

            if (open.includes(name)) {
                index.updateOpenModule(uriOf(name), text, 1);
            } else {
                index.updateExternalModule(uriOf(name), text, 1);
            }
        }

        const module = index.getModule(uriOf("main.mac"));
        const resolver = new RslScopeResolver(index);
        const referenceIndex = new ReferenceIndex();
        const early = findRslRenameConflict(
            module, index, resolver, offset, newName
        );

        if (early) {
            return early;
        }

        const target = resolver.resolveAt(module.uri, module.symbolTree, offset);
        const edit = await buildRslRenameEdit(
            module, index, resolver, referenceIndex, offset, newName
        );

        assert.ok(edit, "правка обязана получиться");

        return await findRslUsageConflict(
            index, referenceIndex, target.uri, edit, newName
        );
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

const LIB = "Macro Calc()\nEnd;\nMacro Taken()\nEnd;\n";

test("имя проверяется в файле, где символ объявлен", async () => {
    assert.match(
        await symbolConflict({
            "main.mac": "Import lib;\nMacro Run()\n  ^Calc();\nEnd;\n",
            "lib.mac": LIB
        }, "taken"),
        /Taken уже объявлено в lib\.mac/
    );
});

test("одноимённая функция файла вызова за конфликт объявления не считается", async () => {
    /* Прежде искали в main, а Calc объявлена в lib. */
    assert.strictEqual(
        await symbolConflict({
            "main.mac": "Import lib;\nMacro Run()\n  ^Calc();\nEnd;\n",
            "lib.mac": LIB
        }, "Fresh"),
        undefined
    );
});

test("местная переменная в месте вызова перехватила бы имя", async () => {
    const files = {
        "main.mac": "Macro ^Calc()\nEnd;\n",
        "user.mac":
            "Import main;\nMacro Run()\n  Var total = 1;\n  Calc();\nEnd;\n" +
            "Macro Other(count)\n  return obj.Calc;\nEnd;\n"
    };

    /* Файл закрыт: читается с диска. */
    assert.match(
        await symbolConflict(files, "Total"),
        /total уже объявлено там, где символ используется: user\.mac, строка 4/
    );
    assert.match(
        await symbolConflict(files, "Total", { open: ["main.mac", "user.mac"] }),
        /user\.mac, строка 4/
    );
    assert.strictEqual(await symbolConflict(files, "count"), undefined);
    assert.match(
        await symbolConflict(files, "Other"),
        /Other уже объявлено там, где символ используется/
    );
});

test("местное имя не закрывает функцию, которую рядом вызывают", async () => {
    const source = "Macro Calc()\nEnd;\nMacro Run()\n  Var ^total;\n" +
        "  total = Calc();\nEnd;\nMacro Alone()\n  Calc();\nEnd;\n";

    assert.match(
        await symbolConflict({ "main.mac": source }, "calc"),
        /уже используется: строка 5/
    );
    assert.strictEqual(
        await symbolConflict({ "main.mac": source }, "Alone"),
        undefined,
        "в этой области Alone не вызывают"
    );
});

(async () => {
    let failed = 0;

    for (const [name, action] of tests) {
        try {
            await action();
            console.log("[OK] " + name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + name);
            console.error(error);
        }
    }

    console.log(`\nПройдено: ${tests.length - failed}\nОшибок: ${failed}`);
    process.exitCode = failed > 0 ? 1 : 0;
})();
