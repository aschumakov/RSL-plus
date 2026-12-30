"use strict";

/**
 * Маска файлов RSL одна у клиента и сервера и не различает регистр: в поставке
 * сотни файлов `.MAC`.
 */

const assert = require("assert");
const minimatch = require("../client/node_modules/minimatch");

const capabilities = require("../server/out/services/serverCapabilities");
const { isRslFileName } = require("../server/out/language/moduleName");
const { test } = require("./helpers/suite");

const [{ pattern: { glob: RSL_FILES_GLOB } }] = Object.values(capabilities)
    .map(item => item?.workspace?.fileOperations?.willRename?.filters)
    .find(Boolean);

test("маска и проверка имени отвечают одинаково", () => {
    for (const [name, expected] of [
        ["a/lib.mac", true], ["a/LIB.MAC", true], ["Lib.Mac", true],
        ["a/b/const.inc", true], ["CONST.INC", true],
        ["lib.macro", false], ["lib.mac.bak", false], ["mac", false]
    ]) {
        assert.strictEqual(minimatch(name, RSL_FILES_GLOB), expected, name);
        assert.strictEqual(isRslFileName(name), expected, name);
    }
});
