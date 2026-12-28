"use strict";

/**
 * «Проверь мои изменения»: changes печатает только новые проблемы.
 *
 * Давние предупреждения изменённого файла не показываются, сдвиг строк
 * после правки не делает старое сообщение новым, а исправленное
 * считается как исчезнувшее.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-change-problems-"));

process.env.RSL_PLUS_INDEX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-change-index-"));

const write = (name, lines) => fs.writeFileSync(path.join(ROOT, name), lines.join("\r\n") + "\r\n");
const git = (...args) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args
], { cwd: ROOT, stdio: "pipe" });
const changes = () => execFileSync(process.execPath, [CLI, "changes", "HEAD", "--context", ROOT], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
});

write("main.mac", [
    "Macro Run()",
    "    var oldUnused = 1;",
    "    var fixedLater = 2;",
    "    return 0;",
    "End;"
]);
git("init", "-q");
git("add", "-A");
git("commit", "-qm", "1");

function testOnlyNew() {
    write("main.mac", [
        "// строка сверху сдвигает всё ниже",
        "Macro Run()",
        "    var oldUnused = 1;",
        "    var fixedLater = 2;",
        "    if (fixedLater",
        "    return 0;",
        "End;"
    ]);

    const out = changes();

    /* fixedLater теперь читается: его «не используется» исчезло. */
    assert.match(out, /^# проверка изменённых файлов: новых ошибок [1-9]\d*, предупреждений 0; исчезло прежних: 1; давние не показаны$/mu);
    assert.match(out, /^main\.mac:5 {2}E /mu);
    assert.doesNotMatch(out, /oldUnused/u);
    console.log("[OK] показаны только новые ошибки, давнее предупреждение — нет");
}

function testFixed() {
    write("main.mac", [
        "Macro Run()",
        "    var oldUnused = 1;",
        "    var fixedLater = 2;",
        "    return fixedLater;",
        "End;"
    ]);

    assert.match(changes(), /новых ошибок 0, предупреждений 0; исчезло прежних: 1;/u);
    console.log("[OK] исправленное предупреждение считается исчезнувшим");
}

function testUnchanged() {
    git("checkout", "--", "main.mac");
    assert.doesNotMatch(changes(), /проверка изменённых/u);
    console.log("[OK] без изменений проверки нет");
}

function testDeletedFile() {
    write("lib.mac", ["Macro Rate(a)", "    return a;", "End;"]);
    write("caller.mac", [
        "Macro Go()", '    ExecMacroFile("lib.mac", "Rate", 1);', "End;"
    ]);
    git("add", "-A");
    git("commit", "-qm", "2");
    fs.rmSync(path.join(ROOT, "lib.mac"));

    assert.match(changes(),
        /lib\.mac {2}\/\/ удалена: macro Rate\(a\)\r?\n {2}остались вызовы без объявления: 1: caller\.mac:2/u);
    git("checkout", "--", "lib.mac");
    console.log("[OK] удалён весь файл: вызовы через ExecMacroFile названы");
}

function testChangedCaller() {
    const heir = name => [
        "Class TBase()", "    Macro Cost(a)", "        return a;", "    End;", "End;",
        "Class (TBase) TChild()", "    Macro " + name + "(a)", "        return 0;",
        "    End;", "End;"
    ];
    const caller = top => [
        "Import kin;", ...top, "Macro Use()", "    Var d:TChild = TChild();",
        "    return d.Cost(1);", "End;"
    ];

    write("kin.mac", heir("Cost"));
    write("user.mac", caller([]));
    git("add", "-A");
    git("commit", "-qm", "3");
    write("kin.mac", heir("Other"));
    write("user.mac", caller(["// зовущий файл", "// тоже изменён"]));

    assert.match(changes(),
        /удалён метод: macro TChild\.Cost\(a\)\r?\n {2}теперь зовут TBase\.Cost из kin\.mac: 1: user\.mac:6/u);
    console.log("[OK] зовущий файл тоже изменён: прежнее место вызова узнано");
}

testOnlyNew();
testFixed();
testUnchanged();
testDeletedFile();
testChangedCaller();
