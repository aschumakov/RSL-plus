"use strict";

/*
 * Кэш версий до 1.4 в workspaceStorage удаляется при запуске расширения:
 * только известные файлы, остальное в каталоге остаётся.
 */

const assert = require("assert");
const fs = require("fs");
const Module = require("module");
const os = require("os");
const path = require("path");

/* extension.js требует vscode и языковой клиент: для этой функции они не нужны. */
const stub = new Proxy(function () {}, {
    get: (_target, name) => name === "__esModule" ? false : stub,
    construct: () => stub,
    apply: () => stub
});
const load = Module._load;
Module._load = function (request, ...rest) {
    return request === "vscode" || request.startsWith("vscode-languageclient")
        ? stub
        : load.call(this, request, ...rest);
};

const { removeLegacyIndexCache } = require("../client/out/commands/clearIndex");
const { removeTree } = require("./helpers/temp");

Module._load = load;

(async () => {
    const storage = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-legacy-"));

    fs.writeFileSync(path.join(storage, "reference-index-v2.json"), "{}");
    fs.writeFileSync(path.join(storage, "compact-modules-v1.json"), "{}");
    fs.mkdirSync(path.join(storage, "catalog-store-v1", "inner"), { recursive: true });
    fs.writeFileSync(path.join(storage, "catalog-store-v1", "inner", "a.bin"), "x");
    fs.mkdirSync(path.join(storage, "reference-shards-v1"));
    fs.writeFileSync(path.join(storage, "performance.log"), "чужое");

    await removeLegacyIndexCache({ fsPath: storage });

    assert.deepStrictEqual(fs.readdirSync(storage), ["performance.log"]);

    /* Нет каталога или нет хранилища — без ошибок. */
    await removeLegacyIndexCache(undefined);
    await removeLegacyIndexCache({ fsPath: path.join(storage, "нет") });

    removeTree(storage);
    console.log("[OK] прежний кэш удалён, чужие файлы остались");
    console.log("\nПройдено: 1");
})().catch(error => {
    console.error("[FAIL]", error);
    process.exitCode = 1;
});
