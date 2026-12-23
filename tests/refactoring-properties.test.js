"use strict";

/**
 * «Вынести в переменную» и «Подставить значение» не меняют программу.
 *
 * Отдельные примеры закрепляют найденное: `2 * [3 + 4]`, `Fill(x)` с SetParm.
 * Здесь программы и выделения случайные, а верность правки решает вычислитель:
 * результат, порядок вызовов и общие переменные обязаны остаться прежними.
 */

const assert = require("assert");
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const {
    extractVariableRefactor,
    inlineVariableRefactor
} = require("../server/out/features/codeActions/extractRefactors");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { run } = require("./helpers/rslInterpreter");
const { test } = require("./helpers/suite");

const URI = "file:///d:/refactor/main.mac";
const PROGRAMS = 2500;
/** Процедуры, которые меняют аргумент, общую переменную или ничего. */
const HEAD = [
    "Var common = 3;",
    "Macro Fill(p)", "  SetParm(0, 7);", "End;",
    "Macro Change(p:@Integer)", "  p = p + 8;", "End;",
    "Macro Take(p)", "  SetParm(0, p + 1);", "  Return p;", "End;",
    "Macro Bump(p)", "  common = common + p;", "  Return common;", "End;",
    "Macro Look(p, q)", "  Return p * 2 + q;", "End;",
    "Macro Next", "  common = common * 2;", "  Return common;", "End;", ""
].join("\n");
const INPUTS = [[0, 1], [5, 2], [3, -1], [1, 0]];

/** Повторяемая случайность: тот же seed — те же программы. */
function randomFrom(seed) {
    let value = seed;

    return limit => {
        value = (value * 1103515245 + 12345) % 2147483648;

        return Math.floor(value / 2147483648 * limit);
    };
}

function program(random) {
    const pick = list => list[random(list.length)];
    const names = ["a", "b", "common"];
    let locals = 0;
    let loops = 0;

    /** Выражение и приоритет его последней операции: 4 — скобки не нужны. */
    function expression(depth) {
        const kind = depth > 0 ? random(12) : random(4);
        const inner = (value, priority) => value.priority >= priority
            ? value.text : "(" + value.text + ")";
        const binary = (operators, priority) => {
            const left = inner(expression(depth - 1), priority);
            const right = inner(expression(depth - 1), priority + 1);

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
            default: {
                const name = pick(["Take", "Bump", "Look", "Abs", "Mod"]);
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
            const name = "x" + ++locals;
            const second = random(4) === 0 ? "x" + ++locals : "";
            const line = `${indent}Var ${name} = ${value}`;

            names.push(name, name);

            const rest = second ? `, ${second} = ${text(1)}` : "";

            if (second) {
                names.push(second);
            }

            return line + rest + ";\n";
        }

        switch (kind) {
            case 3: return `${indent}${pick(names)} = ${text(2)};\n`;
            case 4:
            case 5: return `${indent}${pick(["Fill", "Change", "Take", "Bump"])}(` +
                `${random(3) ? pick(names) : text(1)});\n`;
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

    const main = Array.from({ length: 2 + random(4) },
        () => statement(2, "  ")).join("");

    return HEAD + "Macro T(a, b)\n" + main +
        `  Return ${expression(3).text};\nEnd;\n`;
}

/** Ответы на всех входах; ошибка — тоже ответ. */
function answers(source) {
    return [true, false].flatMap(lazy => INPUTS.map(args => {
        try {
            return run(source, "T", args, lazy);
        } catch (error) {
            if (error instanceof SyntaxError) {
                throw error;
            }

            return { error: error.message };
        }
    }));
}

function apply(refactor, module, index, start, end) {
    const context = {
        module, index, start, end, options: {}, isCancelled: () => false
    };
    const edit = refactor.applies(context).length > 0 &&
        refactor.resolve(context);

    return edit
        ? TextDocument.applyEdits(
            TextDocument.create(URI, "rsl", 1, module.source),
            edit.changes[URI]
        )
        : undefined;
}

test("случайные программы: вынос и подстановка ничего не меняют", () => {
    const random = randomFrom(20261223);
    const done = { extract: 0, inline: 0 };

    for (let round = 0; round < PROGRAMS; round++) {
        const source = program(random);
        const before = answers(source);
        const index = new WorkspaceIndex();
        const module = index.updateOpenModule(URI, source, 1);
        const tokens = module.syntax.tokens
            .filter(token => token.start > source.indexOf("Macro T("));
        const check = (name, result, start, end) => {
            if (result === undefined) {
                return;
            }

            done[name]++;

            let after;
            const about = `${name}: «${source.slice(start, end)}»\n` +
                source.slice(HEAD.length) + "--- стало ---\n" +
                result.slice(HEAD.length);

            try {
                after = answers(result);
            } catch (error) {
                assert.fail(error.message + "\n" + about);
            }

            before.forEach((answer, at) => {
                /* Программа и так падала: после правки сравнивать не с чем. */
                if (!answer.error) {
                    assert.deepStrictEqual(after[at], answer, about);
                }
            });
        };

        for (let attempt = 0; attempt < 120; attempt++) {
            const from = random(tokens.length);
            const to = Math.min(tokens.length - 1, from + 1 + random(7));
            const [start, end] = [tokens[from].start, tokens[to].end];

            check("extract",
                apply(extractVariableRefactor, module, index, start, end),
                start, end);
        }

        tokens.forEach((token, at) => {
            if (/^x\d+$/u.test(token.raw) && /^var$/iu.test(tokens[at - 1].raw)) {
                check("inline", apply(
                    inlineVariableRefactor, module, index,
                    token.start, token.start
                ), token.start, token.end);
            }
        });
    }

    console.log(`[METRIC] программ ${PROGRAMS}, вынесено ${done.extract}, ` +
        `подставлено ${done.inline}`);
    assert.ok(done.extract > PROGRAMS / 2 && done.inline > PROGRAMS / 10,
        JSON.stringify(done));
});
