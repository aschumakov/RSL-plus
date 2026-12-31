"use strict";

/**
 * Команда `rsl-plus` в процессе теста: та же функция, что зовёт bin.
 *
 * Свой процесс на каждый вопрос стоит на Windows полсекунды и ничего не
 * проверяет сверх этого. Настоящим процессом команду достаточно позвать один
 * раз: `runCliProcess`.
 */

const path = require("path");
const { spawnSync } = require("child_process");
const { runRslCli } = require("../../server/out/cli/main");

const CLI = path.join(__dirname, "..", "..", "bin", "rsl-plus.js");

async function runCli(args, cwd = process.cwd()) {
    const stdout = [];
    const stderr = [];
    const status = await runRslCli(args, cwd, {
        stdout: line => stdout.push(line + "\n"),
        stderr: line => stderr.push(line + "\n")
    });

    return { status, stdout: stdout.join(""), stderr: stderr.join("") };
}

function runCliProcess(args, options = {}) {
    const { status, stdout, stderr } = spawnSync(
        process.execPath, [CLI, ...args], { encoding: "utf8", ...options }
    );

    return { status, stdout, stderr };
}

module.exports = { runCli, runCliProcess };
