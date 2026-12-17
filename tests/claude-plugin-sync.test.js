"use strict";

/*
 * Плагин Claude Code из пакета расширения: постоянный каталог и подключение.
 *
 * Каталог расширения меняется с каждой версией, а Claude Code читает плагин из
 * того каталога, откуда его поставили. Поэтому расширение держит копию в
 * постоянном месте и обновляет её при смене версии; подключение — одна команда.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    claudePluginVersion,
    connectClaudePlugin,
    findClaudeCli,
    manualClaudeCommands,
    syncClaudePlugin
} = require("../client/out/claudePlugin");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-claude-plugin-"));

function write(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
}

function makeSource(directory, version, extra) {
    write(path.join(directory, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ name: "rsl-plus", plugins: [{ name: "rsl-plus", source: "./claude-plugin" }] }));
    write(path.join(directory, "claude-plugin", ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "rsl-plus", version }));
    write(path.join(directory, "claude-plugin", "run.cmd"), "@echo off\r\n");
    write(path.join(directory, "claude-plugin", "skills", "rsl-code", "SKILL.md"), "навык " + version);

    if (extra) {
        write(path.join(directory, "claude-plugin", extra), "old");
    }
}

async function testSyncCopiesAndUpdates() {
    const home = path.join(ROOT, "home");
    const v1 = path.join(ROOT, "ext-1.5.0");
    const v2 = path.join(ROOT, "ext-1.5.1");
    makeSource(v1, "1.5.0", "obsolete.txt");
    makeSource(v2, "1.5.1");

    const first = await syncClaudePlugin(v1, home);
    assert.deepStrictEqual(first, { changed: true, version: "1.5.0", previous: undefined });
    assert.strictEqual(claudePluginVersion(home), "1.5.0");
    assert.ok(fs.existsSync(path.join(home, ".claude-plugin", "marketplace.json")));
    assert.ok(fs.existsSync(path.join(home, "claude-plugin", "obsolete.txt")));

    /* Та же версия — каталог не трогается. */
    const runCmd = path.join(home, "claude-plugin", "run.cmd");
    const stamp = fs.statSync(runCmd).mtimeMs;
    assert.strictEqual((await syncClaudePlugin(v1, home)).changed, false);

    const second = await syncClaudePlugin(v2, home);
    assert.deepStrictEqual(second, { changed: true, version: "1.5.1", previous: "1.5.0" });
    assert.strictEqual(
        fs.readFileSync(path.join(home, "claude-plugin", "skills", "rsl-code", "SKILL.md"), "utf8"),
        "навык 1.5.1"
    );
    assert.ok(!fs.existsSync(path.join(home, "claude-plugin", "obsolete.txt")));
    /* Неизменившийся файл не переписан: run.cmd мог исполняться. */
    assert.strictEqual(fs.statSync(runCmd).mtimeMs, stamp);
    console.log("[OK] постоянный каталог плагина следует версии расширения");
}

function testFindClaude() {
    const appData = path.join(ROOT, "AppData");
    const older = path.join(appData, "Claude", "claude-code", "2.1.9", "a", "claude.exe");
    const newer = path.join(appData, "Claude", "claude-code", "2.1.10", "b", "claude.exe");
    write(older, "");
    write(newer, "");

    if (process.platform === "win32") {
        assert.strictEqual(
            findClaudeCli({ APPDATA: appData, USERPROFILE: ROOT, PATH: "" }),
            newer
        );

        const onPath = path.join(ROOT, "bin", "claude.exe");
        write(onPath, "");
        assert.strictEqual(
            findClaudeCli({ APPDATA: appData, USERPROFILE: ROOT, PATH: path.dirname(onPath) }),
            onPath
        );
    }

    assert.strictEqual(
        findClaudeCli({ APPDATA: path.join(ROOT, "нет"), USERPROFILE: ROOT, HOME: ROOT, PATH: "" }),
        undefined
    );
    console.log("[OK] claude находится в PATH и в приложении Claude, новейшая версия");
}

function stub(marketplaces, plugins) {
    const calls = [];
    const run = async args => {
        calls.push(args.join(" "));
        const joined = args.join(" ");
        const stdout = joined === "plugin marketplace list --json"
            ? JSON.stringify(marketplaces)
            : joined === "plugin list --json"
                ? JSON.stringify(plugins)
                : "ok";

        return { code: 0, stdout, stderr: "" };
    };

    return { calls, run };
}

async function testConnect() {
    const home = path.join(ROOT, "home");
    const log = [];

    /* Подключён из репозитория — переподключить на постоянный каталог. */
    const fromRepo = stub(
        [{ name: "rsl-plus", path: "D:\\repo\\RSL-plus" }],
        [{ id: "rsl-plus@rsl-plus" }]
    );
    const message = await connectClaudePlugin(fromRepo.run, home, line => log.push(line));
    assert.deepStrictEqual(fromRepo.calls, [
        "plugin marketplace list --json",
        "plugin marketplace remove rsl-plus",
        "plugin marketplace add " + home,
        "plugin list --json",
        "plugin update rsl-plus@rsl-plus"
    ]);
    assert.ok(message.includes(home));
    assert.ok(log.includes("> claude plugin marketplace remove rsl-plus"));

    /* Ничего нет — подключить и поставить. */
    const fresh = stub([], []);
    await connectClaudePlugin(fresh.run, home, () => undefined);
    assert.deepStrictEqual(fresh.calls, [
        "plugin marketplace list --json",
        "plugin marketplace add " + home,
        "plugin list --json",
        "plugin install rsl-plus@rsl-plus"
    ]);

    /* Уже подключён отсюда — только обновить. */
    const same = stub([{ name: "rsl-plus", path: home.toUpperCase() }], [{ id: "rsl-plus@rsl-plus" }]);
    await connectClaudePlugin(same.run, home, () => undefined);
    assert.deepStrictEqual(
        same.calls,
        process.platform === "win32"
            ? ["plugin marketplace list --json", "plugin list --json", "plugin update rsl-plus@rsl-plus"]
            : same.calls
    );

    /* Ошибка шага — исключение с последней строкой вывода. */
    await assert.rejects(
        connectClaudePlugin(async () => ({ code: 3, stdout: "", stderr: "нет доступа" }), home, () => undefined),
        /кодом 3: нет доступа/u
    );
    assert.ok(manualClaudeCommands(home).includes("marketplace add \"" + home + "\""));
    console.log("[OK] подключение переподключает каталог плагинов и ставит или обновляет плагин");
}

(async () => {
    await testSyncCopiesAndUpdates();
    testFindClaude();
    await testConnect();
})().catch(error => {
    console.error(error);
    process.exit(1);
});
