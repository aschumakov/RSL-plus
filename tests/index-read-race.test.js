"use strict";

/**
 * Файл правят, пока его читает индекс.
 *
 * Запись с составом старого текста и датой нового выглядит верной, и проверить
 * её больше нечем: дата и размер совпадают с диском.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { plan: test, runPlanned } = require("./helpers/suite");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-read-race-"));
const INDEX = path.join(ROOT, "index");

process.env.RSL_PLUS_INDEX_DIR = INDEX;
/* Удалённый файл ещё держит антивирус: папка пустеет не сразу. */
const remove = directory => fs.rmSync(directory, {
    recursive: true, force: true, maxRetries: 20, retryDelay: 50
});

process.on("exit", () => remove(ROOT));

const { runRslQuery } = require("../server/out/cli/queryCommands");
const { RslCatalogStore } = require("../server/out/indexing/catalogStore");
const {
    readCompactModule
} = require("../server/out/indexing/compactModuleReader");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const macro = name => "Macro " + name + "()\r\nEnd;\r\n";
const uriOf = file => pathToFileURL(file).toString();
const stampOf = file => {
    const { mtimeMs, size } = fs.statSync(file);

    return { mtimeMs, size };
};
let projects = 0;

function project(files) {
    const directory = path.join(ROOT, "project" + ++projects);

    fs.mkdirSync(directory);
    remove(INDEX);

    for (const [name, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(directory, name), text);
    }

    return directory;
}

async function run(directory, command, ...args) {
    const lines = [];
    const errors = [];
    const code = await runRslQuery(
        command, [...args, "--context", directory], directory,
        {
            stdout: line => lines.push(line),
            stderr: line => errors.push(line)
        }
    );

    assert.strictEqual(code, 0, errors.join("\n"));

    return lines.join("\n");
}

/** Выполнить работу; before и after зовутся вокруг каждого чтения файла. */
async function whileReading(file, { before, after }, work) {
    const original = fs.promises.readFile;
    let reads = 0;

    fs.promises.readFile = async (target, ...rest) => {
        /* relative, а не ===: у путей бывает разный регистр буквы диска. */
        if (path.relative(String(target), file) !== "") {
            return original.call(fs.promises, target, ...rest);
        }

        reads++;
        before?.(reads);

        const content = await original.call(fs.promises, target, ...rest);

        after?.(reads);

        return content;
    };

    try {
        await work();
    } finally {
        fs.promises.readFile = original;
    }

    assert.ok(reads > 0, "чтение не перехвачено");

    return reads;
}

test("index build: правка сразу после чтения не остаётся незамеченной", async () => {
    const directory = project({ "a.mac": macro("First"), "b.mac": macro("Old") });
    const file = path.join(directory, "b.mac");

    await whileReading(file, {
        after: read => read === 1 &&
            fs.writeFileSync(file, macro("NewNameAfterRead"))
    }, () => run(directory, "index", "catalog"));

    assert.match(await run(directory, "def", "NewNameAfterRead"), /b\.mac/u);
    assert.doesNotMatch(await run(directory, "def", "Old"), /b\.mac:/u);
});

test("файл, который меняют без остановки, в индекс не попадает", async () => {
    const directory = project({ "a.mac": macro("First"), "b.mac": macro("Old") });
    const file = path.join(directory, "b.mac");
    let last = "";
    const reads = await whileReading(file, {
        after: read => fs.writeFileSync(
            file, macro(last = "Next" + "x".repeat(read))
        )
    }, () => run(directory, "index", "catalog"));

    assert.ok(reads < 10, "чтений: " + reads);
    assert.match(await run(directory, "def", last), /b\.mac/u);
    assert.match(await run(directory, "def", "First"), /a\.mac/u);
});

test("граф: правка между каталогом и подсчётом ссылок", async () => {
    const directory = project({
        "main.mac": "Import one, two;\r\nMacro Main()\r\n  Shared();\r\nEnd;\r\n",
        "one.mac": macro("Shared"),
        "two.mac": macro("Shared")
    });
    const usesOf = async name =>
        (await run(directory, "refs", "Shared", "--in", name))
            .split("\n").filter(line => /main\.mac:3/u.test(line)).length;

    await run(directory, "index", "build");

    const [winner, other] = await usesOf("one.mac") > 0
        ? ["one.mac", "two.mac"] : ["two.mac", "one.mac"];

    assert.strictEqual(await usesOf(other), 0, "вызов ведёт к одному из двух");
    remove(INDEX);

    /* Первое чтение — каталог, второе — граф: правка прямо перед ним. */
    const file = path.join(directory, winner);

    await whileReading(file, {
        before: read => read === 2 && fs.writeFileSync(file, macro("Renamed"))
    }, () => run(directory, "index", "build"));

    assert.strictEqual(await usesOf(other), 1, "вызов теперь ведёт к другому");
});

test("сервер: дата записи — от прочитанного текста", async () => {
    const directory = project({ "b.mac": macro("Old") });
    const file = path.join(directory, "b.mac");
    const store = new RslCatalogStore({ saveDebounceMs: 600_000 });
    const response = await readCompactModule({
        id: 1, uri: uriOf(file), generation: 1
    });

    fs.writeFileSync(file, macro("NewNameAfterRead"));
    await store.record(
        response.uri, response.declarations, response.imports,
        response.fileReferences, response.details, response.stamp
    );

    assert.strictEqual(await store.isUnchanged(uriOf(file)), false);
});

test("правка, пришедшая раньше ответа git, отменяет запись", async () => {
    const directory = project({ "b.mac": macro("Old") });
    const file = path.join(directory, "b.mac");
    const store = new RslCatalogStore({ saveDebounceMs: 600_000 });
    let answer;

    store.useGitSnapshot(new Promise(resolve => answer = resolve));

    const writing = store.record(
        uriOf(file), [], [], [], undefined, stampOf(file)
    );

    await pause(20);
    store.invalidate(uriOf(file));
    answer({ cleanBlob: () => "blob" });
    await writing;

    assert.strictEqual(store.isConfirmed(uriOf(file)), false);
});

test("хэш git не достаётся тексту, написанному после снимка", async () => {
    const directory = project({ "b.mac": macro("Old") });
    const file = path.join(directory, "b.mac");
    const git = Promise.resolve({ cleanBlob: () => "blob" });
    const session = () => {
        const store = new RslCatalogStore({ saveDebounceMs: 600_000 });

        store.configurePersistence(path.join(INDEX, "catalog"));
        store.useGitSnapshot(git);

        return store;
    };
    const first = session();

    await pause(20);
    fs.writeFileSync(file, macro("New"));
    await first.record(uriOf(file), [], [], [], undefined, stampOf(file));
    await first.flush();

    /* Правку той же длины откатили: хэш снова верен, а запись — нет. */
    fs.writeFileSync(file, macro("Old"));

    const second = session();

    assert.strictEqual(await second.load([uriOf(file)]), 1);
    assert.strictEqual(await second.confirmByGit(), 0);
});

runPlanned();
