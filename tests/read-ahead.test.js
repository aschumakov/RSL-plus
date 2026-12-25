"use strict";

/**
 * Чтение файлов наперёд: порядок, число разом и отказ одного файла.
 */

const assert = require("assert");
const { readRslAhead } = require("../server/out/core/readAhead");
const { plan: test, runPlanned } = require("./helpers/suite");

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("порядок сохраняется, даже если первый читается дольше", async () => {
    const seen = [];

    for await (const { item, value } of readRslAhead(
        [30, 1, 10, 0, 5],
        async ms => {
            await pause(ms);

            return "за " + ms;
        }
    )) {
        seen.push([item, value]);
    }

    assert.deepStrictEqual(
        seen, [30, 1, 10, 0, 5].map(ms => [ms, "за " + ms])
    );
});

test("разом читается не больше заданного", async () => {
    let reading = 0;
    let most = 0;
    let count = 0;

    for await (const { value } of readRslAhead(
        Array.from({ length: 20 }, (_, at) => at),
        async at => {
            most = Math.max(most, ++reading);
            await pause(1);
            reading--;

            return at === 7 ? undefined : at;
        },
        3
    )) {
        count += value === undefined ? 0 : 1;
    }

    assert.strictEqual(most, 3);
    assert.strictEqual(count, 19, "непрочитанный файл остальным не мешает");
});

test("пустой список ничего не читает", async () => {
    for await (const _item of readRslAhead([], () => assert.fail())) {
        assert.fail();
    }
});

runPlanned();
