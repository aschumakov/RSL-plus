"use strict";

/**
 * Отметка о пройденном наборе: код изменился — набор обязан идти заново.
 *
 * Ошибка здесь дорога: лишняя отметка выпустила бы непроверенную сборку.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
    passedRun, rememberPassedRun, sourceFingerprint
} = require("./helpers/passedRun");
const { test } = require("./helpers/suite");
const { temporaryDirectory } = require("./helpers/temp");

const ROOT = temporaryDirectory("rsl-passed-");
const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(ROOT, name)), { recursive: true });
    fs.writeFileSync(path.join(ROOT, name), text);
};

write("server/src/a.ts", "1");
write("tests/a.test.js", "1");
write("package.json", "{}");

test("отметка действует, пока код прежний", () => {
    const before = sourceFingerprint(ROOT);

    assert.strictEqual(passedRun(ROOT, before), undefined);
    rememberPassedRun(ROOT, { fingerprint: before, files: 1 });
    assert.strictEqual(passedRun(ROOT, before).files, 1);

    /* Собранное, описания и пакеты на исход не влияют. */
    for (const name of [
        "CHANGELOG.md", "docs/dev/map.md", "server/out/a.js", "rsl.vsix",
        "bin/rsl-plus-cli.js", "client/node_modules/x/index.js"
    ]) {
        write(name, "new");
        assert.strictEqual(sourceFingerprint(ROOT), before, name);
    }
});

test("правка, новый, удалённый и переименованный файл снимают отметку", () => {
    const seen = new Set([sourceFingerprint(ROOT)]);
    const changed = (about, action) => {
        action();

        const now = sourceFingerprint(ROOT);

        assert.ok(!seen.has(now), about);
        assert.strictEqual(passedRun(ROOT, now), undefined, about);
        seen.add(now);
    };

    changed("исходник", () => write("server/src/a.ts", "2"));
    changed("тест", () => write("tests/a.test.js", "2"));
    changed("новый файл", () => write("claude-plugin/skills/SKILL.md", "x"));
    changed("имя", () => fs.renameSync(
        path.join(ROOT, "server/src/a.ts"), path.join(ROOT, "server/src/b.ts")
    ));
    changed("удалён", () => fs.rmSync(path.join(ROOT, "server/src/b.ts")));
});
