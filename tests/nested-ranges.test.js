/**
 * Самый внутренний участок: ответ тот же, что у перебора, а время не растёт
 * вместе с числом макросов.
 */

const assert = require("assert");

const { innermostOf } = require("../server/out/core/nestedRanges");
const { assertLinearGrowth } = require("./measure");
const { test } = require("./helpers/suite");

/** Случайно вложенные участки между from и to. */
function nested(random, from, to, depth, result = []) {
    let at = from + random(3);

    while (at < to) {
        const end = Math.min(to, at + 1 + random(to - from));

        result.push({ start: at, end });

        if (depth > 0) {
            nested(random, at + random(2), end, depth - 1, result);
        }

        at = end + random(3);
    }

    return result;
}

test("ответ совпадает с перебором", () => {
    let seed = 7;
    const random = limit => {
        seed = (seed * 1103515245 + 12345) % 2147483648;

        return limit > 0 ? Math.floor(seed / 65536) % limit : 0;
    };

    for (let round = 0; round < 300; round++) {
        const ranges = nested(random, 0, 40, 3);
        const at = innermostOf(ranges);

        for (let offset = -1; offset <= 42; offset++) {
            const sizes = ranges
                .filter(({ start, end }) => start <= offset && offset < end)
                .map(({ start, end }) => end - start);
            const found = at(offset);

            assert.strictEqual(
                found && found.end - found.start,
                sizes.length > 0 ? Math.min(...sizes) : undefined,
                `${offset} в ${JSON.stringify(ranges)}`
            );
        }
    }
});

test("место за концом — своё, только если так просили", () => {
    const ranges = [{ start: 2, end: 9 }, { start: 3, end: 5 }];

    assert.strictEqual(innermostOf(ranges)(9), undefined);
    assert.strictEqual(innermostOf(ranges, true)(9), ranges[0]);
    assert.strictEqual(innermostOf(ranges, true)(5), ranges[1]);
    assert.strictEqual(innermostOf([])(0), undefined);
});

test("вдвое больше макросов и вопросов — вдвое больше времени", () => {
    assertLinearGrowth(assert, count => {
        const at = innermostOf(Array.from({ length: count }, (_, number) =>
            ({ start: number * 10, end: number * 10 + 8 })));

        for (let number = 0; number < count; number++) {
            assert.strictEqual(at(number * 10 + 9), undefined);
        }
    }, 5000, 20000, "участки");
});
