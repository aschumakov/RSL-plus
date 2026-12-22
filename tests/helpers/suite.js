"use strict";

/**
 * Проверки одного тестового файла: имя, результат, итог и код выхода.
 *
 * Файл по-прежнему запускается сам по себе: `node tests/имя.test.js`. Итог
 * печатается при выходе, поэтому забыть его нельзя. Проверка, которая началась
 * и не закончилась — промис завис, очередь не запустили, — это провал: раньше
 * такой файл завершался с кодом 0, и о потерянной проверке никто не узнавал.
 */

let passed = 0;
let failed = 0;
let started = 0;
const planned = [];

function pass(name) {
    passed++;
    console.log("[OK] " + name);
}

function fail(name, error) {
    failed++;
    console.error("[FAIL] " + name);
    console.error(error);
}

/** Выполнить проверку сразу. Асинхронную надо дождаться: `await test(…)`. */
function test(name, action) {
    let result;

    started++;

    try {
        result = action();
    } catch (error) {
        fail(name, error);

        return undefined;
    }

    if (typeof result?.then === "function") {
        return result.then(() => pass(name), error => fail(name, error));
    }

    pass(name);

    return undefined;
}

/** Поставить проверку в очередь: её выполнит runPlanned(). */
function plan(name, action) {
    planned.push({ name, action });
}

/** Выполнить очередь: по одной, в порядке объявления. */
async function runPlanned() {
    while (planned.length > 0) {
        const { name, action } = planned.shift();

        await test(name, action);
    }
}

process.on("exit", () => {
    const lost = planned.length + started - passed - failed;

    console.log(
        "\nПройдено: " + passed +
        (failed > 0 ? ", провалено: " + failed : "") +
        (lost > 0 ? ", не завершено: " + lost : "")
    );

    if (failed > 0 || lost > 0) {
        process.exitCode = 1;
    }
});

module.exports = { plan, runPlanned, test };
