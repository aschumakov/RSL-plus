"use strict";

/**
 * Дерево вызовов: `def --tree N` и rsl_find с tree — «что делает макрос».
 *
 * Подписи всех вызываемых процедур проекта на N уровней одним ответом;
 * процедура, уже показанная выше, второй раз не раскрывается.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-tree-"));

process.env.RSL_PLUS_INDEX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-tree-index-"));

const write = (name, lines) => fs.writeFileSync(path.join(ROOT, name), lines.join("\r\n") + "\r\n");
const run = (...args) => execFileSync(process.execPath, [CLI, ...args, "--context", ROOT], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
});

write("main.mac", ["Import lib;", "", "Macro Top(x)", "    Mid(x);", "    Leaf();", "End;"]);
write("lib.mac", [
    "Macro Mid(a)", "    Leaf();", "    Deep(1, 2);", "End;", "",
    "Macro Leaf()", "End;", "",
    "Macro Deep(p, q)", "    Leaf();", "End;"
]);
run("index", "build");

function testTree() {
    assert.ok(run("def", "Top", "--tree", "2").includes([
        "дерево вызовов, уровней 2: процедур проекта 3",
        "  lib.mac:1  macro Mid(a)",
        "    lib.mac:6  macro Leaf()",
        "    lib.mac:9  macro Deep(p, q)",
        "  lib.mac:6  macro Leaf()  // см. выше"
    ].join("\n")));

    const flat = run("def", "Top", "--tree", "1");

    assert.match(flat, /дерево вызовов, уровней 1: процедур проекта 2\n {2}lib\.mac:1 {2}macro Mid\(a\)\n {2}lib\.mac:6 {2}macro Leaf\(\)/u);
    assert.doesNotMatch(flat, /Deep/u);
    assert.throws(() => run("def", "Top", "--tree", "9"), /уровней от 1 до 5/u);
    console.log("[OK] дерево вызовов: уровни, подписи, повтор не раскрывается");
}

testTree();
