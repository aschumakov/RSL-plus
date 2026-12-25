"use strict";

/**
 * npm run where на системе, где регистр имён файлов важен.
 *
 * Там признак ts.sys.useCaseSensitiveFileNames истинен, и служба TypeScript
 * зовёт его как функцию; на Windows он ложен, и ошибки не видно.
 */

const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const { test } = require("./helpers/suite");

test("where находит член класса и не путает регистр файлов", () => {
    const script = path.join(__dirname, "..", "build", "where.js");
    const { stdout, stderr, status } = spawnSync(process.execPath, ["-e", `
        require("typescript").sys.useCaseSensitiveFileNames = true;
        process.argv[2] = "RslImportLinks.importersOf";
        require(${JSON.stringify(script)});
    `, "-"], { cwd: path.join(__dirname, ".."), encoding: "utf8" });

    assert.strictEqual(status, 0, stderr);
    assert.match(stdout, /importLinks\.ts:\d+ {2}method RslImportLinks/u);
    assert.match(stdout, /importerNames\.ts:\d/u);
});
