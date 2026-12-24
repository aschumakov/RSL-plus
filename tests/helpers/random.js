"use strict";

const assert = require("assert");

/**
 * Повторяемая случайность для всех тестов: тот же seed — те же данные.
 *
 * Своё умножение в каждом тесте выходило за точные целые JavaScript, и
 * последовательность зацикливалась: из 2500 «случайных» программ разных было
 * 166. Math.imul считает ровно в 32 битах (алгоритм mulberry32).
 *
 * С пределом ответ — целое от нуля до limit - 1, без него — доля от 0 до 1.
 */
function randomFrom(seed) {
    let state = seed | 0;

    return limit => {
        state = (state + 0x6D2B79F5) | 0;

        let mixed = Math.imul(state ^ (state >>> 15), state | 1);

        mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)) ^ mixed;

        const share = ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;

        return limit === undefined ? share : Math.floor(share * limit);
    };
}

/** Примеры действительно разные: повтор ничего нового не проверяет. */
function assertVaried(samples, least = 0.9) {
    const different = new Set(samples).size;

    assert.ok(
        different >= samples.length * least,
        `разных примеров ${different} из ${samples.length}`
    );
}

module.exports = { randomFrom, assertVaried };
