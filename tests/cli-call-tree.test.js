"use strict";

/**
 * Дерево вызовов: `def --tree N` и rsl_find с tree — «что делает макрос».
 *
 * Подписи всех вызываемых процедур проекта на N уровней одним ответом;
 * процедура, уже показанная выше, второй раз не раскрывается.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { runCli } = require("./helpers/cli");
const { plan: test, runPlanned } = require("./helpers/suite");
const { temporaryDirectory } = require("./helpers/temp");

const ROOT = temporaryDirectory("rsl-tree-");

process.env.RSL_PLUS_INDEX_DIR = temporaryDirectory("rsl-tree-index-");

const write = (name, lines) => fs.writeFileSync(path.join(ROOT, name), lines.join("\r\n") + "\r\n");
const run = async (...args) => {
    const { status, stdout, stderr } =
        await runCli([...args, "--context", ROOT]);

    if (status !== 0) {
        throw new Error(stderr);
    }

    return stdout;
};

write("main.mac", ["Import lib;", "", "Macro Top(x)", "    Mid(x);", "    Leaf();", "End;"]);
write("lib.mac", [
    "Macro Mid(a)", "    Leaf();", "    Deep(1, 2);", "End;", "",
    "Macro Leaf()", "End;", "",
    "Macro Deep(p, q)", "    Leaf();", "End;"
]);
test("дерево вызовов: уровни, подписи, повтор не раскрывается", async () => {
    await run("index", "build");
    assert.ok((await run("def", "Top", "--tree", "2")).includes([
        "дерево вызовов, уровней 2: процедур проекта 3",
        "  lib.mac:1  macro Mid(a)",
        "    lib.mac:6  macro Leaf()",
        "    lib.mac:9  macro Deep(p, q)",
        "  lib.mac:6  macro Leaf()  // см. выше"
    ].join("\n")));

    const flat = await run("def", "Top", "--tree", "1");

    assert.match(flat, /дерево вызовов, уровней 1: процедур проекта 2\n {2}lib\.mac:1 {2}macro Mid\(a\)\n {2}lib\.mac:6 {2}macro Leaf\(\)/u);
    assert.doesNotMatch(flat, /Deep/u);
    await assert.rejects(run("def", "Top", "--tree", "9"), /уровней от 1 до 5/u);
});

void runPlanned();
