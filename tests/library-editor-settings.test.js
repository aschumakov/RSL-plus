"use strict";

/*
 * Библиотеки поставки для агента и командной строки.
 *
 * Пользователь задаёт их один раз — rslPlus.imports.libraryPaths в VS Code.
 * Раньше команды и сервер MCP их не видели, а заданные через rsl-plus.json
 * искали только в корне библиотеки: Mac\Cb\likepy.mac оставался «не найден».
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { canonicalPath } = require("../server/out/core/identity/filePath");

const ROOT = canonicalPath(
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-libsettings-"))
);
const PROJECT = path.join(ROOT, "rsmacro");
const LIBRARY = path.join(ROOT, "RS-Bank.macro", "Mac");
const SETTINGS = path.join(ROOT, "Code", "User", "settings.json");

process.env.RSL_PLUS_INDEX_DIR = canonicalPath(
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-libsettings-index-"))
);
process.env.RSL_PLUS_VSCODE_SETTINGS = SETTINGS;

const {
    readEditorLibraryPaths,
    stripJsonComments
} = require("../server/out/core/editorSettingsFile");
const { projectLibraryPaths } = require("../server/out/cli/queryArguments");
const { runRslQuery } = require("../server/out/cli/queryCommands");
const { removeTree } = require("./helpers/temp");

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

write(path.join(PROJECT, "retail", "payment.mac"), "Import likepy;\r\nMacro Pay()\r\n    split(\"a\", \",\");\r\nEnd;\r\n");
write(path.join(LIBRARY, "Cb", "likepy.mac"), "Macro split(source, delim)\r\nEnd;\r\nMacro join(parts, delim)\r\nEnd;\r\n");
write(SETTINGS, [
    "{",
    "    // библиотеки поставки",
    "    \"editor.fontSize\": 14,",
    "    \"rslPlus.imports.libraryPaths\": [",
    "        " + JSON.stringify(PROJECT) + ",",
    "        " + JSON.stringify(LIBRARY) + ", /* поставка */",
    "    ],",
    "    \"files.exclude\": { \"**/*.bak\": true, },",
    "    \"note\": \"строка с // и /* внутри, }\"",
    "}"
].join("\n"));

async function query(command, ...argv) {
    const out = [];
    const err = [];
    const code = await runRslQuery(command, [...argv, "--context", PROJECT], PROJECT, {
        stdout: line => out.push(line),
        stderr: line => err.push(line)
    });

    return { code, out: out.join("\n"), err: err.join("\n") };
}

function testJsonWithComments() {
    const parsed = JSON.parse(stripJsonComments(fs.readFileSync(SETTINGS, "utf8")));

    assert.strictEqual(parsed.note, "строка с // и /* внутри, }");
    assert.deepStrictEqual(parsed["files.exclude"], { "**/*.bak": true });
    assert.deepStrictEqual(readEditorLibraryPaths(PROJECT), [PROJECT, LIBRARY]);
    console.log("[OK] пути библиотек читаются из settings.json с комментариями");
}

async function testModuleInLibrarySubfolder() {
    const outline = await query("outline", "likepy.mac");

    assert.strictEqual(outline.code, 0, outline.err);
    assert.ok(outline.out.includes("split"), outline.out);
    assert.ok(outline.out.includes("join"), outline.out);
    /* Файл вне проекта — полным путём, а не «../RS-Bank.macro/…». */
    assert.ok(
        outline.out.includes(path.join(LIBRARY, "Cb", "likepy.mac").split(path.sep).join("/")),
        outline.out
    );

    const imports = await query("imports", "retail/payment.mac");
    assert.strictEqual(imports.code, 0, imports.err);
    assert.ok(imports.out.includes("likepy.mac"), imports.out);
    assert.ok(imports.out.includes("не найдено 0"), imports.out);
    assert.ok(imports.out.includes("библиотек 1"), imports.out);
    assert.ok(imports.out.includes("likepy  (библиотека)"), imports.out);
    console.log("[OK] модуль из подкаталога библиотеки находится по имени");
}

function testFolderSettingsAndProjectFileWin() {
    const folderLibrary = path.join(ROOT, "folder-lib");
    fs.mkdirSync(folderLibrary, { recursive: true });
    write(path.join(PROJECT, ".vscode", "settings.json"),
        "{ \"rslPlus.imports.libraryPaths\": [\"${workspaceFolder}/../folder-lib\"] }");
    assert.deepStrictEqual(projectLibraryPaths(PROJECT), [folderLibrary]);

    write(path.join(PROJECT, "rsl-plus.json"),
        JSON.stringify({ imports: { libraryPaths: ["../RS-Bank.macro/Mac"] } }));
    assert.deepStrictEqual(projectLibraryPaths(PROJECT), [LIBRARY]);

    fs.rmSync(path.join(PROJECT, "rsl-plus.json"));
    removeTree(path.join(PROJECT, ".vscode"));
    console.log("[OK] настройка папки сильнее пользовательской, rsl-plus.json сильнее обеих");
}

function testNoSettings() {
    process.env.RSL_PLUS_VSCODE_SETTINGS = path.join(ROOT, "нет.json");
    assert.strictEqual(readEditorLibraryPaths(PROJECT), undefined);
    assert.deepStrictEqual(projectLibraryPaths(PROJECT), []);
    process.env.RSL_PLUS_VSCODE_SETTINGS = SETTINGS;
    console.log("[OK] без настроек библиотек нет, как и раньше");
}

(async () => {
    testJsonWithComments();
    await testModuleInLibrarySubfolder();
    testFolderSettingsAndProjectFileWin();
    testNoSettings();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
