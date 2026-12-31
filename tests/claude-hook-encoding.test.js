"use strict";

/*
 * Хук плагина Claude Code: обычный Edit/Write не портит кодировку макроса.
 *
 * Правило: BOM UTF-8 — UTF-8, BOM UTF-16 — UTF-16, без BOM — CP866. Edit и
 * Write пишут UTF-8, поэтому для CP866 и UTF-16 правка отклоняется с
 * подсказкой rsl_edit.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const HOOK = path.join(__dirname, "..", "claude-plugin", "hooks", "guard-encoding.js");
const { verdict } = require(HOOK);
const { temporaryDirectory } = require("./helpers/temp");
const ROOT = temporaryDirectory("rsl-hook-");

/* «Привет» в CP866. */
const CP866 = Buffer.from([0x8F, 0xE0, 0xA8, 0xA2, 0xA5, 0xE2]);

fs.writeFileSync(path.join(ROOT, "cp866.mac"), Buffer.concat([
    Buffer.from("Macro A()\r\n  // "), CP866, Buffer.from("\r\nEnd;\r\n")
]));
fs.writeFileSync(path.join(ROOT, "bom.mac"), Buffer.concat([
    Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from("Macro A()\r\n  // Привет\r\nEnd;\r\n")
]));
fs.writeFileSync(path.join(ROOT, "wide.mac"), Buffer.concat([
    Buffer.from([0xFF, 0xFE]), Buffer.from("Macro A()\r\nEnd;\r\n", "utf16le")
]));
fs.writeFileSync(path.join(ROOT, "ascii.mac"), "Macro A()\r\nEnd;\r\n");

const edit = (file, newString, tool = "Edit") => verdict(
    tool,
    tool === "Write"
        ? { file_path: file, content: newString }
        : tool === "MultiEdit"
            ? { file_path: file, edits: [{ old_string: "A", new_string: newString }] }
            : { file_path: file, old_string: "A", new_string: newString },
    ROOT
);

function testRules() {
    assert.match(edit("cp866.mac", "B"), /cp866\.mac в CP866: Edit перепишет[^]*rsl_edit/u);
    assert.match(edit("wide.mac", "B"), /в UTF-16/u);
    assert.match(edit(path.join(ROOT, "cp866.mac"), "B", "MultiEdit"), /MultiEdit перепишет/u);
    assert.strictEqual(edit("bom.mac", "Пока"), undefined);
    assert.strictEqual(edit("ascii.mac", "B"), undefined);
    assert.match(edit("ascii.mac", "Б"), /без BOM, то есть в CP866/u);
    assert.match(edit("ascii.mac", "Б", "MultiEdit"), /без BOM/u);
    assert.match(edit("new.mac", "Macro Новая()\r\nEnd;", "Write"), /создаётся с кириллицей[^]*без old/u);
    assert.strictEqual(edit("new.mac", "Macro New()\r\nEnd;", "Write"), undefined);
    assert.strictEqual(edit("notes.txt", "Привет"), undefined);
    assert.strictEqual(edit("CP866.MAC", "B") !== undefined, fs.existsSync(path.join(ROOT, "CP866.MAC")));
    console.log("[OK] хук отличает CP866, UTF-16, BOM UTF-8 и новый файл");
}

function testProcess() {
    const run = input => execFileSync(process.execPath, [HOOK], {
        input: JSON.stringify(input),
        encoding: "utf8"
    });
    const denied = JSON.parse(run({
        tool_name: "Edit",
        tool_input: { file_path: "cp866.mac", old_string: "A", new_string: "B" },
        cwd: ROOT
    }));

    assert.strictEqual(denied.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.strictEqual(denied.hookSpecificOutput.permissionDecision, "deny");
    assert.strictEqual(run({ tool_name: "Edit", tool_input: { file_path: "x.ts" }, cwd: ROOT }), "");
    /* Испорченный ввод — правка проходит: хук не должен мешать работе. */
    assert.strictEqual(execFileSync(process.execPath, [HOOK], { input: "{", encoding: "utf8" }), "");

    const hooks = JSON.parse(fs.readFileSync(
        path.join(__dirname, "..", "claude-plugin", "hooks", "hooks.json"), "utf8"
    ));
    const entry = hooks.hooks.PreToolUse[0];
    assert.strictEqual(entry.matcher, "Edit|Write|MultiEdit");
    assert.match(entry.hooks[0].command, /run\.cmd" hooks\/guard-encoding\.js$/u);
    console.log("[OK] хук отвечает по протоколу PreToolUse и не мешает другим файлам");
}

testRules();
testProcess();
