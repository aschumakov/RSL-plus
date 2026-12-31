"use strict";

/**
 * Окно тишины после действия пользователя.
 *
 * Правило было выписано трижды — у обхода проекта, у загрузчика модулей и у
 * службы разбора документа, — и у каждого свой счётчик и свой способ узнать
 * время. Проверить его можно было только там, где часы внедряются; в обходе
 * проекта время бралось прямо из Date.now(), и поведение оставалось на
 * внимательности.
 *
 * Теперь правило одно, и здесь проверяется именно оно.
 */

const assert = require("assert");

const {
    InteractiveActivityGate
} = require("../server/out/core/interactiveActivityGate");
const { test } = require("./helpers/suite");

/** Часы, которые идут только когда их просят. */
function fakeClock(start = 1000) {
    let value = start;

    return {
        now: () => value,
        setTimeout: () => undefined,
        clearTimeout: () => undefined,
        advance: (ms) => {
            value += ms;
        }
    };
}

test("до первой отметки фоновой работе никто не мешает", () => {
    const gate = new InteractiveActivityGate(500, fakeClock());

    assert.strictEqual(gate.isBusy(), false);
    assert.strictEqual(gate.remainingMs(), 0);
});

test("отметка открывает окно ровно на паузу", () => {
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(500, clock);

    gate.note();

    assert.strictEqual(gate.isBusy(), true);
    assert.strictEqual(gate.remainingMs(), 500);

    clock.advance(499);

    assert.strictEqual(gate.isBusy(), true, "за миг до конца окно ещё идёт");
    assert.strictEqual(gate.remainingMs(), 1);

    clock.advance(1);

    assert.strictEqual(gate.isBusy(), false, "в момент конца окно закрыто");
    assert.strictEqual(gate.remainingMs(), 0);
});

test("повторная отметка отодвигает конец окна", () => {
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(500, clock);

    gate.note();
    clock.advance(400);

    assert.strictEqual(gate.remainingMs(), 100);

    gate.note();

    assert.strictEqual(
        gate.remainingMs(),
        500,
        "вторая отметка считает паузу заново"
    );
});

test("отметка никогда не укорачивает окно", () => {
    /*
     * Обход проекта раньше писал Math.max(прежнее, сейчас + пауза) — на случай,
     * если новая граница окажется раньше старой. При постоянной паузе время идёт
     * только вперёд, поэтому такого не бывает; проверка это и закрепляет.
     */
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(500, clock);

    gate.note();

    const first = gate.remainingMs();

    clock.advance(1);
    gate.note();

    assert.ok(
        gate.remainingMs() >= first - 1,
        "окно не может стать короче: " + gate.remainingMs() + " < " + first
    );
});

test("нулевая пауза окна не открывает", () => {
    const gate = new InteractiveActivityGate(0, fakeClock());

    gate.note();

    assert.strictEqual(gate.isBusy(), false);
});

test("отрицательная пауза считается нулевой", () => {
    const gate = new InteractiveActivityGate(-100, fakeClock());

    gate.note();

    assert.strictEqual(gate.isBusy(), false);
    assert.strictEqual(gate.remainingMs(), 0);
});

test("сброс закрывает окно немедленно", () => {
    const gate = new InteractiveActivityGate(500, fakeClock());

    gate.note();
    gate.reset();

    assert.strictEqual(gate.isBusy(), false);
});

test("по умолчанию берутся системные часы", () => {
    const gate = new InteractiveActivityGate(50);

    gate.note();

    assert.strictEqual(
        gate.isBusy(),
        true,
        "без внедрённых часов шлюз обязан работать так же"
    );
});

/** Отметки каждые every мс в течение total; когда окно было закрыто. */
function openMoments(gate, clock, total, every) {
    const open = [];

    for (let at = 0; at < total; at += 10) {
        if (at % every === 0) {
            gate.note();
        }

        if (!gate.isBusy()) {
            open.push(at);
        }

        clock.advance(10);
    }

    return open;
}

test("непрерывные запросы не откладывают фоновую работу бесконечно", () => {
    for (const every of [10, 50, 300]) {
        const clock = fakeClock();
        const open = openMoments(
            new InteractiveActivityGate(500, clock), clock, 20000, every
        );

        assert.ok(open.length > 0, "просвета нет, запросы раз в " + every);
        assert.strictEqual(open[0], 3000, "первые три секунды — тишина");
        /* Просвет настоящий: полсекунды подряд, а не миг между отметками. */
        assert.ok(open.includes(3490), "просвет короче: раз в " + every);
        /* И человеку он мешает редко. */
        assert.ok(open.length * 10 / 20000 < 0.2, "просветов много");
    }
});

test("обычная пауза предел не тратит", () => {
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(500, clock);

    /* Две секунды работы, пауза — и череда начинается заново. */
    for (let round = 0; round < 3; round++) {
        assert.deepStrictEqual(openMoments(gate, clock, 2000, 100), []);
        clock.advance(500);
        assert.strictEqual(gate.isBusy(), false);
    }
});

test("пауза длиннее предела остаётся паузой", () => {
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(5000, clock);

    gate.note();
    clock.advance(4999);

    assert.strictEqual(gate.isBusy(), true);
});

test("пока человек правит текст, просветов нет", () => {
    const clock = fakeClock();
    const gate = new InteractiveActivityGate(500, clock);

    /* Минута набора; между нажатиями — запросы подсказки и подсветки. */
    for (let at = 0; at < 60000; at += 50) {
        if (at % 400 === 0) {
            gate.noteEdit();
        } else {
            gate.note();
        }

        assert.strictEqual(gate.isBusy(), true, "просвет на " + at + " мс");
        clock.advance(50);
    }

    /* И начатый при просмотре просвет первая же правка закрывает. */
    openMoments(gate, clock, 2800, 50);
    assert.strictEqual(gate.isBusy(), false);
    gate.noteEdit();
    assert.strictEqual(gate.remainingMs(), 500);
});
