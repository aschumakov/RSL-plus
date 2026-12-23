"use strict";

/**
 * Советы об Import из разных файлов не противоречат друг другу.
 *
 * Имена в RSL видны по всей цепочке Import, поэтому каждый совет опирается на
 * то, что другой путь к модулю останется. Агент выполняет советы пачкой, и
 * два верных порознь вместе убирали последний путь.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const { runRslCli } = require("../server/out/cli/main");
const {
    removeRedundantImportsRefactor,
    removeUnusedImportsRefactor
} = require("../server/out/features/codeActions/importSourceActions");
const { resolveRslIndexDirectory } = require("../server/out/core/indexDirectory");
const {
    importSourceOf, RslCliCatalog
} = require("../server/out/indexing/projectCatalog");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { plan: test, runPlanned } = require("./helpers/suite");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-advice-"));
const INDEX = path.join(base, "index");
let projects = 0;

process.env.RSL_PLUS_INDEX_DIR = INDEX;

function project(files) {
    const root = path.join(base, "p" + projects++);

    fs.mkdirSync(root);

    for (const [name, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(root, name + ".mac"), text);
    }

    return root;
}

async function run(root, ...argv) {
    const out = [];
    const err = [];
    const code = await runRslCli([...argv, "--context", root], root, {
        stdout: text => out.push(...text.split("\n")),
        stderr: text => err.push(text)
    });

    assert.strictEqual(code, 0, err.join("\n"));

    return { out, err: err.join("\n") };
}

/** Советы убрать Import: «файл → модуль». */
async function advice(root, names) {
    const { out } = await run(
        root, "check", ...names.map(name => name + ".mac"), "--format", "jsonl"
    );

    return out.map(line => JSON.parse(line))
        .filter(({ code }) =>
            code === "unused-import" || code === "redundant-import")
        .map(({ file, code, message }) => ({
            file: file.replace(/\.mac$/u, ""),
            module: /(?:Импорт|Модуль) (\w+)/u.exec(message)[1],
            code
        }));
}

const COMMON = "Macro Helper(x)\n  return x;\nEnd;\n";
const MIDDLE = "Import common;\nMacro Middle()\n  return 1;\nEnd;\n";

test("файл изменился после индекса: совет считается по диску", async () => {
    const alone = "Macro Main()\n  return 1;\nEnd;\n";
    const using = "Import middle;\nMacro Main()\n  return Helper(1);\nEnd;\n";
    const root = project({ common: COMMON, middle: MIDDLE, main: alone });
    const unused = async command => (await run(
        root, command, "middle.mac", "--format", "jsonl"
    )).out.some(line => line.includes("unused-import"));

    await run(root, "index", "build");

    for (const [text, expected] of [
        [alone, true], [using, false], [alone, true]
    ]) {
        fs.writeFileSync(path.join(root, "main.mac"), text);

        for (const command of ["check", "quality"]) {
            assert.strictEqual(await unused(command), expected, command);
        }
    }
});

test("сверенный каталог второй раз диск не спрашивает", async () => {
    const root = project({ common: COMMON, middle: MIDDLE });

    await run(root, "index", "build");

    const catalog = new RslCliCatalog({
        contextRoot: root, indexDirectory: resolveRslIndexDirectory(root)
    });

    await catalog.refresh();

    const { statSync } = fs;
    let asked = 0;

    fs.statSync = (...argv) => {
        asked++;

        return statSync(...argv);
    };

    try {
        const source = trust => importSourceOf(
            () => catalog, undefined, trust
        )(catalog.files);

        assert.strictEqual(source(true).length, 2);
        assert.strictEqual(asked, 0, "каталог сверен в этом же запросе");
        assert.strictEqual(source(false).length, 2);
        assert.strictEqual(asked, 2, "а check после правки сверяет заново");
    } finally {
        fs.statSync = statSync;
    }
});

/** Повторяемая случайность: тот же seed — те же проекты. */
function randomFrom(seed) {
    let value = seed;

    return limit => {
        value = (value * 1103515245 + 12345) % 2147483648;

        return Math.floor(value / 2147483648 * limit);
    };
}

/** Файлы, видимые из каждого файла по всей цепочке. */
function reachable(graph, from) {
    const seen = new Set([from]);

    for (const name of seen) {
        (graph[name] || []).forEach(next => seen.add(next));
    }

    return seen;
}

/**
 * Файлы с заданными Import; uses — чьи процедуры зовёт файл.
 * Выполнить все советы и убедиться, что всё нужное осталось видно.
 */
async function applyAll(graph, uses) {
    const names = Object.keys(graph);
    const root = project(Object.fromEntries(names.map(name => [name,
        (graph[name].length > 0 ? `Import ${graph[name].join(", ")};\n` : "") +
        `Macro Do_${name}(x)\n` +
        (uses[name] || []).map(used => `  Do_${used}(x);\n`).join("") +
        "  return x;\nEnd;\n"
    ])));
    const removed = await advice(root, names);
    const after = Object.fromEntries(names.map(name => [name,
        graph[name].filter(module => !removed.some(item =>
            item.file === name && item.module === module))]));

    for (const name of names) {
        const left = reachable(after, name);

        for (const used of uses[name] || []) {
            assert.ok(
                left.has(used),
                `${name} потерял ${used}\n` +
                JSON.stringify({ graph, uses, removed }, null, 1)
            );
        }
    }

    return removed;
}

test("прямой Import и путь через соседа не убираются вместе", async () => {
    const removed = await applyAll(
        { main: ["middle", "common"], middle: ["common"], common: [] },
        { main: ["common", "middle"] }
    );

    assert.strictEqual(removed.length, 1);
});

test("два соседа не полагаются друг на друга", async () => {
    const removed = await applyAll(
        {
            main: ["middle", "other"], middle: ["common"],
            other: ["common"], common: []
        },
        { main: ["common", "middle", "other"] }
    );

    assert.strictEqual(removed.length, 1);
});

test("случайные проекты: все советы вместе ничего не ломают", async () => {
    const random = randomFrom(20261223);
    let total = 0;

    for (let round = 0; round < 150; round++) {
        const names = Array.from({ length: 4 + random(3) }, (_, at) => "m" + at);
        const graph = {};
        const uses = {};

        const order = names.slice().sort(() => random(2) - 0.5);

        order.forEach((name, at) => {
            /* Каждый пятый проект — с циклами. */
            const others = order.filter((other, to) =>
                round % 5 === 0 ? other !== name : to > at);

            graph[name] = others.filter(() => random(100) < 45);
        });

        for (const name of names) {
            uses[name] = [...reachable(graph, name)]
                .filter(other => other !== name && random(100) < 25);
        }

        total += (await applyAll(graph, uses)).length;
    }

    assert.ok(total > 100, "советов мало, проверка ничего не проверила: " + total);
});

/*
 * Имя, объявленное в двух модулях: после правки обязано сработать то же
 * объявление, что и до неё.
 */
test("случайные проекты: одинаковые имена находятся там же", () => {
    const random = randomFrom(20261224);
    const uriOf = name => `file:///d:/advice/${name}.mac`;
    const declare = [
        name => `Macro ${name}(x)\n  return x;\nEnd;\n`,
        name => `Var ${name} = 1;\n`,
        name => `Class ${name}\nEnd;\n`
    ];
    let kept = 0;
    let removed = 0;

    for (let round = 0; round < 400; round++) {
        const names = ["main", "a", "b", "c", "d", "e"];
        const index = new WorkspaceIndex();
        const shared = ["Same", "Other", "Third"];
        const read = shared.map((name, at) => `  x = ${name}${at ? "" : "(x)"};\n`);

        index.registerWorkspaceFiles(names.map(uriOf));

        for (const name of names.slice().reverse()) {
            const others = names.filter((other, at) => other !== name &&
                (round % 5 === 0 || at > names.indexOf(name)));
            const imports = others.filter(() => random(100) < 50)
                .sort(() => random(2) - 0.5);
            const source =
                (imports.length > 0 ? `Import ${imports.join(", ")};\n` : "") +
                (name === "main" ? "" : shared
                    .filter(() => random(100) < 40)
                    .map((own, at) => declare[(at + round) % 3](own)).join("")) +
                `Macro Do_${name}(x)\n${read.join("")}  return x;\nEnd;\n`;

            if (name === "main") {
                index.updateOpenModule(uriOf(name), source, 1);
            } else {
                index.updateExternalModule(uriOf(name), source, 1);
            }
        }

        const winners = () => {
            const module = index.getModule(uriOf("main"));
            const resolver = new RslScopeResolver(index);

            return shared.map(name => resolver.resolveAt(
                module.uri,
                module.symbolTree,
                module.source.lastIndexOf(" " + name) + 1
            )?.uri);
        };
        const before = winners();
        const module = index.getModule(uriOf("main"));

        for (const action of [
            removeRedundantImportsRefactor, removeUnusedImportsRefactor
        ]) {
            const edit = action.resolve({
                module: index.getModule(module.uri), index,
                start: 0, end: 0, options: {}, isCancelled: () => false
            });

            if (!edit) {
                kept++;
                continue;
            }

            removed++;

            const current = index.getModule(module.uri);

            index.updateOpenModule(module.uri, TextDocument.applyEdits(
                TextDocument.create(module.uri, "rsl", 1, current.source),
                edit.changes[module.uri]
            ), current.version + 1);
            assert.deepStrictEqual(
                winners(), before, action.id + "\n" + module.source +
                    names.slice(1).map(name =>
                        name + ": " + index.getModule(uriOf(name)).source)
                        .join("\n")
            );
        }
    }

    assert.ok(removed > 80 && kept > 80, `${removed} и ${kept}`);
});

/* Правим не верхний файл, а средний: смотрим на тех, кто его подключает. */
test("случайные проекты: у подключающих файлов имена находятся там же", () => {
    const random = randomFrom(20261225);
    const uriOf = name => `file:///d:/advice/${name}.mac`;
    const names = ["top", "side", "mid", "a", "b", "c", "d"];
    let removed = 0;
    let guarded = 0;

    for (let round = 0; round < 400; round++) {
        const index = new WorkspaceIndex();
        const shared = ["Same", "Other"];

        index.registerWorkspaceFiles(names.map(uriOf));

        for (const name of names.slice().reverse()) {
            const imports = names.filter((other, at) => other !== name &&
                (round % 5 === 0 || at > names.indexOf(name)) &&
                random(100) < 50).sort(() => random(2) - 0.5);

            index.updateOpenModule(uriOf(name),
                (imports.length > 0 ? `Import ${imports.join(", ")};\n` : "") +
                (names.indexOf(name) < 3 ? "" : shared
                    .filter(() => random(100) < 40)
                    .map(own => `Macro ${own}(x)\n  return x;\nEnd;\n`)
                    .join("")) +
                `Macro Do_${name}(x)\n` +
                (name === "mid" ? "" : shared.map(own =>
                    `  x = ${own}(x);\n`).join("")) +
                "  return x;\nEnd;\n", 1);
        }

        const winners = () => {
            const resolver = new RslScopeResolver(index);

            return names.filter(name => name !== "mid").map(name => {
                const module = index.getModule(uriOf(name));

                return shared.map(own => resolver.resolveAt(
                    module.uri, module.symbolTree,
                    module.source.lastIndexOf(" " + own) + 1
                )?.uri);
            });
        };
        const before = winners();
        const mid = index.getModule(uriOf("mid"));
        const edit = removeRedundantImportsRefactor.resolve({
            module: mid, index,
            start: 0, end: 0, options: {}, isCancelled: () => false
        });

        if (!edit) {
            guarded++;
            continue;
        }

        removed++;
        index.updateOpenModule(mid.uri, TextDocument.applyEdits(
            TextDocument.create(mid.uri, "rsl", 1, mid.source),
            edit.changes[mid.uri]
        ), 2);
        assert.deepStrictEqual(winners(), before, names.map(name =>
            name + ": " + index.getModule(uriOf(name)).source).join("\n"));
    }

    assert.ok(removed > 60 && guarded > 60, `${removed} и ${guarded}`);
});

/*
 * Советы разных файлов выполняют пачкой или по одному, в любом составе.
 * Каждый порознь верен, а вместе они отодвигают модуль дальше одноимённого.
 */
test("случайные проекты: советы разных файлов вместе не меняют имён", () => {
    const random = randomFrom(20261226);
    const uriOf = name => `file:///d:/advice/${name}.mac`;
    const names = ["a", "b", "c", "d", "e", "f", "g"];
    const shared = ["Same", "Other"];
    let removed = 0;
    let together = 0;

    for (let round = 0; round < 600; round++) {
        const index = new WorkspaceIndex();
        const order = names.slice().sort(() => random(2) - 0.5);

        index.registerWorkspaceFiles(names.map(uriOf));

        order.forEach((name, at) => {
            const imports = names.filter(other => other !== name &&
                (round % 6 === 0 || order.indexOf(other) > at) &&
                random(100) < 50).sort(() => random(2) - 0.5);

            index.updateOpenModule(uriOf(name),
                (imports.length > 0 ? `Import ${imports.join(", ")};\n` : "") +
                (at < 3 ? "" : shared.filter(() => random(100) < 40)
                    .map(own => `Macro ${own}(x)\n  return x;\nEnd;\n`)
                    .join("")) +
                `Macro Do_${name}(x)\n` + shared.map(own =>
                    `  x = ${own}(x);\n`).join("") + "  return x;\nEnd;\n", 1);
        });

        const sources = names.map(name =>
            name + ": " + index.getModule(uriOf(name)).source).join("\n");
        const winners = () => {
            const resolver = new RslScopeResolver(index);

            return names.map(name => {
                const module = index.getModule(uriOf(name));

                return shared.map(own => resolver.resolveAt(
                    module.uri, module.symbolTree,
                    module.source.lastIndexOf(" " + own) + 1
                )?.uri);
            });
        };
        const before = winners();
        const edits = names.flatMap(name => [
            removeRedundantImportsRefactor, removeUnusedImportsRefactor
        ].map(action => ({
            name,
            edit: action.resolve({
                module: index.getModule(uriOf(name)), index,
                start: 0, end: 0, options: {}, isCancelled: () => false
            })
        })).filter(({ edit }) => edit).slice(0, 1));
        /* Половина прогонов — все советы, половина — случайная часть. */
        const chosen = edits.filter(() => round % 2 === 0 || random(2) > 0);

        removed += chosen.length;
        together += chosen.length > 1 ? 1 : 0;

        for (const { name, edit } of chosen) {
            const { uri, source } = index.getModule(uriOf(name));

            index.updateOpenModule(uri, TextDocument.applyEdits(
                TextDocument.create(uri, "rsl", 1, source), edit.changes[uri]
            ), 2);
        }

        assert.deepStrictEqual(winners(), before,
            chosen.map(({ name }) => name).join(", ") + "\n" + sources);
    }

    assert.ok(removed > 150 && together > 30, `${removed} и ${together}`);
});

test("совет убрать Import молчит, если подменит процедуру соседу", async () => {
    const files = {
        main: "Import middle, other;\nMacro M()\n  Same();\nEnd;\n",
        middle: "Import common, target;\nMacro Mid()\n  Use();\n  Same();\nEnd;\n",
        common: "Import target;\nMacro Use()\nEnd;\n",
        target: "Macro Same()\nEnd;\n",
        other: "Import deep;\nMacro Oth()\nEnd;\n",
        deep: "Macro Same()\nEnd;\n"
    };
    const root = project(files);

    await run(root, "index", "build");
    assert.deepStrictEqual(await advice(root, ["middle"]), []);

    /* Того же имени больше нигде нет — совет верен. */
    const free = project({ ...files, deep: "Macro Different()\nEnd;\n" });

    await run(free, "index", "build");
    assert.deepStrictEqual(
        (await advice(free, ["middle"])).map(item => item.module), ["target"]
    );
});

(async () => {
    await runPlanned();
    fs.rmSync(base, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 25
    });
})();
