"use strict";

/**
 * Файл `.inc` — такой же макрос, как `.mac`.
 *
 * Поставка держит в них общие константы: `Import "gtconst.inc"` стоит в
 * десятках макросов. Плагин знал только `.mac`: имена оттуда были не найдены,
 * а сам файл не попадал ни в индекс, ни в проверку.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

process.env.RSL_PLUS_INDEX_DIR =
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-inc-index-"));

const { collectRslMacFiles } = require("../server/out/config/projectFiles");
const { RslMcpTools } = require("../server/out/cli/mcpTools");
const { rslImportText } = require("../server/out/language/importText");
const {
    moduleReferenceKey, normalizeModuleName
} = require("../server/out/language/moduleName");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    buildImportEdit
} = require("../server/out/features/completion/autoImportProvider");
const {
    buildRslFileRenameEdit
} = require("../server/out/features/fileRenameProvider");
const { plan: test, runPlanned } = require("./helpers/suite");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-inc-"));
const uriOf = name => pathToFileURL(path.join(ROOT, name)).toString();
const FILES = {
    "consts.inc": "Const RG_FOREX = 20;\nMacro FromInc()\nEnd;\n",
    "consts.mac": "Macro FromMac()\nEnd;\n",
    "user.mac": "Import \"consts.inc\";\nMacro Main()\n  FromInc();\n" +
        "  ExecMacroFile(\"consts.inc\", \"FromInc\");\nEnd;\n"
};

for (const [name, text] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(ROOT, name), text);
}

function projectIndex() {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles(Object.keys(FILES).map(uriOf));

    for (const [name, text] of Object.entries(FILES)) {
        index.updateExternalModule(uriOf(name), text, 1);
    }

    return index;
}

test("имя с .inc — другой модуль, чем то же имя без расширения", () => {
    assert.strictEqual(normalizeModuleName("CONSTS.inc"), "consts.inc");
    assert.strictEqual(normalizeModuleName("consts"), "consts.mac");
    assert.notStrictEqual(
        moduleReferenceKey("consts.inc"), moduleReferenceKey("consts"));

    const index = projectIndex();

    assert.strictEqual(
        index.resolveWorkspaceFile("consts.inc").value, uriOf("consts.inc"));
    assert.strictEqual(
        index.resolveWorkspaceFile("consts").value, uriOf("consts.mac"));
});

test(".inc входит в файлы проекта, находится и правится", async () => {
    assert.deepStrictEqual(
        collectRslMacFiles(ROOT).map(file => path.basename(file)),
        ["consts.inc", "consts.mac", "user.mac"]);

    const tools = new RslMcpTools(ROOT);
    const ask = async (tool, args) => String(await tools.call(tool, args));

    assert.match(await ask("rsl_find", { name: "FromInc" }), /consts\.inc:2/u);
    assert.match(await ask("rsl_usages", { name: "FromInc" }), /user\.mac:3/u);
    assert.match(await ask("rsl_usages", { name: "consts.inc" }), /user\.mac/u);
    assert.match(
        await ask("rsl_file", { file: "consts.inc", view: "outline" }),
        /FromInc/u);
});

test("Auto Import пишет имя с расширением в кавычках", () => {
    assert.strictEqual(rslImportText("consts"), "consts");
    assert.strictEqual(rslImportText("sub\\consts"), "sub\\consts");
    assert.strictEqual(rslImportText("consts.inc"), "\"consts.inc\"");
    assert.strictEqual(rslImportText("my-lib"), "\"my-lib.mac\"");
    assert.strictEqual(rslImportText("a-b\\lib"), "\"a-b\\\\lib.mac\"");

    const index = projectIndex();

    assert.match(
        buildImportEdit(
            index.getModule(uriOf("consts.mac")), index, uriOf("consts.inc")
        ).newText,
        /^Import "consts\.inc";/u);
    assert.strictEqual(
        buildImportEdit(
            index.getModule(uriOf("user.mac")), index, uriOf("consts.inc")),
        undefined, "уже подключён");
});

test("переименование .inc правит ссылки, со сменой расширения тоже", async () => {
    const renamed = async (from, to, text) => {
        const index = projectIndex();

        if (text) {
            index.updateExternalModule(uriOf("user.mac"), text, 2);
        }

        const edit = await buildRslFileRenameEdit(
            { index, getDocument: () => undefined, log: () => undefined },
            [{ oldUri: uriOf(from), newUri: uriOf(to) }]);

        return (edit?.changes[uriOf("user.mac")] || [])
            .map(item => item.newText).sort();
    };

    assert.deepStrictEqual(
        await renamed("consts.inc", "shared.inc"),
        ["\"shared.inc\"", "shared.inc"]);
    assert.deepStrictEqual(await renamed("consts.mac", "shared.mac"), []);

    fs.writeFileSync(path.join(ROOT, "user.mac"),
        "Import consts;\nExecMacroFile(\"consts.mac\", \"FromMac\");\n");
    assert.deepStrictEqual(
        await renamed("consts.mac", "shared.inc", fs.readFileSync(
            path.join(ROOT, "user.mac"), "utf8")),
        ["\"shared.inc\"", "\"shared.inc\""]);
    fs.writeFileSync(path.join(ROOT, "user.mac"), FILES["user.mac"]);
});

runPlanned();
