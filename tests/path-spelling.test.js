"use strict";

/**
 * Один файл — одно написание пути, как бы его ни набрали.
 *
 * Ключи индекса и пути в отчётах — строки. Пока путь попадал внутрь таким,
 * каким его набрали, корень в другом регистре не находил готового индекса и
 * читал весь проект заново, а файл в другом регистре получал в отчёте другое
 * имя и другой fingerprint.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { runRslCli } = require("../server/out/cli/main");
const { moduleFile, parseArguments } = require("../server/out/cli/queryArguments");
const { RslCliCatalog } = require("../server/out/indexing/projectCatalog");
const {
    buildRslReferenceGraph
} = require("../server/out/application/referenceGraphBuilder");
const { plan: test, runPlanned } = require("./helpers/suite");

const base = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-paths-"))
);
const ROOT = path.join(base, "Project");
const INDEX = path.join(base, "index");
const windows = process.platform === "win32";

fs.mkdirSync(path.join(ROOT, "Sub"), { recursive: true });
fs.writeFileSync(
    path.join(ROOT, "Sub", "Lib.mac"),
    "Macro LibCall(a)\n  Var unused;\n  return a;\nEnd;\n"
);
fs.writeFileSync(
    path.join(ROOT, "Main.mac"),
    "Import lib;\nMacro Start()\n  LibCall(1);\nEnd;\n"
);

/** Тот же путь: другая буква диска, другой регистр, прямые косые. */
function spellings(target) {
    return windows
        ? [
            target,
            target[0].toUpperCase() + target.slice(1),
            target[0].toLowerCase() + target.slice(1),
            target.toLowerCase(),
            target.toUpperCase(),
            target.replace(/\\/gu, "/")
        ]
        : [target, path.dirname(target) + "/./" + path.basename(target)];
}

async function run(...argv) {
    let out = "";
    let err = "";
    const code = await runRslCli(argv, base, {
        stdout: text => { out += text + "\n"; },
        stderr: text => { err += text + "\n"; }
    });

    return { code, out, err };
}

async function sameAnswer(argumentsOf) {
    const expected = await run(...argumentsOf(ROOT, path.join(ROOT, "Sub", "Lib.mac")));

    assert.strictEqual(expected.code, 0, expected.err);
    assert.ok(expected.out.includes("Sub/Lib.mac"), expected.out);

    for (const root of spellings(ROOT)) {
        for (const file of spellings(path.join(ROOT, "Sub", "Lib.mac"))) {
            const actual = await run(...argumentsOf(root, file));

            assert.strictEqual(actual.out, expected.out, root + " | " + file);
        }
    }
}

test("check отвечает одинаково при любом написании пути", () =>
    sameAnswer((root, file) =>
        ["check", "--context", root, file, "--format", "jsonl"]));

test("quality отвечает одинаково при любом написании пути", () =>
    sameAnswer((root, file) =>
        ["quality", file, "--context", root, "--format", "jsonl"]));

test("outline отвечает одинаково при любом написании пути", () =>
    sameAnswer((root, file) => ["outline", file, "--context", root]));

/* Рядом с корнем проекта лежит файл с тем же именем, и запуск — оттуда. */
test("с --context все команды берут один и тот же файл", async () => {
    const outside = path.join(base, "Main.mac");

    fs.writeFileSync(outside, "Macro Outside()\nEnd;\n");

    for (const command of ["check", "quality", "outline"]) {
        const { code, out } = await run(
            command, "--context", "Project", "Main.mac",
            ...(command === "check" ? ["--format", "jsonl"] : [])
        );

        assert.strictEqual(code, 0);
        assert.ok(out.includes("Main.mac"), out);
        assert.ok(!out.includes(base.split(path.sep).join("/")), command);
        assert.ok(!out.includes("Outside"), command);
    }

    fs.unlinkSync(outside);

    /* В проекте такого файла нет: чужой с тем же именем вместо него не берут. */
    const stranger = path.join(base, "stranger.mac");

    fs.writeFileSync(stranger, "Macro Outside()\nEnd;\n");

    for (const command of ["check", "quality", "outline"]) {
        const { code, out } = await run(
            command, "--context", "Project", "stranger.mac"
        );

        assert.notStrictEqual(code, 0, command);
        assert.ok(!out.includes("Outside"), command);
    }

    const { code, out } = await run("outline", "--context", "Project", stranger);

    assert.strictEqual(code, 0, "полный путь работает");
    assert.ok(out.includes("Outside"));
    fs.unlinkSync(stranger);
});

test("готовый индекс находится при любом написании корня", async () => {
    const built = await run(
        "index", "build", "--context", ROOT, "--index-dir", INDEX
    );

    assert.strictEqual(built.code, 0, built.err);

    for (const root of spellings(ROOT)) {
        const answer = await run(
            "symbols", "LibCall", "--context", root, "--index-dir", INDEX
        );

        assert.strictEqual(answer.code, 0, answer.err);

        const { contextRoot } = parseArguments(
            "symbols", ["LibCall", "--context", root], base
        );
        const catalog = new RslCliCatalog({ contextRoot, indexDirectory: INDEX });

        assert.strictEqual(catalog.unindexedCount, 0, root);
    }
});

test("каталог и граф ссылок берут записи из индекса, а не с диска", async () => {
    const files = [path.join(ROOT, "Main.mac"), path.join(ROOT, "Sub", "Lib.mac")];
    const drives = windows ? spellings(ROOT).slice(0, 3) : [ROOT];

    for (const contextRoot of drives) {
        const options = {
            contextRoot,
            indexDirectory: INDEX,
            files: files.map(file => contextRoot + file.slice(ROOT.length))
        };
        const catalog = new RslCliCatalog(options);

        assert.strictEqual([...catalog.allRecords()].length, 2);
        assert.strictEqual(catalog.missing, 0, contextRoot);

        const links = [];

        for await (const { file } of buildRslReferenceGraph(options)) {
            links.push(...file.links.uris);
        }

        assert.ok(links.some(uri => /lib\.mac$/iu.test(uri)), contextRoot);
    }
});

test("папка в имени файла: обе косые черты в любой системе", () => {
    /* Каталог Linux: `path` там обратную черту папкой не считает. */
    for (const root of ["/srv/Mac", "D:\\Mac"]) {
        const separator = root[0] === "/" ? "/" : "\\";
        const far = [root, "Lib", "far.mac"].join(separator);
        const other = [root, "Other", "far.mac"].join(separator);
        const catalog = {
            resolveModule: name =>
                /^far(\.mac)?$/iu.test(name) ? [far, other] : [],
            relative: file => file
        };

        for (const name of [
            "LIB\\far", "lib/far.mac", "Lib\\.\\FAR.MAC", "x\\..\\lib/far"
        ]) {
            assert.strictEqual(moduleFile(name, catalog), far, name);
        }

        assert.throws(() => moduleFile("far", catalog), /неоднозначно/u);
        assert.throws(() => moduleFile("no\\far", catalog), /не найден/u);
    }
});

(async () => {
    await runPlanned();
    fs.rmSync(base, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 25
    });
})();
