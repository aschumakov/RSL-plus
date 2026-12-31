"use strict";

/**
 * Точечный пересчёт lex против полного: случайные правки и серия Enter.
 *
 * Точечный relex обязан быть либо правильным, либо отсутствующим: токены лежат
 * в основе AST, Structure и подсветки, и за расхождением поедет весь анализ.
 * Отказ (undefined) допустим всегда, неверный результат — никогда.
 */

const assert = require("assert");
const path = require("path");
const {
    lexRsl
} = require(path.join(
    __dirname,
    "..",
    "server",
    "out",
    "parsing",
    "lexer"
));

const {
    tryIncrementalRelex
} = require("../server/out/services/incrementalLex");
const { randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");
const { sampleCount } = require("./test-mode");

/** Всё, что обязано совпасть с полным лексированием. */
const FIELDS = [
    "kind", "raw", "value", "start", "end",
    "line", "character", "endLine", "endCharacter"
];

/**
 * Номер первого несовпавшего токена или -1.
 *
 * В файле на полмегабайта двести тысяч токенов: deepStrictEqual на каждой
 * правке исчерпывал память, а подпись строкой шла дольше лексирования.
 */
function firstDifference(left, right) {
    for (let at = 0; at < Math.max(left.length, right.length); at++) {
        if (!left[at] || !right[at] ||
            FIELDS.some(name => left[at][name] !== right[at][name])) {
            return at;
        }
    }

    return -1;
}

function bigLexSource(approxKb) {
    const chunks = [];
    let size = 0;
    let index = 0;
    while (size < approxKb * 1024) {
        const chunk = [
            `Macro Handler${index}(obj, cmd, id)`,
            `  Var value${index} = ${index};`,
            `  Println("text ${index}");`,
            `  return value${index};`,
            "End;",
            ""
        ].join("\n");
        chunks.push(chunk);
        size += chunk.length;
        index++;
    }
    return chunks.join("\n");
}

/** Точечный пересчёт даёт то же, что полный проход; возвращает полный. */
function assertSameLex(incremental, next, where) {
    const full = lexRsl(next);

    const different = firstDifference(incremental.tokens, full.tokens);

    if (different >= 0) {
        assert.deepStrictEqual(
            incremental.tokens[different], full.tokens[different],
            `Расхождение token stream на токене ${different}: ${where}`
        );
        assert.fail(`Расхождение на токене ${different}: ${where}`);
    }

    assert.deepStrictEqual(
        incremental.lineStarts, full.lineStarts,
        `Расхождение границ строк: ${where}`
    );
    assert.strictEqual(incremental.hasBom, full.hasBom, where);
    assert.strictEqual(incremental.hasFinalEol, full.hasFinalEol, where);

    return full;
}

test("пересчёт строки совпадает с полным лексированием на случайных правках", () => {
    /* Источник с комментариями и квадратными блоками: их relex обязан обходить. */
    const chunks = [];
    for (let index = 0; index < 450; index++) {
        chunks.push(
            `Macro Handler${index}(obj, cmd, id)`,
            `  Var value${index} = ${index}, other${index} = "text ${index}";`,
            index % 7 === 0 ? `  /* блочный${index}` : `  // строчный ${index}`,
            index % 7 === 0 ? `     продолжение */` : `  if (cmd == "run")`,
            index % 7 === 0 ? "  x = 1;" : `    Println(other${index});`,
            index % 11 === 0 ? "  q = [select * from tbl];" : "  End;",
            `  return value${index};`,
            "End;",
            ""
        );
    }
    const source = chunks.join("\n");
    assert.ok(source.length > 50_000, "Нужен файл выше порога relex");

    const lex = lexRsl(source);
    /* Детерминированный ГПСЧ: падение теста обязано воспроизводиться. */
    const random = randomFrom(20260811);

    const inserts = [
        "X", " ", ";", "\"", "(", ")", "/*", "*/", "//", "[", "]",
        "renamed", "\t", "'", "0x1F", "\\", ",", "=="
    ];
    const attempts = sampleCount(400);
    let applied = 0;
    let refused = 0;

    for (let attempt = 0; attempt < attempts; attempt++) {
        /* Правки только во второй половине файла: в начале действует отсечка. */
        const at = Math.floor(
            source.length * 0.5 + random() * source.length * 0.49
        );
        const insert = inserts[Math.floor(random() * inserts.length)];
        const removeCount = Math.floor(random() * 4);
        const next = source.slice(0, at) + insert +
            source.slice(at + removeCount);

        const incremental = tryIncrementalRelex(source, lex, next);

        if (!incremental) {
            refused++;
            continue;
        }

        applied++;
        assertSameLex(incremental, next,
            `вставка ${JSON.stringify(insert)} в позицию ${at}, ` +
            `удалено ${removeCount} символов`);
    }

    assert.ok(
        applied > attempts * 0.15,
        `Пересчёт строки применился всего ${applied} раз из ${attempts} — ` +
            "проверка почти ничего не проверила"
    );
    assert.ok(
        refused > 0,
        "Ни одна правка не была отклонена — проверьте, что comment, square " +
            "и переводы строк по-прежнему уходят на полный lexRsl"
    );
    console.log(
        `[METRIC] пересчёт строки: применён ${applied}, отклонён ${refused}`
    );
});

test("серия Enter пересчитывается точечно и совпадает с полным lex", () => {
    for (const size of [100, 500]) {
        let source = bigLexSource(size);
        let lex = lexRsl(source);

        assert.ok(
            source.length > 100_000,
            `нужен файл больше 100 КБ, получено ${source.length}`
        );

        let applied = 0;

        /* Начало, середина и конец: в начале путь обязан отказываться. */
        for (const fraction of [0.05, 0.4, 0.7, 0.95]) {
            const lines = source.split("\n");
            const offset = lines
                .slice(0, Math.floor(lines.length * fraction))
                .join("\n").length;

            /* Enter, затем ещё один — серия, а не одиночная правка. */
            for (let press = 0; press < 3; press++) {
                const next = `${source.slice(0, offset)}\n${source.slice(offset)}`;
                const incremental = tryIncrementalRelex(source, lex, next);

                if (incremental) {
                    applied++;
                    lex = assertSameLex(incremental, next,
                        `${size} КБ, доля ${fraction}, Enter ${press + 1}`);
                } else {
                    lex = lexRsl(next);
                }

                source = next;
            }
        }

        assert.ok(
            applied > 0,
            `${size} КБ: ни один Enter не пошёл точечным путём`
        );
    }
});
