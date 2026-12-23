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
const { runRslCli } = require("../server/out/cli/main");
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
    let seed = 20261223;
    const random = limit => {
        seed = (seed * 1103515245 + 12345) % 2147483648;

        return Math.floor(seed / 2147483648 * limit);
    };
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

(async () => {
    await runPlanned();
    fs.rmSync(base, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 25
    });
})();
