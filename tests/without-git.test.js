"use strict";

/*
 * git не обязателен. Без него (или в папке вне репозитория) сохранённый
 * состав сверяется чтением, а «что изменено» честно отказывает, а не
 * отвечает пустым списком.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { readRslGitSnapshot } = require("../server/out/indexing/gitSnapshot");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const tests = [];
let passed = 0;
let failed = 0;

function test(name, action) {
    tests.push({ name, action });
}

/** PATH, где есть node, но нет git (на Linux git может лежать рядом с системным). */
function pathWithoutGit() {
    const folders = [path.dirname(process.execPath)];

    if (process.platform === "win32") {
        folders.push(path.join(process.env.SystemRoot || "C:\\Windows", "System32"));
    }

    const value = folders.join(path.delimiter);
    const probe = spawnSync("git", ["--version"], { env: { ...process.env, PATH: value } });

    return probe.error ? value : undefined;
}

const outside = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-no-git-"));
fs.writeFileSync(path.join(outside, "main.mac"), "Macro Run()\r\n  return 1;\r\nEnd;\r\n");

function cli(args, env = {}) {
    return spawnSync(process.execPath, [CLI, ...args], {
        cwd: outside,
        encoding: "utf8",
        env: { ...process.env, RSL_PLUS_INDEX_DIR: path.join(outside, ".index"), ...env }
    });
}

test("папка вне репозитория: снимка git нет, ошибки нет", async () => {
    const log = [];

    assert.strictEqual(await readRslGitSnapshot(outside, { log: line => log.push(line) }), undefined);
});

test("папка вне репозитория: запросы работают, changes отказывает", () => {
    const def = cli(["def", "Run"]);

    assert.strictEqual(def.status, 0, def.stderr);
    assert.match(def.stdout, /main\.mac:1/u);

    const changes = cli(["changes"]);

    assert.notStrictEqual(changes.status, 0);
    assert.match(changes.stderr, /не в репозитории git/u);
});

test("git не установлен: сверка чтением, changes называет причину", async () => {
    const noGit = pathWithoutGit();

    if (!noGit) {
        console.log("[SKIP] git не убрать из PATH");

        return;
    }

    const saved = process.env.PATH;
    const log = [];

    /* Проект — этот репозиторий: .git есть, а git нет. */
    process.env.PATH = noGit;

    try {
        const snapshot = await readRslGitSnapshot(path.join(__dirname, ".."), {
            log: line => log.push(line)
        });

        assert.strictEqual(snapshot, undefined);
        assert.match(log.join("\n"), /сверяется чтением/u);
    } finally {
        process.env.PATH = saved;
    }

    fs.mkdirSync(path.join(outside, ".git"));
    const changes = cli(["changes"], { PATH: noGit });

    assert.notStrictEqual(changes.status, 0);
    assert.match(changes.stderr, /git не найден/u);
});

(async () => {
    for (const item of tests) {
        try {
            await item.action();
            passed++;
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    console.log(failed === 0 ? "\nПройдено: " + passed : "\nПройдено: " + passed + ", провалено: " + failed);
    process.exitCode = failed === 0 ? 0 : 1;
})();
