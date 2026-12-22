"use strict";

/**
 * Общий помощник тестов: потерянная проверка — провал, а не тишина.
 *
 * Через него идут почти все файлы набора. Если бы он ошибался в сторону
 * «всё прошло», об этом не сказал бы ни один из них.
 */

const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const { test } = require("./helpers/suite");

const HELPER = JSON.stringify(path.join(__dirname, "helpers", "suite.js"));

function runSource(source) {
    const answer = spawnSync(
        process.execPath,
        ["-e", "const { plan, runPlanned, test } = require(" + HELPER + ");" +
            source],
        { encoding: "utf8" }
    );

    return { code: answer.status, text: answer.stdout };
}

test("успешные проверки: код 0 и число прошедших", () => {
    const { code, text } = runSource(
        "test('а', () => {}); plan('б', async () => {}); void runPlanned();"
    );

    assert.strictEqual(code, 0);
    assert.match(text, /\[OK\] а\n\[OK\] б\n\nПройдено: 2\n$/u);
});

test("провал не останавливает остальные, но даёт код 1", () => {
    const { code, text } = runSource(
        "test('а', () => { throw new Error('x'); }); test('б', () => {});" +
        "plan('в', async () => { throw new Error('y'); }); void runPlanned();"
    );

    assert.strictEqual(code, 1);
    assert.match(text, /Пройдено: 1, провалено: 2\n$/u);
});

test("зависшая проверка и незапущенная очередь — тоже код 1", () => {
    const hung = runSource("void test('а', () => new Promise(() => {}));");
    const forgotten = runSource("plan('а', () => {});");

    assert.strictEqual(hung.code, 1);
    assert.match(hung.text, /не завершено: 1/u);
    assert.strictEqual(forgotten.code, 1);
    assert.match(forgotten.text, /не завершено: 1/u);
});
