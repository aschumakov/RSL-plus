"use strict";

/**
 * Граф ссылок: ответ обязан совпадать с прямым поиском при любых правках.
 *
 * Граф посчитан заранее, а ссылки файла зависят и от чужих модулей. Поэтому
 * здесь проверяется не он сам, а равенство: после каждой правки проекта
 * поиск с графом и поиск без него дают одно и то же.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { canonicalPath } = require("../server/out/core/identity/filePath");
const { pathToFileURL } = require("url");

const out = name => require("../server/out/" + name);
const { removeTree } = require("./helpers/temp");
const { RslReferenceGraph } = out("analysis/referenceGraph");
const { RslReferenceGraphService } = out("application/referenceGraphService");
const { buildRslReferenceGraph } = out("application/referenceGraphBuilder");
const { ReferenceIndex } = out("analysis/referenceIndex");
const { findRslReferencesInWorkspace } = out("analysis/references");
const { RslReferenceShardStore } = out("analysis/referenceShards");
const { RslCatalogStore } = out("indexing/catalogStore");
const { RslQuerySession } = out("cli/querySession");
const { uriKey } = out("core/identity/uriKey");

const tests = [];
const test = (name, action) => tests.push({ name, action });
const ROOT = canonicalPath(
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-graph-"))
);

process.env.RSL_PLUS_INDEX_DIR = path.join(ROOT, "index");

const PROJECT = path.join(ROOT, "project");
const at = name => path.join(PROJECT, name);
const uriOf = name => pathToFileURL(at(name)).toString();
const write = (name, ...lines) =>
    fs.writeFileSync(at(name), lines.join("\r\n") + "\r\n");

function reset() {
    removeTree(PROJECT);
    fs.mkdirSync(PROJECT);
    write("base.mac", "Macro Helper(a, b)", "End;", "", "Macro Other()", "End;");
    write("middle.mac", "Import base;", "Macro Middle()", "  Helper(1, 2);", "End;");
    write("far.mac", "Import middle;", "Macro Far()", "  Helper(1);", "End;");
    write("byname.mac", "Macro ByName()",
        '  ExecMacroFile("base", "Helper", 1, 2, 3);', "End;");
    write("alone.mac", "Macro Alone()", "  Other();", "End;");
}

/** Посчитать граф проекта и сохранить его, как это делает index build. */
async function build(session) {
    const graph = new RslReferenceGraph();
    const files = [];

    graph.configurePersistence(
        path.join(session.indexDirectory, "reference-graph-v1")
    );

    for await (const { file } of buildRslReferenceGraph({
        contextRoot: session.contextRoot,
        indexDirectory: session.indexDirectory
    })) {
        files.push(file);
    }

    await graph.accept(files);
    await graph.flush();

    return graph;
}

/** Использования имени с графом; без него обязано выйти то же. */
async function same(session, file, name) {
    const catalog = await session.freshCatalog();
    const graph = await session.references.openGraph();
    const declaration = catalog.record(at(file)).declarations
        .find(item => item.name === name);
    const project = session.references.project();
    const found = async shards => (await project.findReferences(
        at(file), declaration.selectionStart, new ReferenceIndex(), shards
    )).map(item => path.basename(item.uri) + ":" + (item.range.start.line + 1) +
        ":" + item.range.start.character + "-" + item.range.end.character);

    assert.ok(graph, "граф прочитан");

    const withGraph = await found(session.references.shards);

    assert.deepStrictEqual(withGraph, await found(new RslReferenceShardStore()));

    return withGraph;
}

test("граф отвечает то же, что прямой поиск, и хранит аргументы", async () => {
    reset();

    const session = new RslQuerySession(PROJECT);
    const graph = await build(session);

    assert.deepStrictEqual(await same(session, "base.mac", "Helper"), [
        "base.mac:1:6-12", "byname.mac:2:25-31", "far.mac:3:2-8",
        "middle.mac:3:2-8"
    ]);
    assert.deepStrictEqual(
        graph.linksTo(uriOf("base.mac"), "module/3:helper")
            .map(link => [path.basename(link.uri), link.from, link.args])
            .sort(),
        [
            ["byname.mac", "module/3:byname", 3],
            ["far.mac", "module/3:far", 1],
            ["middle.mac", "module/3:middle", 2]
        ]
    );
    assert.deepStrictEqual(
        graph.linksFrom(uriOf("middle.mac")).map(link => link.symbolId),
        ["module/3:helper"]
    );
});

test("граф помнит и места, о которых наверняка не сказать", async () => {
    reset();
    write("runs.mac", "Macro Runs(file)",
        '  ExecMacroFile(file, "Helper");', "End;");
    write("inside.mac", "Import base;", "Macro Inside(panel)",
        "  With (panel) Helper(1); End;", "End;");

    const session = new RslQuerySession(PROJECT);

    await build(session);

    const catalog = await session.freshCatalog();
    const graph = await session.references.openGraph();
    const place = catalog.record(at("base.mac")).declarations
        .find(({ name }) => name === "Helper").selectionStart;
    const doubtsOf = async shards => {
        const analysis = session.references.project();
        const doubts = new Map();

        analysis.openRequested(at("base.mac"));
        await findRslReferencesInWorkspace(
            analysis.index, analysis.resolver, new ReferenceIndex(),
            uriOf("base.mac"), place, true, () => false, shards, doubts
        );

        return [...doubts].map(([uri, doubt]) =>
            `${path.basename(uri)}: ${doubt}`).sort();
    };

    assert.ok(graph);
    assert.deepStrictEqual(
        await doubtsOf(session.references.shards),
        ["inside.mac: with", "runs.mac: file"]
    );
    assert.deepStrictEqual(
        await doubtsOf(new RslReferenceShardStore()),
        ["inside.mac: with", "runs.mac: file"]
    );
});

test("правки чужих модулей не оставляют в графе старых ссылок", async () => {
    reset();

    const session = new RslQuerySession(PROJECT);

    await build(session);
    await same(session, "base.mac", "Helper");

    /* Имя в среднем модуле заслонило дальнее. */
    write("middle.mac", "Import base;", "Macro Helper(x)", "End;");
    assert.deepStrictEqual(
        await same(session, "middle.mac", "Helper"),
        ["far.mac:3:2-8", "middle.mac:2:6-12"]
    );
    assert.deepStrictEqual(
        await same(session, "base.mac", "Helper"),
        ["base.mac:1:6-12", "byname.mac:2:25-31"]
    );

    /* Оборвалась цепочка Import. */
    write("middle.mac", "Macro Middle()", "End;");
    assert.strictEqual((await same(session, "base.mac", "Helper")).length, 2);

    /* И восстановилась. */
    write("middle.mac", "Import base;", "Macro Middle()", "End;");
    assert.strictEqual((await same(session, "base.mac", "Helper")).length, 3);

    /* Файл удалён, потом вернулся. */
    fs.rmSync(at("middle.mac"));
    assert.strictEqual((await same(session, "base.mac", "Helper")).length, 2);
    write("middle.mac", "Import base;", "Macro Middle()", "  Helper(1);", "End;");
    assert.strictEqual((await same(session, "base.mac", "Helper")).length, 4);

    /* Новый модуль, который уже импортировали. */
    write("alone.mac", "Import late;", "Macro Alone()", "  Late();", "End;");
    write("late.mac", "Macro Late()", "End;");
    assert.strictEqual((await same(session, "late.mac", "Late")).length, 2);
});

test("имя приходит от файла, который подключает этот", async () => {
    reset();
    /* У part своего Import нет: Helper ему даёт whole. */
    write("part.mac", "Macro Part()", "  Helper(7, 8);", "End;");
    write("whole.mac", "Import base, part;", "Macro Whole()", "End;");

    const session = new RslQuerySession(PROJECT);

    await build(session);
    assert.ok((await same(session, "base.mac", "Helper"))
        .includes("part.mac:2:2-8"));

    /* Правка подключающего файла меняет ответ, хотя part не трогали. */
    write("whole.mac", "Import part;", "Macro Whole()", "End;");
    assert.ok(!(await same(session, "base.mac", "Helper"))
        .includes("part.mac:2:2-8"));

    write("near.mac", "Macro Helper(a)", "End;");
    write("whole.mac", "Import near, base, part;", "Macro Whole()", "End;");
    assert.ok((await same(session, "near.mac", "Helper"))
        .includes("part.mac:2:2-8"));
    assert.ok(!(await same(session, "base.mac", "Helper"))
        .includes("part.mac:2:2-8"));

    /* Своё объявление сильнее. */
    write("part.mac", "Macro Helper()", "End;", "Macro Part()", "  Helper();", "End;");
    assert.ok(!(await same(session, "near.mac", "Helper"))
        .some(item => item.startsWith("part.mac")));
});

test("несохранённая правка открытого модуля видна сразу", async () => {
    reset();

    const { findRslReferencesInWorkspace } = out("analysis/references");
    const session = new RslQuerySession(PROJECT);

    await build(session);
    await session.freshCatalog();
    await session.references.openGraph();

    const project = session.references.project();
    const { index, resolver } = project;
    const usages = async (name, text) => (await findRslReferencesInWorkspace(
        index, resolver, new ReferenceIndex(), uriOf(name),
        text.indexOf("Helper") + 1, false, () => false,
        session.references.shards
    )).map(item => path.basename(item.uri));
    const base = fs.readFileSync(at("base.mac"), "utf8");
    const middle = "Import base;\r\nMacro Helper(x)\r\nEnd;\r\n";

    index.updateOpenModule(uriOf("base.mac"), base, 1);
    assert.deepStrictEqual(
        await usages("base.mac", base), ["byname.mac", "far.mac", "middle.mac"]
    );
    /* В редакторе у middle появился свой Helper: far зовёт уже его. */
    index.updateOpenModule(uriOf("middle.mac"), middle, 1);
    assert.deepStrictEqual(await usages("base.mac", base), ["byname.mac"]);
    assert.deepStrictEqual(await usages("middle.mac", middle), ["far.mac"]);
});

test("забываются только файлы, где встречается изменившееся имя", async () => {
    reset();

    const graph = await build(new RslQuerySession(PROJECT));
    const index = new ReferenceIndex();
    const narrowed = new RslReferenceGraph({
        mayContain: (uri, print, names) => index.mayContain(uri, print, names)
    });
    const files = [];

    for await (const { file, names } of buildRslReferenceGraph({
        contextRoot: PROJECT, indexDirectory: process.env.RSL_PLUS_INDEX_DIR
    })) {
        files.push(file);
        index.acceptScannedFacts(file.uri, file.fingerprint, names.hashes, names.importNames);
    }

    await narrowed.accept(files);

    const base = files.find(file => file.uri === uriOf("base.mac"));
    /* Изменился смысл одного имени: Other нет ни в одном из видящих base. */
    const { hashReferenceIdentifier } = out("analysis/referenceSourceFacts");
    const surface = [...base.surface];

    surface[surface.indexOf(hashReferenceIdentifier("other")) + 1]++;
    assert.strictEqual(narrowed.affectedBy(base.uri, surface).size, 0);
    assert.strictEqual(graph.affectedBy(base.uri, surface).size, 3);
    surface[1]++;
    assert.strictEqual(narrowed.affectedBy(base.uri, surface).size, 3);
});

test("имя модуля в Import — не использование одноимённого макроса", async () => {
    reset();
    write("late.mac", "Macro Late()", "End;");
    write("alone.mac", "Import late, base;", "Macro Alone()", "  Late();", "End;");

    const session = new RslQuerySession(PROJECT);

    await build(session);
    assert.deepStrictEqual(
        await same(session, "late.mac", "Late"),
        ["alone.mac:3:2-6", "late.mac:1:6-10"]
    );
    /* Буква диска в другом написании — та же запись. */
    const catalog = await session.freshCatalog();

    assert.strictEqual(
        catalog.record(at("late.mac")[0].toLowerCase() + at("late.mac").slice(1)),
        catalog.record(at("late.mac"))
    );
});

test("непрочитанный файл не держит граф неполным, пока не изменится", async () => {
    const { RslReferenceGraph } = out("analysis/referenceGraph");
    const graph = new RslReferenceGraph();
    const gone = "file:///d:/graph/gone.mac";

    graph.unreadableFile(gone);
    assert.deepStrictEqual(graph.missing([gone]), [], "его не ждут");

    graph.changed(gone);
    assert.deepStrictEqual(graph.missing([gone]), [gone], "изменился — снова");
});

test("недописанный граф не читается", async () => {
    reset();

    const session = new RslQuerySession(PROJECT);
    const graph = await build(session);
    const directory = path.join(session.indexDirectory, "reference-graph-v1");
    const known = new Set(graph.knownUris().map(uriKey));
    const read = async () => {
        const next = new RslReferenceGraph();

        next.configurePersistence(directory);

        return [await next.load(known), next];
    };
    const [loaded, saved] = await read();

    assert.strictEqual(loaded, true);
    assert.strictEqual(saved.stats.links, graph.stats.links);
    /* Прочитанный граф молчит, пока файлы не сверены. */
    assert.strictEqual(saved.isSettled(), false);
    fs.rmSync(path.join(directory, "graph.json"));
    assert.strictEqual((await read())[0], false);
});

test("сервер считает граф в своём потоке и следит за правками", async () => {
    reset();

    const session = new RslQuerySession(PROJECT);

    await session.freshCatalog();

    const referenceIndex = new ReferenceIndex();
    const catalogStore = new RslCatalogStore({ saveDebounceMs: 3_600_000 });
    const logs = [];
    const service = new RslReferenceGraphService({
        referenceIndex, catalogStore,
        isOpen: () => false,
        log: message => logs.push(message),
        smallBatchDelayMs: 50
    });
    const uris = fs.readdirSync(PROJECT).map(uriOf);
    /* Подсчёты идут один за другим сами: ждать надо состояния, а не события. */
    const settled = async () => {
        for (let at = 0; at < 500; at++) {
            if (
                !service.graph.busy && service.graph.isSettled() &&
                service.graph.missing(uris).length === 0
            ) {
                return;
            }

            await new Promise(resolve => setTimeout(resolve, 20));
        }

        assert.fail("граф не досчитан: " + logs.join("; "));
    };

    service.configure(
        path.join(session.indexDirectory, "reference-graph-service"),
        { contextRoot: session.contextRoot, indexDirectory: session.indexDirectory }
    );
    await service.start(uris);

    service.settle();
    /* Пришло во время подсчёта: досчитается следом. */
    service.changed(uris.find(uri => uri.endsWith("far.mac")));
    await settled();

    assert.match(logs.join("\n"), /посчитан: файлов 5 /u);
    assert.match(logs.join("\n"), /посчитан: файлов 1 /u, "far.mac — следом");
    assert.strictEqual(service.graph.stats.linked, 5);

    const { readCatalogRecord } = out("indexing/projectCatalog");
    const { contentFingerprint } = out("analysis/contentFingerprint");
    const facts = name => ({
        ...readCatalogRecord(at(name)), status: "indexed", mtimeMs: 1,
        fingerprint: contentFingerprint(fs.readFileSync(at(name), "utf8"))
    });

    service.facts(facts("far.mac"));
    assert.strictEqual(service.graph.isSettled(), true);
    assert.strictEqual(service.graph.stats.linked, 5, "содержимое прежнее");

    write("middle.mac", "Macro Middle()", "End;");
    service.changed(uriOf("middle.mac"));
    service.facts(facts("middle.mac"));
    assert.ok(service.graph.missing(uris).length > 0, "правка забыла ссылки");

    /* Пачка меньше порога считается после паузы, но считается. */
    service.settle();
    await settled();
    await service.dispose();
});

test("поставку обновили между запусками редактора", async () => {
    reset();

    const library = path.join(ROOT, "delivery");
    const supply = (name, ...lines) =>
        fs.writeFileSync(path.join(library, name), lines.join("\r\n") + "\r\n");

    fs.mkdirSync(library, { recursive: true });
    write("client.mac", "Import gate;", "Macro Client()", "  Target();", "End;");
    supply("gate.mac", "Import one;", "Macro Gate()", "End;");
    supply("one.mac", "Macro Target()", "End;");
    supply("two.mac", "Macro Target()", "End;");

    const session = new RslQuerySession(PROJECT);

    await session.freshCatalog();

    const uris = fs.readdirSync(PROJECT)
        .filter(name => name.endsWith(".mac")).map(uriOf);
    const launch = async () => {
        const logs = [];
        const service = new RslReferenceGraphService({
            referenceIndex,
            catalogStore: new RslCatalogStore({ saveDebounceMs: 3_600_000 }),
            isOpen: () => false, log: message => logs.push(message),
            /* Мелкую пачку сервер считает через десять секунд: ждать нечего. */
            smallBatchDelayMs: 1
        });

        service.configure(path.join(session.indexDirectory, "graph-delivery"), {
            contextRoot: session.contextRoot,
            indexDirectory: session.indexDirectory, libraryPaths: [library]
        });
        await service.start(uris);
        service.settle();

        /* Подсчёты идут один за другим: последний ничего не оставил. */
        for (let quiet = 0, at = 0; quiet < 5 && at < 1000; at++) {
            await new Promise(resolve => setTimeout(resolve, 20));
            quiet = !service.held && !service.libraryUnchecked &&
                service.graph.missing(uris).length === 0 ? quiet + 1 : 0;
        }

        const target = service.graph.linksFrom(uriOf("client.mac"));
        const links = name => service.graph.linksTo(
            pathToFileURL(path.join(library, name)).toString(), "module/3:target"
        ).length;
        const answer = [links("one.mac"), links("two.mac")];

        assert.ok(target);
        await service.dispose();

        return { answer, logs: logs.join("\n") };
    };
    const referenceIndex = new ReferenceIndex();

    assert.deepStrictEqual((await launch()).answer, [1, 0]);

    const same = await launch();

    assert.deepStrictEqual(same.answer, [1, 0]);
    assert.match(same.logs, /сверен с библиотеками/u, "пересчитывать нечего");

    supply("gate.mac", "Import two;", "Macro Gate()", "End;");

    const updated = await launch();

    assert.deepStrictEqual(updated.answer, [0, 1]);
    assert.match(updated.logs, /Библиотеки изменились, задето файлов: 1\./u);

    /* Диск с поставкой отключили: она не исчезла. */
    fs.renameSync(library, library + "-off");
    assert.deepStrictEqual((await launch()).answer, [0, 1]);
});

(async () => {
    let failed = 0;

    for (const item of tests) {
        try {
            await item.action();
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    removeTree(ROOT);
    console.log("\nПройдено: " + (tests.length - failed) + ", провалено: " + failed);
    process.exitCode = failed > 0 ? 1 : 0;
})();
