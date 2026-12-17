"use strict";

/*
 * Копия файла проекта, открытая из другой папки, — не второй модуль проекта.
 *
 * В одном окне часто открыты файл репозитория и его доработанная версия из
 * папки задачи или загрузок. Раньше открытая копия записывалась в каталог
 * проекта, и каждый Import этого имени получал «неоднозначен: …Downloads…,
 * …rsmacro…». Неоднозначность — это два одноимённых файла В ПРОЕКТЕ.
 */

const assert = require("assert");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const {
    buildImportResolutionDiagnostics
} = require("../server/out/diagnostics/importResolutionDiagnostics");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");

const base = path.join(os.tmpdir(), "rsl-outside-copy");
const project = path.join(base, "rsmacro");
const downloads = path.join(base, "Downloads");
const uri = file => pathToFileURL(file).toString();

const projectCopy = uri(path.join(project, "custom", "bscardsoap.mac"));
const downloadedCopy = uri(path.join(downloads, "bscardsoap.mac"));
const importer = uri(path.join(project, "retail", "payment.mac"));
const downloadedImporter = uri(path.join(downloads, "task.mac"));
const source = "Import bscardsoap;\nMacro Test()\nEnd;";

function ambiguity(index, file) {
    const module = index.updateOpenModule(file, source, 1);

    return buildImportResolutionDiagnostics(module, index, { structure: true })
        .filter(item => item.code === "ambiguous-import");
}

function projectIndex() {
    const index = new WorkspaceIndex();
    index.setWorkspaceRoots([project]);
    index.registerWorkspaceFiles([projectCopy]);

    return index;
}

function testOpenCopyDoesNotMakeImportAmbiguous() {
    const index = projectIndex();
    index.updateOpenModule(downloadedCopy, "Macro Send()\nEnd;", 1);

    assert.deepStrictEqual(ambiguity(index, importer), []);
    assert.deepStrictEqual(ambiguity(index, downloadedImporter), []);

    const resolved = index.resolveWorkspaceFile("bscardsoap");
    assert.strictEqual(resolved.kind, "resolved");
    assert.strictEqual(resolved.value, projectCopy);
    assert.ok(!index.hasWorkspaceFile(downloadedCopy));
    assert.ok(!index.getWorkspaceFileUris().includes(downloadedImporter));
    assert.ok(index.getWorkspaceFileUris().includes(importer));
    console.log("[OK] копия вне проекта не делает Import неоднозначным");
}

function testTwoProjectFilesStayAmbiguous() {
    const index = projectIndex();
    index.registerWorkspaceFiles([
        uri(path.join(project, "retail", "bscardsoap.mac"))
    ]);

    const found = ambiguity(index, importer);
    assert.strictEqual(found.length, 1);
    assert.ok(found[0].message.includes("custom/bscardsoap.mac"));
    assert.ok(found[0].message.includes("retail/bscardsoap.mac"));
    assert.ok(!found[0].message.includes("Downloads"));
    console.log("[OK] два одноимённых файла проекта — по-прежнему неоднозначность");
}

function testNoFolderOpenedKeepsOldRule() {
    const index = new WorkspaceIndex();
    index.updateOpenModule(downloadedCopy, "Macro Send()\nEnd;", 1);

    assert.ok(index.hasWorkspaceFile(downloadedCopy));
    console.log("[OK] без открытой папки открытые файлы и есть проект");
}

function testRootsSetLaterDropTheCopy() {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles([projectCopy]);
    index.updateOpenModule(downloadedCopy, "Macro Send()\nEnd;", 1);
    assert.strictEqual(index.resolveWorkspaceFile("bscardsoap").kind, "ambiguous");

    index.setWorkspaceRoots([project]);

    assert.ok(!index.hasWorkspaceFile(downloadedCopy));
    assert.strictEqual(index.resolveWorkspaceFile("bscardsoap").kind, "resolved");
    console.log("[OK] корни, заданные позже, убирают копию из проекта");
}

testOpenCopyDoesNotMakeImportAmbiguous();
testTwoProjectFilesStayAmbiguous();
testNoFolderOpenedKeepsOldRule();
testRootsSetLaterDropTheCopy();
