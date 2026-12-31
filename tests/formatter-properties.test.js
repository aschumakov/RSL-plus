"use strict";

/**
 * Форматирование не меняет код — на случайных правильных примерах.
 *
 * Обычные тесты закрепляют найденные ошибки: табы в отступе съедали код,
 * строка с продолжением `\` сдвигалась. Здесь те же обязательства проверяются
 * на сочетаниях, которых никто не придумывал: значимые токены и строки прежние,
 * второе форматирование ничего не меняет, BOM и концы строк на месте.
 */

const assert = require("assert");
const { FormatCode } = require("../server/out/features/formatting/format");
const { lexRsl } = require("../server/out/parsing/lexer");
const { assertVaried, randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");
const { sampleCount } = require("./test-mode");

const NAMES = [
    "a", "sum", "Документ", "operationDate", "rsClientAccountNumberFull", "x1"
];
const STRINGS = [
    '""', '"текст"', '"a  =  b,c;"', '"// не комментарий"', '"/* и это */"',
    '"кавычка \\" внутри"', '"начало \\\n   продолжение  = 1"',
    '"select t_id,  t_name from dparty_dbt where t_partyid = 1"'
];

function generator(random) {
    const pick = list => list[random(list.length)];
    const gap = () => pick(["", " ", " ", "  ", "\t"]);
    const indent = () => pick(["", " ", "  ", "    ", "\t", "\t\t", " \t"]);
    const list = (make, max) =>
        Array.from({ length: random(max + 1) }, make);

    function expression(depth) {
        const kind = random(depth > 0 ? 9 : 3);

        switch (kind) {
            case 0: return pick(NAMES);
            case 1: return pick(["0", "17", "1.5", "$10.25", "true", "null"]);
            case 2: return pick(STRINGS);
            case 3:
            case 4: return expression(depth - 1) + gap() +
                pick(["+", "-", "*", "/", "==", "!=", "<=", ">"]) + gap() +
                expression(depth - 1);
            case 5: return expression(depth - 1) + " " +
                pick(["and", "or", "AND"]) + " " + expression(depth - 1);
            case 6: return "(" + gap() + expression(depth - 1) + gap() + ")";
            case 7: return "not " + expression(depth - 1);
            default: return pick(NAMES) + pick(["", ".Find", ".rec.Get"]) +
                "(" + list(() => expression(depth - 1), 5).join(
                    pick([",", ", ", " ,", ",\n      "])
                ) + ")";
        }
    }

    const comment = () => pick([
        "", "", "", " // хвост  = 1", "\t/* x=1 */", "   // a,b"
    ]);

    function statement(depth) {
        const line = text => indent() + text + comment() + "\n";

        switch (random(depth > 0 ? 9 : 5)) {
            case 0: return line("Var " + pick(NAMES) + gap() + "=" + gap() +
                expression(2) + gap() + ";");
            case 1: return line(pick(NAMES) + gap() + "=" + gap() +
                expression(3) + ";");
            case 2: return line("Call(" + expression(1) + ");") +
                pick(["", "\n", "\n\n\n"]);
            case 3: return indent() + "/* много\n   строк  = 2\n\t*/\n";
            case 4: return line(pick([
                "obj.field", "xl.Cells(1, 2).Value", "t[1]", "очень.длинное.поле"
            ]) + gap() + "=" + gap() +
                expression(1) + ";" + gap() + "Next();");
            case 5: return line("if (" + expression(2) + ")") + body(depth) +
                (random(2) ? line("elif (" + expression(1) + ")") +
                    body(depth) : "") +
                (random(2) ? line("else") + body(depth) : "") + line("end;");
            case 6: return line("while (" + expression(1) + ")") +
                body(depth) + line("END;");
            case 7: return line("for (Var i, 0, " + expression(0) + ")") +
                body(depth) + line("end;");
            default: return line("if (" + expression(0) + ") Call(); end;");
        }
    }

    function body(depth) {
        return Array.from({ length: 1 + random(3) },
            () => statement(depth - 1)).join("");
    }

    const macro = () => indent() + pick(["Macro ", "private macro "]) +
        pick(NAMES) + "(" + list(() => pick(NAMES) +
            pick(["", ":Integer", " : String"]), 4).join(",") + ")" +
        comment() + "\n" + body(3) + "End;\n";

    return () => pick(["", "Import a,b , c;\n", "// шапка\n"]) +
        Array.from({ length: 1 + random(2) }, macro).join(pick(["", "\n"])) +
        pick(["", "Class (Base) T(p)\n var q=1;\n Macro M\n  q=2;\n End;\nEnd;\n"]);
}

/** Значимые токены; у комментария пробелы по краям строк не считаются. */
function tokensOf(text) {
    return lexRsl(text).tokens
        .filter(token => token.raw.trim())
        .map(token => token.kind.includes("omment")
            ? token.raw.split(/\r?\n/u).map(line => line.trim()).join("\n")
            : token.raw);
}

const OPTIONS = [
    { insertSpaces: true },
    { insertSpaces: false },
    { insertSpaces: true, maxLineLength: 60 },
    { insertSpaces: true, spaceAroundOperators: false, maxLineLength: 80 },
    { insertSpaces: true, alignAssignments: false }
];
const EXAMPLES = sampleCount(1500);

test("форматирование не меняет код на случайных примерах", () => {
    const random = randomFrom(20261223);
    const next = generator(random);
    const samples = [];
    let changed = 0;

    for (let round = 0; round < EXAMPLES; round++) {
        const options = OPTIONS[round % OPTIONS.length];
        const eol = round % 2 ? "\r\n" : "\n";
        const source = (round % 3 ? "" : "\uFEFF") +
            next().replace(/\n/gu, eol);

        samples.push(source);

        const size = 2 + random(3);
        const result = FormatCode(source, size, options);
        const about = `пример ${round}, ${JSON.stringify(options)}\n${source}` +
            `\n--- стало ---\n${result}`;

        changed += result === source ? 0 : 1;
        assert.deepStrictEqual(tokensOf(result), tokensOf(source), about);
        assert.strictEqual(
            result.startsWith("\uFEFF"), source.startsWith("\uFEFF"), about
        );
        assert.ok(
            eol === "\n" ? !result.includes("\r") : !/[^\r]\n/u.test(result),
            "концы строк: " + about
        );
        assert.strictEqual(
            FormatCode(result, size, options), result, "второй раз: " + about
        );
    }

    assertVaried(samples);
    assert.ok(changed > EXAMPLES * 0.9, "форматировать было нечего: " + changed);
});

test("скобка на хвосте литерала не едет за выравниванием «=»", () => {
    const source = [
        "Macro Run()", "   longer = 1;", "   a = \"начало \\",
        "   хвост\" + Find(1,", "2);", "End;", ""
    ].join("\n");
    const once = FormatCode(source, 3, {});
    const lines = once.split("\n");

    assert.strictEqual(
        lines[4].search(/\S/u), lines[3].indexOf("(") + 1, once
    );
    assert.strictEqual(FormatCode(once, 3, {}), once);
});
