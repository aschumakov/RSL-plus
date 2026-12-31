"use strict";

/**
 * «Вынести в переменную», «Подставить значение» и «Вынести в процедуру» не
 * меняют программу.
 *
 * Отдельные примеры закрепляют найденное: `2 * [3 + 4]`, `Fill(x)` с SetParm.
 * Здесь программы и выделения случайные, а верность правки решает вычислитель:
 * результат или ошибка, порядок вызовов и общие переменные обязаны остаться
 * прежними. Сколько было сравнений, проверяется тоже: однажды вычислитель не
 * находил процедуру, и тест проходил, ничего не сравнив.
 */

const assert = require("assert");
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const {
    extractVariableRefactor,
    inlineVariableRefactor
} = require("../server/out/features/codeActions/extractRefactors");
const {
    extractMacroRefactor
} = require("../server/out/features/codeActions/extractMacro");
const {
    keepsRslSyntax
} = require("../server/out/features/codeActions/refactorRegistry");
const { harmOfRslEdits } = require("../server/out/parsing/editSafety");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { run } = require("./helpers/rslInterpreter");
const { assertVaried, randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");
const { sampleCount } = require("./test-mode");

const URI = "file:///d:/refactor/main.mac";
const TOOLS_URI = "file:///d:/refactor/tools.mac";
/**
 * Подключённый модуль: имена у процедур и методов — как у встроенных, а
 * делают они своё.
 */
const TOOLS = [
    "Var value = 6;",
    "Macro Trim(p:@Integer)", "  p = p + 4;", "  Return p;", "End;",
    "Macro Index(p)", "  SetParm(0, 9);", "  Return p;", "End;",
    "Macro Round(p)", "  value = value + p;", "  Return value;", "End;",
    "Class Till()", "Var total = 2;",
    "Macro Execute(p:@Integer)", "  p = p + total;", "  total = total + 1;",
    "  Return p;", "End;",
    "Macro Value(p)", "  value = value + p;", "  Return total;", "End;",
    "Macro AddItem(p)", "  SetParm(0, 5);", "  Return total;", "End;",
    "Macro Count", "  value = value + 1;", "  Return value;", "End;",
    "End;",
    /* Те же имена, что у процедур файла и встроенных, а работа другая. */
    "Class Base()", "Var stock = 4;",
    "Macro Look(p:@Integer, q)", "  p = p + q;", "  Return p;", "End;",
    "Macro Abs(p:@Integer)", "  p = p + 1;", "  stock = stock + p;",
    "  Return stock;", "End;",
    "End;", ""
].join("\n");
const PROGRAMS = sampleCount(2500);
/** Процедуры, которые меняют аргумент, общую переменную или ничего. */
const HEAD = [
    "Var common = 3;", "Var list;",
    "Macro Fill(p)", "  SetParm(0, 7);", "End;",
    "Macro Change(p:@Integer)", "  p = p + 8;", "End;",
    "Macro Take(p)", "  SetParm(0, p + 1);", "  Return p;", "End;",
    "Macro Bump(p)", "  common = common + p;", "  Return common;", "End;",
    "Macro Look(p, q)", "  Return p * 2 + q;", "End;",
    "Macro Next", "  common = common * 2;", "  Return common;", "End;", ""
].join("\n");
/** Одноимённое, которое программа не вызывает: свойства вызовов — не его. */
const NAMESAKES = [
    "Class Other()",
    ...["Trim", "Index", "Round", "Fill", "Change", "Look", "Abs"].flatMap(name =>
        [`Macro ${name}(z)`, "  Return z;", "End;"]),
    "End;",
    "Macro Execute(z)", "  Return z;", "End;",
    "Macro Count(z)", "  Return z;", "End;", ""
].join("\n");
const INPUTS = [[0, 1], [5, 2], [3, -1], [1, 0]];

/** Где стоит процедура T и откуда в ней берётся чужая переменная value. */
const PLACES = {
    file: main => main,
    class: main => "Class Doc()\nVar value = 12;\n" + main + "End;\n",
    macro: main => "Macro Outer(a, b)\nVar value = 5;\n" + main +
        "Var got = T(a, b);\nReturn got * 1000 + value;\nEnd;\n",
    import: main => main,
    heir: main => "Class (Base) Doc()\n" + main + "End;\n",
    implicit: main => main
};

/**
 * Пробелы как попало: `Return(a+b)`, `not(x)and b`.
 *
 * Между двумя словами пробел остаётся всегда.
 */
function respace(text, random) {
    return text.replace(/(\S)( ?)(?=(\S))/gu, (all, left, space, right) => {
        const words = /\w/u.test(left) && /\w/u.test(right);
        const sign = /[=!<>]/u.test(left) && right === "=";

        if (!space) {
            return /[()]/u.test(left + right) && random(6) === 0 && !words
                ? left + " " : all;
        }

        return words || sign ? all : left + ["", " ", " ", "  "][random(4)];
    });
}

function program(random) {
    const pick = list => list[random(list.length)];
    const place = pick(Object.keys(PLACES));
    const names = ["a", "b", "common"];
    const calls = ["Take", "Bump", "Look", "Abs", "Mod", "MsgBox"];
    /* Меняют аргумент. */
    const writers = ["Fill", "Change", "Take", "Bump"];
    /* Имена, которые выбрал бы и сам плагин. */
    const wanted = ["value", "value2", "result", "value3"];
    let locals = 0;
    let loops = 0;

    if (!["file", "heir"].includes(place)) {
        wanted.shift();
        names.push("value", "value");
    }

    if (place === "import") {
        const tools = [
            "Trim", "Index", "Round", "till.Execute", "till.Value",
            "till.AddItem"
        ];

        calls.push(...tools);
        writers.push(...tools);
        names.push("till.total", "till.Count");
    }

    if (place === "heir") {
        names.push("stock");
        writers.push("Look", "Abs");
    }

    const fresh = () => random(3) === 0 && wanted.length > 0
        ? wanted.splice(random(wanted.length), 1)[0]
        : "x" + ++locals;

    /** Выражение и приоритет его последней операции: 4 — скобки не нужны. */
    function expression(depth) {
        const kind = depth > 0 ? random(13) : random(4);
        const inner = (value, priority) => value.priority >= priority
            ? value.text : "(" + value.text + ")";
        const binary = (operators, priority) => {
            const left = inner(expression(depth - 1), priority);
            const second = expression(depth - 1);
            const right = /^(?:-|not)/u.test(second.text)
                ? "(" + second.text + ")" : inner(second, priority + 1);

            return { text: `${left} ${pick(operators)} ${right}`, priority };
        };

        switch (kind) {
            case 0: return { text: String(random(9)), priority: 4 };
            case 1:
            case 2:
            case 3: return { text: pick(names), priority: 4 };
            case 4:
            case 5: return binary(["+", "-", "+", "or"], 2);
            case 6: return binary(["*", "/", "*"], 3);
            case 7: return binary(["==", "!=", "<", ">"], 1);
            case 8: return binary(["and"], 3);
            case 9: return {
                text: "(" + expression(depth - 1).text + ")", priority: 4
            };
            case 10: return { text: "Next", priority: 4 };
            case 11: {
                const value = expression(depth - 1);
                const text = value.priority < 4 ? `(${value.text})` : value.text;

                return { text: pick(["-", "not "]) + text, priority: 3 };
            }
            default: {
                const name = pick(calls);
                const args = name === "Look" || name === "Mod" ? 2 : 1;

                return {
                    text: name + "(" + Array.from({ length: args }, () =>
                        expression(depth - 1).text).join(", ") + ")",
                    priority: 4
                };
            }
        }
    }

    function statement(depth, indent) {
        const text = level => expression(level).text;
        const kind = random(depth > 0 ? 10 : 7);

        if (kind < 3) {
            const value = text(2);
            const name = fresh();
            const second = random(4) === 0 ? fresh() : "";
            const line = `${indent}Var ${name} = ${value}`;

            names.push(name, name);

            const rest = second ? `, ${second} = ${text(1)}` : "";

            if (second) {
                names.push(second);
            }

            return line + rest + ";\n";
        }

        switch (kind) {
            case 3: return `${indent}` + (random(3)
                ? pick(names.filter(name => !name.includes(".")))
                : `list[${text(2)}]`) + ` = ${text(2)};\n`;
            case 4:
            case 5: {
                const name = pick(writers);

                return `${indent}${name}(` +
                    (random(3) ? pick(names) : text(1)) +
                    (name === "Look" ? `, ${text(1)}` : "") + ");\n";
            }
            case 6: return `${indent}Look(${text(1)}, ${pick(names)});\n`;
            case 7:
            case 8: return `${indent}if (${text(2)})\n` +
                body(depth - 1, indent + "  ") + (random(2)
                ? `${indent}else\n` + body(depth - 1, indent + "  ") : "") +
                `${indent}end;\n`;
            default: {
                const counter = "k" + ++loops;

                return `${indent}Var ${counter} = 0;\n` +
                    `${indent}while (${counter} < 3)\n` +
                    body(depth - 1, indent + "  ") +
                    `${indent}  ${counter} = ${counter} + 1;\n${indent}end;\n`;
            }
        }
    }

    /** Объявленное в блоке снаружи не читают. */
    function body(depth, indent) {
        const known = names.length;
        const text = Array.from({ length: 1 + random(2) },
            () => statement(depth, indent)).join("");

        names.length = known;

        return text;
    }

    /* Одна переменная в двух параметрах по ссылке — или общая. */
    const linked = !["class", "macro", "heir"].includes(place) && random(2) === 0;
    let main = linked
        ? "Macro T(a:@Integer, b:@Integer)\n"
        : "Macro T(a, b)\n";

    if (place === "import") {
        main += "  Var till = Till();\n";
    }

    if (place === "implicit") {
        main += "  value = 3;\n";
    }

    /* Вложенная процедура меняет переменную внешней. */
    if (random(3) === 0) {
        main += "  Var kept = a;\n  Macro Inner(p)\n" +
            /* Имя внешней процедуры, но переменная своя. */
            (random(2) ? "    Var b = p;\n    b = b + 1;\n" : "") +
            "    kept = kept + p;\n    Return kept;\n  End;\n";
        names.push("kept", "kept");
        calls.push("Inner", "Inner");
    }

    main += Array.from({ length: 2 + random(4) },
        () => statement(2, "  ")).join("");
    main += `  Return ${expression(3).text};\nEnd;\n`;

    const start = "Macro Start(p, q)\n  Var got = T(" +
        pick(["p, p", "p, common", "common, q", "p, q"]) +
        ");\n  Return got * 1000 + p * 10 + q;\nEnd;\n";

    const withTools = ["import", "heir"].includes(place);

    return {
        source: (withTools ? "Import tools;\n" : "") + HEAD +
            (withTools && random(2) ? NAMESAKES : "") +
            PLACES[place](respace(main, random)) + (linked ? start : ""),
        entry: linked ? "Start" : place === "macro" ? "Outer" : "T",
        imported: withTools ? TOOLS : ""
    };
}

/** Ответы на всех входах; деление на ноль — тоже ответ. */
function answers(source, { entry, imported }) {
    return [true, false].flatMap(lazy => INPUTS.map(args =>
        run(source, entry, args, { lazy, imported })));
}

function apply(refactor, module, index, start, end) {
    const context = {
        module, index, start, end, options: {}, isCancelled: () => false
    };
    const edit = refactor.applies(context).length > 0 &&
        refactor.resolve(context);

    assert.ok(!edit || keepsRslSyntax(module, edit), "правка портит разбор:\n" +
        module.source.slice(start, end) + "\n" + module.source);

    if (edit) {
        const { lineStarts } = module.lex;
        const offsetOf = ({ line, character }) => lineStarts[line] + character;

        assert.strictEqual(harmOfRslEdits(
            module.source,
            edit.changes[URI].map(({ range, newText }) => ({
                start: offsetOf(range.start),
                end: offsetOf(range.end),
                text: newText
            })).sort((left, right) => left.start - right.start)
        ), undefined, "правка задела соседний код");
    }

    return edit
        ? TextDocument.applyEdits(
            TextDocument.create(URI, "rsl", 1, module.source),
            edit.changes[URI]
        )
        : undefined;
}

test("случайные программы: три действия ничего не меняют", () => {
    const random = randomFrom(Number(process.env.RSL_SEED || 20261223));
    const samples = [];
    const done = { extract: 0, inline: 0, macro: 0, compared: 0, finished: 0 };

    for (let round = 0; round < PROGRAMS; round++) {
        const sample = program(random);
        const { source } = sample;

        samples.push(source);

        const before = answers(source, sample);
        const index = new WorkspaceIndex();

        index.updateOpenModule(TOOLS_URI, TOOLS, 1);

        const module = index.updateOpenModule(URI, source, 1);
        const main = source.search(/Macro +T *\(/u);
        const tokens = module.syntax.tokens.filter(({ start }) => start > main);
        const check = (name, refactor, start, end) => {
            const result = apply(refactor, module, index, start, end);

            if (result === undefined) {
                return;
            }

            done[name]++;

            let after;
            const about = `${name}: «${source.slice(start, end)}»\n` +
                source.slice(main) + "--- стало ---\n" + result.slice(main);

            try {
                after = answers(result, sample);
            } catch (error) {
                assert.fail(error.message + "\n" + about);
            }

            before.forEach((answer, at) => {
                /* Сама новая процедура — не изменение. */
                after[at].calls = after[at].calls.filter(call =>
                    !call.startsWith("extracted("));

                assert.deepStrictEqual(after[at], answer, about);
                done.compared++;
                done.finished += answer.error === undefined ? 1 : 0;
            });
        };

        for (let attempt = 0; attempt < 90; attempt++) {
            const from = random(tokens.length);
            const to = Math.min(tokens.length - 1, from + 1 + random(7));

            check("extract", extractVariableRefactor,
                tokens[from].start, tokens[to].end);
        }

        /* Блок — от начала одной строки процедуры до конца другой. */
        const lines = [...source.slice(main).matchAll(/^ +.*;$/gmu)];

        for (let attempt = 0; attempt < 12; attempt++) {
            const from = random(lines.length);
            const last = lines[Math.min(lines.length - 1, from + random(4))];

            check("macro", extractMacroRefactor,
                main + lines[from].index + lines[from][0].search(/\S/u),
                main + last.index + last[0].length);
        }

        const opened = [];

        tokens.forEach((token, at) => {
            if (token.raw === "(") {
                opened.push(token.start);
            } else if (token.raw === ")") {
                /* Скобки целиком: соседние слова могут стоять вплотную. */
                check("extract", extractVariableRefactor,
                    opened.pop(), token.end);
            } else if (/^var$/iu.test(tokens[at - 1]?.raw)) {
                check("inline", inlineVariableRefactor, token.start, token.end);
            }
        });
    }

    assertVaried(samples);
    console.log("[METRIC] программ " + PROGRAMS + ", " + JSON.stringify(done));
    assert.ok(done.extract > PROGRAMS && done.inline > PROGRAMS / 10 &&
        done.macro > PROGRAMS / 5 &&
        done.finished > PROGRAMS * 5, JSON.stringify(done));
});
