"use strict";

/**
 * Замена процедуры целиком: меняется она одна, остальной файл — нет.
 *
 * Границы берутся из разбора. Поэтому соседняя процедура на той же строке,
 * комментарий за End и одноимённый метод другого класса остаются на месте, а
 * обрывок вместо процедуры в файл не попадает.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { editRslMacFile } = require("../server/out/core/macFile");
const { findRslUnit, replaceRslMacro } =
    require("../server/out/cli/macroEdit");
const { lexRsl } = require("../server/out/parsing/lexer");
const { assertVaried, randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");
const { removeTree } = require("./helpers/temp");

const replace = (source, name, next) => {
    const { start, end, text } = replaceRslMacro(source, name, "a.mac", next);

    return source.slice(0, start) + text + source.slice(end);
};
const RUN = "Macro Run() Return 1; End;";
const NEW = "Macro Run() Return 3; End;";
const TWO = "Macro Two() Return 2; End;";

test("соседи по строке и их комментарии остаются", () => {
    for (const [source, next, expected] of [
        [`${RUN} /*old*/ ${TWO} /*other*/`, `${NEW} /*new*/`,
            `${NEW} /*new*/ /*old*/ ${TWO} /*other*/`],
        [`${RUN} ${TWO}`, `${NEW} //new`, `${NEW} //new\n ${TWO}`],
        [`${RUN} /*a*/ /*b*/`, `${NEW} //new`,
            `${NEW} //new\n /*a*/ /*b*/`],
        [`${RUN} // old\n${TWO}`, `${NEW} // new`, `${NEW} // new\n${TWO}`],
        [`${RUN} // old\n${TWO}`, NEW, `${NEW} // old\n${TWO}`],
        [`${RUN}\n// о Two\n${TWO}`, `${NEW} // new`,
            `${NEW} // new\n// о Two\n${TWO}`],
        /* «;» после End остаётся и не попадает в комментарий. */
        [`${RUN} ${TWO}`, "Macro Run() End // new",
            `Macro Run() End; // new\n ${TWO}`],
        [`Private ${RUN}`, NEW, `Private ${NEW}`],
        [`Private ${RUN}`, `Private ${NEW}`, `Private ${NEW}`],
        [RUN, `Private ${NEW}`, `Private ${NEW}`],
        [`Private ${RUN}`, `// о Run\n${NEW}`, `Private // о Run\n${NEW}`],
        /* За процедурой на той же строке — не только объявления. */
        [`${RUN} Print("важно");`, `${NEW} /*new*/ // note`,
            `${NEW} /*new*/ // note\n Print("важно");`],
        [`${RUN} Print("важно");`, `${NEW}\n/*new*/\n// note`,
            `${NEW}\n/*new*/\n// note\n Print("важно");`],
        [`${RUN} /*old*/ Var x = 1;`, `${NEW} // a\n// b`,
            `${NEW} // a\n// b\n /*old*/ Var x = 1;`]
    ]) {
        assert.strictEqual(replace(source, "Run", next), expected, source);
    }
});

test("одноимённые: нужно полное имя", () => {
    const inClass = (name, body) => `Class ${name}()\n${body}\nEnd;\n`;
    const two = inClass("A", RUN) + inClass("B", RUN);

    assert.throws(() => replace(two, "Run", NEW),
        /несколько: A\.Run \(строка 2\), B\.Run \(строка 5\)\. Укажите полное/u);
    assert.strictEqual(replace(two, "b.run", NEW),
        inClass("A", RUN) + inClass("B", NEW));
    /* Без класса названа процедура файла, где бы она ни стояла. */
    assert.strictEqual(replace(inClass("A", RUN) + RUN, "Run", NEW),
        inClass("A", RUN) + NEW);
    assert.throws(() => replace(`${RUN}\n${RUN}`, "Run", NEW),
        /строка 1[^]*строка 2[^]*через old/u);
    assert.throws(() => replace(inClass("Run", TWO), "Run", NEW), /нет процедуры/u);
    assert.strictEqual(
        findRslUnit(inClass("Run", TWO), "Run", false).kind, "ClassDeclaration"
    );
});

test("вместо процедуры — только одна законченная процедура", () => {
    for (const next of [
        "Macro Run()\nIf (flag)\nPrint(1);\nEnd;",
        "Macro Run()\nPrint(1);\n//End;",
        "Macro Run()\nPrint(1);\n/*End;*/",
        `${NEW}\n${TWO}`, `${NEW} Print(1);`, `Print(1); ${NEW}`,
        `${NEW} End;`, 'Macro Run() Print("x); End;',
        `Class A() ${NEW} End;`, "Print(1);", "", "// только комментарий"
    ]) {
        assert.throws(
            () => replace(`${RUN}\n${TWO}`, "Run", next), /целиком/u, next
        );
    }

    /* Незакрытый комментарий съел бы всё, что ниже. */
    assert.throws(() => replace(
        `${RUN}\n${TWO}`, "Run", `${NEW} /* x`
    ), /Файл не изменён/u);

    /* Свой End потерян ещё в файле: Two стоит уже внутри Run. */
    assert.throws(() => replace(
        `Macro Run() If (x) Print(1); End;\n${TWO}`, "Run", NEW
    ), /не найден свой End/u);
});

test("случайные файлы: меняется одна процедура", () => {
    const random = randomFrom(20261230);
    const pick = items => items[random(items.length)];
    const sources = [];
    const gap = () => pick([
        " ", "\n", " /*c*/ ", " // c\n", "\n\n// c\n", "; ", "",
        " Print(\"важно\"); ", " Var v = 1; /*c*/ ", " /*c*/ v = 2; // c\n"
    ]);
    /* Всё, что написано вне процедуры, кроме комментария сразу за END. */
    const around = (text, name) => {
        const { start, end } = findRslUnit(text, name, true);

        return [text.slice(0, start), text.slice(end)].map(part =>
            lexRsl(part).tokens
                .filter(({ kind }) =>
                    !["whitespace", "newline", "comment"].includes(kind))
                .map(({ raw }) => raw).join(" ").replace(/^;/u, ""));
    };

    for (let round = 0; round < 400; round++) {
        const names = ["P0", "P1", "P2", "P3"].slice(0, 2 + round % 3);
        const macro = (name, value) =>
            `${pick(["", "Private "])}Macro ${name}()` +
            `${pick([" ", "\n"])}${pick([
                "", "If (x) y = 1; End; ", "// End;\n", 'z = "End;"; '
            ])}Return ${value}; End;`;
        const parts = names.map((name, at) => [macro(name, at), gap()]);
        const source = parts.flat().join("");
        const target = pick(names);
        const next = macro(target, 77) + pick([
            "", " // new", " /*n*/", " /*n*/ // new", "\n/*n*/\n// new",
            " // new\n/*n*/"
        ]);
        const result = replace(source, target, next);

        sources.push(source);
        assert.deepStrictEqual(
            around(result, target), around(source, target), source);

        for (const name of names) {
            const textOf = where => {
                const { start, end } = findRslUnit(where, name, true);

                return where.slice(start, end);
            };

            if (name === target) {
                assert.match(textOf(result), /Return 77/u, source);
            } else {
                assert.strictEqual(textOf(result), textOf(source), source);
            }
        }
    }

    assertVaried(sources);
});

test("права и ссылка на файл переживают правку", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-macro-edit-"));
    const file = path.join(root, "a.mac");
    const edit = (name, old, next) =>
        editRslMacFile(path.join(root, name), { old, new: next });

    fs.writeFileSync(file, "x = 1;\r\n");

    if (process.platform !== "win32") {
        fs.chmodSync(file, 0o600);
        fs.symlinkSync(file, path.join(root, "link.mac"));
        edit("link.mac", "1", "2");
        assert.ok(fs.lstatSync(path.join(root, "link.mac")).isSymbolicLink());
        assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
        assert.strictEqual(fs.readFileSync(file, "latin1"), "x = 2;\r\n");
    }

    fs.chmodSync(file, 0o444);

    /* Администратору Linux разрешено и это. */
    if (process.getuid?.() !== 0) {
        assert.throws(() => edit("a.mac", "x", "y"), /только для чтения/u);
    }

    assert.deepStrictEqual(fs.readdirSync(root)
        .filter(name => name.endsWith(".tmp")), []);
    fs.chmodSync(file, 0o644);
    removeTree(root);
});
