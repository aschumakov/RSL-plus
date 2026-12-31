"use strict";

/**
 * Переименование не портит чужой код.
 *
 * Файл: правятся ссылки именно на него, а не на одноимённый из другого
 * каталога; перенос без смены имени правит записанный путь.
 *
 * Символ: новое имя проверяется там, где символ объявлен, и там, где он
 * используется. Раньше смотрели только файл, в котором нажали F2.
 */

const assert = require("assert");
const callSiteFacts = require("../server/out/analysis/callSiteFacts");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const {
    buildRslFileRenameEdit
} = require("../server/out/features/fileRenameProvider");
const {
    buildRslRenameEdit,
    findRslRenameConflict,
    RslRenameRefusal
} = require("../server/out/features/renameProvider");
const {
    findRslUsageConflict,
    rslUnknownObjectsMessage
} = require("../server/out/features/renameConflicts");
const { ReferenceIndex } = require("../server/out/analysis/referenceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { plan: test, runPlanned } = require("./helpers/suite");
const { removeTree } = require("./helpers/temp");

const ROOT = "file:///d:/proj/";

/** Тексты новых ссылок в main.mac после переименования файла. */
async function renameFile(source, from, to, others = []) {
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";

    index.registerWorkspaceFiles(
        [main, ROOT + from, ...others.map(item => ROOT + item)]
    );
    index.catalog.record(index.updateOpenModule(main, source, 1));

    const edit = await buildRslFileRenameEdit(
        { index, getDocument: () => undefined },
        [{ oldUri: ROOT + from, newUri: ROOT + to }]
    );

    return (edit?.changes?.[main] || []).map(item => item.newText);
}

test("одноимённый файл из другого каталога не трогается", async () => {
    const source = 'Import "a/lib.mac";\nImport "b/lib.mac";\n';

    assert.deepStrictEqual(
        await renameFile(source, "a/lib.mac", "a/util.mac", ["b/lib.mac"]),
        ["a/util.mac"]
    );
});

test("имя без пути при двух одноимённых файлах не трогается", async () => {
    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "a/lib.mac", "a/util.mac", ["b/lib.mac"]),
        []
    );
});

test("ссылка с путём находится и в строке ExecMacroFile", async () => {
    assert.deepStrictEqual(
        await renameFile(
            'Macro Run()\n  ExecMacroFile("a/lib.mac", "X");\nEnd;\n',
            "a/lib.mac",
            "a/util.mac"
        ),
        ['"a/util.mac"']
    );
});

test("перенос без смены имени правит записанный путь", async () => {
    const move = (written, to) =>
        renameFile('Import "' + written + '";\n', "a/b/LIB.mac", to);

    assert.deepStrictEqual(
        await move("a/b/lib.mac", "a/c/LIB.mac"),
        ["a/c/lib.mac"]
    );
    /* Начало пути — каталог установки, в проекте его нет. */
    assert.deepStrictEqual(
        await move("..\\\\user\\\\a\\\\b\\\\lib.mac", "x/LIB.mac"),
        ["..\\\\user\\\\x\\\\lib.mac"]
    );
    assert.deepStrictEqual(
        await move("b/lib.mac", "x/y/LIB.mac"),
        ["y/lib.mac"],
        "файл ушёл из общего каталога: пишется столько же уровней"
    );
    assert.deepStrictEqual(
        await move("lib.mac", "x/LIB.mac"),
        [],
        "путь не записан — менять нечего"
    );
});

test("новое имя, которое уже носит другой файл, в ссылки не попадает", async () => {
    const others = ["b/util.mac"];
    const rename = source =>
        renameFile(source, "a/lib.mac", "a/util.mac", others);

    /* `Import util;` подошёл бы обоим файлам или чужому. */
    assert.deepStrictEqual(await rename("Import lib;\n"), []);
    assert.deepStrictEqual(await rename('Import "x/a/lib.mac";\n'), []);
    /* С каталогом ссылка однозначна. */
    assert.deepStrictEqual(
        await rename('Import "a/lib.mac";\n'),
        ["a/util.mac"]
    );
    /* Каталог переименован целиком: второй файл тоже уходит. */
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";

    index.registerWorkspaceFiles([main, ROOT + "lib.mac", ROOT + "util.mac"]);
    index.catalog.record(index.updateOpenModule(main, "Import lib;\n", 1));

    const warnings = [];
    const edit = await buildRslFileRenameEdit(
        {
            index,
            getDocument: () => undefined,
            warn: message => warnings.push(message)
        },
        [
            { oldUri: ROOT + "util.mac", newUri: ROOT + "old.mac" },
            { oldUri: ROOT + "lib.mac", newUri: ROOT + "util.mac" }
        ]
    );

    assert.deepStrictEqual(edit.changes[main].map(item => item.newText), ["util"]);
    assert.deepStrictEqual(warnings, []);
});

test("об оставленных ссылках сообщается", async () => {
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";
    const warnings = [];

    index.registerWorkspaceFiles(
        [main, ROOT + "a/lib.mac", ROOT + "b/util.mac"]
    );
    index.catalog.record(index.updateOpenModule(main, "Import lib;\n", 1));

    assert.strictEqual(await buildRslFileRenameEdit(
        {
            index,
            getDocument: () => undefined,
            warn: message => warnings.push(message)
        },
        [{ oldUri: ROOT + "a/lib.mac", newUri: ROOT + "a/util.mac" }]
    ), null);
    assert.strictEqual(warnings.length, 1);
    assert.match(warnings[0], /lib\.mac.*\(1\).*util\.mac/u);
});

test("переименованные вместе файлы с одним новым именем", async () => {
    const run = async (source, renames) => {
        const index = new WorkspaceIndex();
        const main = ROOT + "main.mac";
        const warnings = [];

        index.registerWorkspaceFiles(
            [main, ...renames.map(([from]) => ROOT + from)]
        );
        index.catalog.record(index.updateOpenModule(main, source, 1));

        const edit = await buildRslFileRenameEdit(
            {
                index,
                getDocument: () => undefined,
                warn: message => warnings.push(message)
            },
            renames.map(([from, to]) =>
                ({ oldUri: ROOT + from, newUri: ROOT + to }))
        );

        return {
            texts: (edit?.changes[main] || []).map(item => item.newText),
            warnings: warnings.length
        };
    };
    const both = [["a/one.mac", "a/util.mac"], ["b/two.mac", "b/util.mac"]];

    assert.deepStrictEqual(
        await run("Import one, two;\n", both),
        { texts: [], warnings: 2 }
    );
    /* С каталогом обе ссылки остаются разными. */
    assert.deepStrictEqual(
        await run('Import "a/one.mac", "b/two.mac";\n', both),
        { texts: ["a/util.mac", "b/util.mac"], warnings: 0 }
    );
    /* Имена меняются местами: после переименования всё однозначно. */
    assert.deepStrictEqual(
        await run(
            "Import one, two;\n",
            [["one.mac", "two.mac"], ["two.mac", "one.mac"]]
        ),
        { texts: ["two", "one"], warnings: 0 }
    );
});

test("пока состав проекта не обойдён, сравнивается весь путь", async () => {
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";
    const source = 'Import "b/common/lib.mac";\n' +
        'Import "a/common/lib.mac";\nImport "common/lib.mac";\n';

    index.catalog.record(index.updateOpenModule(main, source, 1));

    const edit = await buildRslFileRenameEdit(
        { index, getDocument: () => undefined },
        [{
            oldUri: ROOT + "a/common/lib.mac",
            newUri: ROOT + "a/common/util.mac"
        }]
    );

    assert.deepStrictEqual(
        edit.changes[main].map(item => item.newText),
        ["a/common/util.mac", "common/util.mac"]
    );
});

test("частично известный проект: чужой путь не трогается", async () => {
    const rename = async (source, known, renames) => {
        const index = new WorkspaceIndex();
        const main = ROOT + "main.mac";

        /* Открытый файл попадает в индекс раньше обхода проекта. */
        for (const name of known) {
            index.updateOpenModule(ROOT + name, "Macro Lib()\nEnd;\n", 1);
        }

        index.catalog.record(index.updateOpenModule(main, source, 1));
        assert.strictEqual(index.workspaceFilesReady, false);

        const edit = await buildRslFileRenameEdit(
            { index, getDocument: () => undefined },
            renames.map(([from, to]) =>
                ({ oldUri: ROOT + from, newUri: ROOT + to }))
        );

        return (edit?.changes[main] || []).map(item => item.newText);
    };
    const a = "a/common/lib.mac";
    const b = "b/common/lib.mac";
    const one = [[a, "a/common/util.mac"]];
    const both = [...one, [b, "b/common/helper.mac"]];

    for (const known of [[], [a], [b], [a, b]]) {
        const label = "известны: " + known.join(", ");

        assert.deepStrictEqual(
            await rename(`Import "${b}";\n`, known, one), [], label
        );
        assert.deepStrictEqual(
            await rename(`Import "${a}";\n`, known, one),
            ["a/common/util.mac"],
            label
        );
        assert.deepStrictEqual(
            await rename(`ExecMacroFile("${b}", "Lib");\n`, known, one),
            [],
            label
        );
        /* Чья это ссылка, неизвестно: двух правок одного места не бывает. */
        assert.deepStrictEqual(
            await rename("Import lib;\n", known, both), [], label
        );
        assert.deepStrictEqual(
            await rename(`Import "${a}", "${b}";\n`, known, both),
            ["a/common/util.mac", "b/common/helper.mac"],
            label
        );
    }

    /* Файл назван в запросе дважды: правка одна. */
    assert.deepStrictEqual(
        await rename("Import lib;\n", [a], [...one, ...one]),
        ["util"]
    );
});

test("пока состав проекта не обойдён, чужой каталог не трогается", async () => {
    const index = new WorkspaceIndex();
    const main = ROOT + "main.mac";
    const source = 'Import "b/lib.mac";\nImport "a/lib.mac";\nImport "..\\\\a\\\\lib.mac";\n';

    index.catalog.record(index.updateOpenModule(main, source, 1));

    const edit = await buildRslFileRenameEdit(
        { index, getDocument: () => undefined },
        [{ oldUri: ROOT + "a/lib.mac", newUri: ROOT + "a/util.mac" }]
    );

    assert.deepStrictEqual(
        edit.changes[main].map(item => item.newText),
        ["a/util.mac", "..\\\\a\\\\util.mac"]
    );
});

test("своя ExecMacroFile получает строку, а не файл", async () => {
    const call = 'ExecMacroFile("lib.mac", "X")';
    const rename = source => renameFile(source, "lib.mac", "util.mac");

    for (const source of [
        `Private Macro ExecMacroFile(s, t)\nEnd;\nMacro Run()\n  ${call};\nEnd;\n`,
        "Class Doc()\n  Macro ExecMacroFile(s, t)\n  End;\nEnd;\n" +
            `Macro Run()\n  Var d = Doc();\n  With (d) ${call}; End;\nEnd;\n`
    ]) {
        assert.deepStrictEqual(await rename(source), [], source);
    }

    assert.deepStrictEqual(
        await rename(`Macro Run()\n  ${call};\nEnd;\n`), ['"util.mac"']
    );
});

test("имя файла из кусков строки правится целиком", async () => {
    for (const written of [
        '"lib" + ".mac"', '"li" + "b" + ".mac"', '("lib" + ".mac")'
    ]) {
        assert.deepStrictEqual(await renameFile(
            `Macro Run()\n  ExecMacroFile(${written}, "X");\nEnd;\n`,
            "lib.mac", "util.mac"
        ), ['"util.mac"'], written);
    }
});

test("имя, которое без кавычек не прочтётся, берётся в кавычки", async () => {
    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "lib.mac", "my-lib.mac"),
        ['"my-lib.mac"']
    );
});

test("слово языка и слишком длинное имя в Import берутся в кавычки", async () => {
    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "lib.mac", "end.mac"),
        ['"end.mac"']
    );
    const long = "a".repeat(81);

    assert.deepStrictEqual(
        await renameFile("Import lib;\n", "lib.mac", long + ".mac"),
        ['"' + long + '.mac"']
    );
});

/* ── Символ ─────────────────────────────────────────────────────────────── */

/** Причина отказа переименовать символ под меткой ^ в файле main. */
const symbolConflict = async (files, newName, options) =>
    (await renameSymbol(files, newName, options)).conflict;

/** Тексты после F2 на метке ^ — или причина отказа. */
async function renameSymbol(
    files, newName, { open = ["main.mac"], at = "main.mac" } = {}
) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-f2-"));

    try {
        const index = new WorkspaceIndex();
        const uriOf = name =>
            pathToFileURL(path.join(directory, name)).toString();
        const offset = files[at].indexOf("^");
        const names = Object.keys(files);

        index.registerWorkspaceFiles(names.map(uriOf));

        for (const name of names) {
            const text = files[name].replace("^", "");

            fs.writeFileSync(path.join(directory, name), text);

            if (open.includes(name)) {
                index.updateOpenModule(uriOf(name), text, 1);
            } else {
                index.updateExternalModule(uriOf(name), text, 1);
            }
        }

        const module = index.getModule(uriOf(at));
        const resolver = new RslScopeResolver(index);
        const referenceIndex = new ReferenceIndex();
        const early = findRslRenameConflict(
            module, index, resolver, offset, newName
        );

        if (early) {
            return { conflict: early };
        }

        const target = resolver.resolveAt(module.uri, module.symbolTree, offset);
        let edit;

        try {
            edit = await buildRslRenameEdit(
                module, index, resolver, referenceIndex, offset, newName
            );
        } catch (error) {
            if (error instanceof RslRenameRefusal) {
                return { conflict: error.message };
            }

            throw error;
        }

        assert.ok(edit, "правка обязана получиться");

        const texts = names.map(name => {
            const lines = files[name].replace("^", "").split("\n");

            (edit.changes[uriOf(name)] || [])
                .sort((left, right) =>
                    right.range.start.character - left.range.start.character)
                .forEach(({ range: { start, end } }) => {
                    lines[start.line] = lines[start.line]
                        .slice(0, start.character) + newName +
                        lines[start.line].slice(end.character);
                });

            return [name, lines.join("\n")];
        });

        const unknown = [];
        const conflict = await findRslUsageConflict(
            index, referenceIndex, resolver, target.uri,
            target.symbol.selectionRange.start, edit, newName,
            () => false, unknown
        );

        return {
            texts: Object.fromEntries(texts),
            conflict,
            warning: unknown.length > 0 ? rslUnknownObjectsMessage(
                target.symbol.name, unknown
            ) : ""
        };
    } finally {
        removeTree(directory);
    }
}

const LIB = "Macro Calc()\nEnd;\nMacro Taken()\nEnd;\n";

test("смена регистра конфликтом не считается", async () => {
    assert.strictEqual(await symbolConflict({
        "main.mac": "Macro Run()\n  Var ^total = 1;\n  return total;\nEnd;\n"
    }, "TOTAL"), undefined);
    assert.strictEqual(await symbolConflict({
        "main.mac": "Import lib;\nMacro Run()\n  ^Calc();\nEnd;\n",
        "lib.mac": LIB
    }, "CALC", { open: ["main.mac", "lib.mac"] }), undefined);
});

/*
 * Закрытый класс соседнего файла. Через Import его не взять, но его объекты и
 * наследники видны, и ответ не вправе зависеть от того, открыт ли файл.
 */
const DOC = "Class TDoc()\n  Macro ^GetFee()\n  End;\nEnd;\n";
const TWIN = "Import main;\nPrivate " + DOC.replace("^", "");
const USE = "Import kid;\nVar k = TKid();\nk.GetFee();\n";

for (const [name, kid, use, expected] of [
    ["предок — закрытый тёзка", TWIN + "Class (TDoc) TKid()\nEnd;\n", USE, USE],
    ["предок — LOCAL", TWIN.replace("Private", "Local") +
        "Class (TDoc) TKid()\nEnd;\n", USE, USE],
    ["между классом и предком закрытый класс", "Import main;\n" +
        "Private Class (TDoc) TMid()\nEnd;\nClass (TMid) TKid()\nEnd;\n",
    USE, USE.replace("GetFee", "NewFee")],
    ["у закрытого наследника имя занято", "Import main;\n" +
        "Private Class (TDoc) TKid()\n  Macro NewFee()\n  End;\nEnd;\n" +
        "Macro Run()\n  TKid().GetFee();\nEnd;\n", "", /NewFee здесь уже занято/],
    ["у класса внутри Macro имя занято", "Import main;\nMacro Run()\n" +
        "  Class (TDoc) TKid()\n    Macro NewFee()\n    End;\n  End;\n" +
        "  TKid().GetFee();\nEnd;\n", "", /NewFee здесь уже занято/],
    ["поле закрытого класса", TWIN + "Class TBox()\n  Var d: TDoc;\nEnd;\n",
        ...Array(2).fill("Import kid;\nVar b = TBox();\nb.d.GetFee();\n")],
    ["переменная закрытого класса", TWIN + "Var d: TDoc;\n",
        ...Array(2).fill("Import kid;\nd.GetFee();\n")],
    ["процедура отдаёт объект закрытого класса",
        TWIN + "Macro TKid()\n  return TDoc();\nEnd;\n", USE, USE],
    ["то же через вторую процедуру", TWIN + "Macro Make()\n  return TDoc();\n" +
        "End;\nMacro TKid()\n  return Make();\nEnd;\n", USE, USE],
    ["то же с объявленным типом",
        TWIN + "Macro TKid(): TDoc\n  return TDoc();\nEnd;\n", USE, USE],
    ["то же, присвоено позже", TWIN + "Macro TKid()\n  return TDoc();\nEnd;\n",
        ...Array(2).fill("Import kid;\nVar k;\nk = TKid();\nk.GetFee();\n")],
    ["то же в поле класса", TWIN + "Macro TKid()\n  return TDoc();\nEnd;\n",
        ...Array(2).fill("Import kid;\nClass TBox()\n  Var k;\n  Macro Go()\n" +
            "    this.k = TKid();\n    this.k.GetFee();\n  End;\nEnd;\n")]
]) {
    test("закрытый класс и F2: " + name, async () => {
        for (const open of [["main.mac"], ["main.mac", "kid.mac"]]) {
            const { conflict, texts } = await renameSymbol(
                { "main.mac": DOC, "kid.mac": kid, "use.mac": use },
                "NewFee", { open }
            );

            if (expected instanceof RegExp) {
                assert.match(conflict || "", expected, String(open));
                continue;
            }

            assert.strictEqual(conflict, undefined, String(open));
            assert.strictEqual(texts["use.mac"], expected, String(open));
            assert.strictEqual(texts["kid.mac"], kid, String(open));
        }
    });
}

/* Откуда берётся объект, не зависит от того, открыт ли файл процедуры. */
const INNER = "Class (TDoc) TInner()\n  End;\n";
const KID = "Import main;\nClass (TDoc) TKid()\nEnd;\n";

for (const [name, kid] of [
    ["класс внутри Macro",
        "Import main;\nMacro MakeDoc()\n  " + INNER + "  Return TInner();\nEnd;\n"],
    ["класс внутри Macro через переменную",
        "Import main;\nMacro MakeDoc()\n  " + INNER +
        "  Var x = TInner();\n  Return x;\nEnd;\n"],
    ["класс внутри закрытой процедуры",
        "Import main;\nPrivate Macro Mk()\n  " + INNER +
        "  Return TInner();\nEnd;\nMacro MakeDoc()\n  Return Mk();\nEnd;\n"],
    ["закрытая процедура", KID + "Private Macro Mk()\n  Return TKid();\nEnd;\n" +
        "Macro MakeDoc()\n  Return Mk();\nEnd;\n"],
    ["закрытая процедура с типом", KID +
        "Private Macro Mk(): TKid\n  Return Load();\nEnd;\n" +
        "Macro MakeDoc()\n  Return Mk();\nEnd;\n"],
    ["процедура внутри процедуры", KID + "Macro MakeDoc()\n" +
        "  Macro Mk()\n    Return TKid();\n  End;\n  Return Mk();\nEnd;\n"]
]) {
    test("F2 видит объект из процедуры другого файла: " + name, async () => {
        for (const use of [
            "Import kid;\nVar k = MakeDoc();\nk.GetFee();\n",
            "Import kid;\nMakeDoc().GetFee();\n",
            "Import kid;\nVar k;\nk = MakeDoc();\nk.GetFee();\n"
        ]) {
            for (const others of [
                [], ["use.mac"], ["kid.mac"], ["use.mac", "kid.mac"]
            ]) {
                const { conflict, texts, warning } = await renameSymbol(
                    { "main.mac": DOC, "kid.mac": kid, "use.mac": use },
                    "NewFee", { open: ["main.mac", ...others] }
                );

                assert.strictEqual(conflict, undefined, String(others));
                assert.strictEqual(texts["use.mac"],
                    use.replace("GetFee", "NewFee"), String(others));
                assert.strictEqual(warning, "", String(others));
            }
        }
    });
}

test("F2 называет обращения, где класс объекта неизвестен", async () => {
    const files = {
        "main.mac": DOC,
        "use.mac": "Import main;\nClass TOther()\n  Macro GetFee()\n  End;\n" +
            "End;\nMacro Go(doc, other: TOther)\n  doc.GetFee();\n" +
            "  other.GetFee();\n  Return TDoc().GetFee();\nEnd;\n",
        /* Класс отсюда не виден: его объекта здесь не ждут. */
        "far.mac": "Macro Go(doc)\n  doc.GetFee();\nEnd;\n"
    };

    for (const open of [["main.mac"], ["main.mac", "use.mac"]]) {
        const { conflict, texts, warning } =
            await renameSymbol(files, "NewFee", { open });

        assert.strictEqual(conflict, undefined);
        assert.match(texts["use.mac"], /TDoc\(\)\.NewFee/);
        assert.strictEqual(warning, "F2 не изменит обращения к GetFee, где " +
            "класс объекта неизвестен (1). Проверьте их сами: use.mac, строка 7");
    }
});

test("имя проверяется в файле, где символ объявлен", async () => {
    assert.match(
        await symbolConflict({
            "main.mac": "Import lib;\nMacro Run()\n  ^Calc();\nEnd;\n",
            "lib.mac": LIB
        }, "taken"),
        /Taken уже объявлено в lib\.mac/
    );
});

test("одноимённая функция файла вызова за конфликт объявления не считается", async () => {
    /* Прежде искали в main, а Calc объявлена в lib. */
    assert.strictEqual(
        await symbolConflict({
            "main.mac": "Import lib;\nMacro Run()\n  ^Calc();\nEnd;\n",
            "lib.mac": LIB
        }, "Fresh"),
        undefined
    );
});

test("местная переменная в месте вызова перехватила бы имя", async () => {
    const files = {
        "main.mac": "Macro ^Calc()\nEnd;\n",
        "user.mac":
            "Import main;\nMacro Run()\n  Var total = 1;\n  Calc();\nEnd;\n" +
            "Macro Other(count)\n  return obj.Calc;\nEnd;\n"
    };

    /* Файл закрыт: читается с диска. */
    assert.match(
        await symbolConflict(files, "Total"),
        /total уже объявлено там, где символ используется: user\.mac, строка 4/
    );
    assert.match(
        await symbolConflict(files, "Total", { open: ["main.mac", "user.mac"] }),
        /user\.mac, строка 4/
    );
    assert.strictEqual(await symbolConflict(files, "count"), undefined);
    assert.match(
        await symbolConflict(files, "Other"),
        /Other уже объявлено там, где символ используется/
    );
});

test("местное имя не закрывает функцию, которую рядом вызывают", async () => {
    const source = "Macro Calc()\nEnd;\nMacro Run()\n  Var ^total;\n" +
        "  total = Calc();\nEnd;\nMacro Alone()\n  Calc();\nEnd;\n";

    assert.match(
        await symbolConflict({ "main.mac": source }, "calc"),
        /уже используется: строка 5/
    );
    assert.strictEqual(
        await symbolConflict({ "main.mac": source }, "Alone"),
        undefined,
        "в этой области Alone не вызывают"
    );
});

test("вызов, который подключающие отдают разным процедурам, не правится", async () => {
    const files = {
        "main.mac": "Macro ^Rate()\n  Return 1;\nEnd;\n",
        "right.mac": "Macro Rate()\n  Return 2;\nEnd;\n",
        "part.mac": "Macro P()\n  Return Rate();\nEnd;\n",
        "a.mac": "Import main, part;\n",
        "b.mac": "Import right, part;\n"
    };

    assert.match(
        await symbolConflict(files, "Rate2"),
        /Вызов Rate в part\.mac может вести и к одноимённой процедуре/u
    );

    /* Владелец один — правится и вызов без своего Import. */
    delete files["b.mac"];
    assert.strictEqual(await symbolConflict(files, "Rate2"), undefined);
});

test("подключающих больше предела: однозначность не проверить", async () => {
    const files = {
        "main.mac": "Macro ^Rate()\n  Return 1;\nEnd;\n",
        "right.mac": "Macro Rate()\n  Return 2;\nEnd;\n",
        "part.mac": "Macro P()\n  Return Rate();\nEnd;\n"
    };

    for (let at = 0; at < 52; at++) {
        files[`e${at}.mac`] = "Import main, part;\n";
    }

    files["z.mac"] = "Import right, part;\n";

    assert.match(await symbolConflict(files, "Rate2"), /может вести и к/u);
    /* Владелец за пределом: в ответ он тоже входит. */
    assert.match(await symbolConflict({
        ...files,
        "main.mac": files["main.mac"].replace("^", ""),
        "right.mac": files["right.mac"].replace("Rate", "^Rate")
    }, "Rate2", { open: ["right.mac"], at: "right.mac" }), /может вести и к/u);
});

test("переименование задевает файлы, в которых правок нет", async () => {
    const left = "Macro ^Old()\n  Return 1;\nEnd;\n";
    const right = "Macro Calc()\n  Return 2;\nEnd;\n";
    const both = body => ({
        "main.mac": left, "right.mac": right,
        "user.mac": body
    });
    const run = "Macro Run()\n  Return Calc();\nEnd;\n";

    for (const open of [["main.mac"], ["main.mac", "user.mac"]]) {
        const ask = body => symbolConflict(both(body), "Calc", { open });

        assert.match(await ask("Import main, right;\n" + run),
            /Calc здесь уже занято: user\.mac, строка 3/u, "перехват");
        assert.strictEqual(await ask("Import right, main;\n" + run),
            undefined, "ближе по-прежнему right");
        assert.match(
            await ask("Import right, main;\nMacro Run()\n" +
                "  Return Old();\nEnd;\n"),
            /Calc здесь уже занято: user\.mac, строка 3/u,
            "нового имени в файле нет, а обращение ушло бы к right"
        );
        assert.strictEqual(
            await ask("Import main, right;\nMacro Run()\n" +
                "  Return Old();\nEnd;\n"),
            undefined
        );
    }

    const user = body => ({
        "main.mac": left,
        "base.mac": "Class Base()\n  Macro Calc()\n  End;\nEnd;\n",
        "user.mac": body
    });

    assert.match(await symbolConflict(user(
        "Import main;\nMacro Run()\n  Return Mod(1);\nEnd;\n"
    ), "Mod"), /Mod занято встроенной процедурой/u, "встроенная функция");
    assert.match(await symbolConflict(user(
        "Import main, base;\nClass (Base) Child()\n  Macro Run()\n" +
            "    Return Old();\n  End;\nEnd;\n"
    ), "Calc"), /user\.mac, строка 4/u, "унаследованный метод ближе");
});

test("член встроенного класса тоже унаследован", async () => {
    const heir = "Class (TBFile) Doc()\n  Macro Run()\n";
    const file = call => "Macro ^Old()\n  Return 1;\nEnd;\n" + heir +
        `    ${call}();\n  End;\nEnd;\n`;

    assert.match(await symbolConflict({ "main.mac": file("Old") }, "AddFilter"),
        /AddFilter здесь уже занято: main\.mac, строка 6/u);
    /* Вызов и раньше был методом TBFile и им останется. */
    assert.strictEqual(
        await symbolConflict({ "main.mac": file("AddFilter") }, "AddFilter"),
        undefined
    );
    assert.match(await symbolConflict({
        "main.mac": heir.replace("Run", "^Run") + "  End;\nEnd;\n"
    }, "AddFilter"), /AddFilter здесь уже занято/u, "метод заменил бы встроенный");
});

test("приватный метод переименовывается и у наследника в другом файле", async () => {
    const files = {
        "main.mac": "Class Base()\n  Private Macro ^Pay()\n  End;\nEnd;\n",
        "user.mac": "Import main;\nClass (Base) Child()\n  Macro Run()\n" +
            "    Var Total = 1;\n    Pay();\n  End;\nEnd;\n"
    };

    assert.match(
        await symbolConflict(files, "Total"),
        /Total уже объявлено там, где символ используется: user\.mac, строка 5/u
    );
    assert.strictEqual(await symbolConflict(files, "Fresh"), undefined);
});

test("местное имя не перехватывает рекурсивный вызов и имя подключившего", async () => {
    assert.match(await symbolConflict({
        "main.mac": "Macro Calc()\n  Var ^total = 1;\n  Return Calc();\nEnd;\n"
    }, "Calc"), /уже используется: строка 3/u);
    assert.match(await symbolConflict({
        "main.mac": "Macro Run()\n  Var ^total = 1;\n  Return Given();\nEnd;\n"
    }, "Given"), /уже используется: строка 3/u);
});

test("новое имя перехватило бы уже существующие обращения", async () => {
    const cases = [
        ["подключённая процедура", {
            "lib.mac": "Macro Calc()\n  Return 5;\nEnd;\n",
            "main.mac": "Import lib;\nMacro ^Before()\n  Return 2;\nEnd;\n" +
                "Macro Run()\n  Return Before() + Calc();\nEnd;\n"
        }, "Calc"],
        ["встроенная функция", {
            "main.mac": "Private Macro ^Before(x)\n  Return 2;\nEnd;\n" +
                "Macro Run()\n  Return Before(1) + Mod(7, 2);\nEnd;\n"
        }, "Mod"],
        ["неявно объявленная переменная", {
            "main.mac": "Macro ^Before()\n  Return 2;\nEnd;\n" +
                "Macro Run()\n  Save = 1;\n  Return Before() + Save;\nEnd;\n"
        }, "Save"],
        ["метод наследника", {
            "main.mac": "Class Base()\n  Macro ^Pay()\n  End;\nEnd;\n" +
                "Class (Base) Child()\n  Macro Save()\n  End;\nEnd;\n" +
                "Macro Run()\n  Var d = Child();\n  d.Pay();\nEnd;\n"
        }, "Save"]
    ];

    for (const [name, files, newName] of cases) {
        assert.match(
            await symbolConflict(files, newName, {
                open: Object.keys(files)
            }) || "",
            /поведёт к другому объявлению/u,
            name
        );
    }

    assert.strictEqual(await symbolConflict({
        "main.mac": "Macro ^Before()\n  Return 2;\nEnd;\n" +
            "Macro Run()\n  Return Before();\nEnd;\n"
    }, "After"), undefined);
});

/* ── Объект слева от точки ─────────────────────────────────────────────── */

const SHAPES = "Class Doc()\n  Var Old2;\n  Macro Old()\n    Return 1;\n  End;\n" +
    "End;\nClass (Doc) Child()\nEnd;\nClass Box()\n  Var item:Doc;\n" +
    "  Macro Get():Doc\n    Return Doc();\n  End;\nEnd;\n" +
    "Macro Make():Doc\n  Return Doc();\nEnd;\n" +
    "Macro Auto()\n  Return Doc();\nEnd;\n" +
    "Macro GetBox():Box\n  Return Box();\nEnd;\n";
/** Обращения к методу Old класса Doc: имя метода — последнее Old. */
const MEMBER_USES = [
    "d.Old();", "(d).Old();", "((d)).Old();", "x = (d).Old();",
    "If ((d).Old()) End;", "Make().Old();", "(Make()).Old();", "Make.Old();",
    "Doc().Old();", "Child().Old();", "Auto().Old();", "box.item.Old();",
    "box.Get().Old();", "GetBox().Get().Old();", "GetBox().item.Old();",
    "(GetBox().item).Old();", "Make().Old = 2;", "box.Get().Old = 2;",
    "made.Old();", "got.Old();",
    'R2M(d, "Old");', 'R2M(c, "Old");', 'R2M(Make(), "Old");',
    'R2M(box.item, "Old");', 'RunDialog(1, R2M(d, "Old"));',
    /* Перенос строки цепочку не прерывает, где бы он ни стоял. */
    "box.\n    Get().Old();", "box\n    .Get().Old();", "box.Get().\n    Old();",
    "box. /* откуда\n    взяли */ Get().Old();", "box. // откуда\n  Get().Old();",
    "GetBox().\n    item.\n    Old();", "(box.\n    Get()).Old();",
    "box.Get(\n    ).Old();", "x = box.\n    Get().Old();",
    "far.Old();", 'R2M(box.\n    Get(), "Old");', 'R2M(box.\n    item, "Old");'
];
/** Чей это Old, неизвестно, — но уж точно не процедура Old. */
const UNKNOWN_USES = [
    "(d + 1).Old();", "Unknown().Old();", "list(0).Old();", "list[0].Old();",
    "box.none.Old();", 'R2M(d + 1, "Old");', 'R2M(list, "Old");',
    /* Make — член box, которого нет, а не процедура Make. */
    "box.\n    Make().Old();"
];

function usesOf(lines) {
    return "Macro T(d:Doc, box:Box, list, x)\n  Var c = Child();\n" +
        "  Var made = GetBox().Get();\n  Var got = box.item;\n" +
        "  Var far = GetBox().\n    Get();\n  " +
        lines.join("\n  ") + "\nEnd;\n";
}

/** Тот же проект одним файлом, двумя открытыми и с закрытой библиотекой. */
const LAYOUTS = [
    ["один файл", text => ({ "main.mac": SHAPES + text }), ["main.mac"]],
    ["оба открыты", text => ({
        "main.mac": "Import lib;\n" + text, "lib.mac": SHAPES
    }), ["main.mac", "lib.mac"]],
    ["lib закрыт", text => ({
        "main.mac": "Import lib;\n" + text, "lib.mac": SHAPES
    }), ["main.mac"]]
];

test("метод переименовывается во всех формах обращения", async () => {
    for (const [name, project, open] of LAYOUTS) {
        const text = usesOf(["d.^Old();", ...MEMBER_USES, "Old();"]) +
            "Macro Old()\nEnd;\n";
        const { texts, conflict } = await renameSymbol(
            project(text), "Calc", { open }
        );

        assert.strictEqual(conflict, undefined, name);
        assert.ok(texts["main.mac"].endsWith(usesOf([
            "d.Calc();",
            ...MEMBER_USES.map(use => use.replace(/\bOld\b/u, "Calc")),
            "Old();"
        ]) + "Macro Old()\nEnd;\n"), name + "\n" + texts["main.mac"]);
    }
});

test("одноимённая процедура чужих членов не трогает", async () => {
    for (const [name, project, open] of LAYOUTS) {
        const uses = [...MEMBER_USES, ...UNKNOWN_USES];
        const { texts } = await renameSymbol(
            project("Macro ^Old()\nEnd;\n" + usesOf([...uses, "Old();"])),
            "Calc", { open }
        );

        assert.ok(texts["main.mac"].endsWith(
            "Macro Calc()\nEnd;\n" + usesOf([...uses, "Calc();"])
        ), name + "\n" + texts["main.mac"]);
    }
});

test("R2M(this, …) ведёт к методу своего класса и базы", async () => {
    const { texts } = await renameSymbol({
        "main.mac": "Import lib;\nClass (Doc) Own()\n  Macro Run()\n" +
            '    RunDialog(1, R2M(this, "Old"));\n    this.^Old();\n  End;\n' +
            "End;\nMacro Old()\nEnd;\n",
        "lib.mac": SHAPES
    }, "Calc");

    assert.match(texts["main.mac"], /R2M\(this, "Calc"\)/u);
    assert.match(texts["main.mac"], /Macro Old\(\)/u);
});

test("тип берётся там, где он написан", async () => {
    /* У main свой Doc, но Make из lib отдаёт объект класса lib. */
    const { texts } = await renameSymbol({
        "main.mac": "Import lib;\nClass Doc()\n  Macro ^Old()\n  End;\nEnd;\n" +
            "Macro T(d:Doc)\n  d.Old();\n  Make().Old();\nEnd;\n",
        "lib.mac": SHAPES
    }, "Calc", { open: ["main.mac", "lib.mac"] });

    assert.match(texts["main.mac"], /d\.Calc\(\);\n {2}Make\(\)\.Old\(\)/u);
});

/* ── Конфликты, которых не видно по тексту ─────────────────────────────── */

test("встроенный метод базы виден и в закрытом файле", async () => {
    const main = "Macro ^Old()\n  Return 1;\nEnd;\n";
    const user = base => `Class (${base}) Child()\n  Macro Run()\n` +
        "    Return Old();\n  End;\nEnd;\n";

    for (const [name, files] of [
        ["сразу", { "user.mac": "Import main;\n" + user("TBFile") }],
        ["через свой класс", { "user.mac": "Import main;\n" +
            "Class (TBFile) Middle()\nEnd;\n" + user("Middle") }],
        ["через другие файлы", {
            "user.mac": "Import main, middle;\n" + user("Middle"),
            "middle.mac": "Import far;\nClass (Far) Middle()\nEnd;\n",
            "far.mac": "Class (TBFile) Far()\nEnd;\n"
        }]
    ]) {
        const project = { "main.mac": main, ...files };

        for (const newName of ["AddFilter", "Clear", "GetKeyInfo"]) {
            for (const open of [["main.mac"], Object.keys(project)]) {
                assert.match(
                    await symbolConflict(project, newName, { open }) || "",
                    /здесь уже занято: user\.mac/u,
                    `${name}, ${newName}, открыты ${open.join()}`
                );
            }
        }

        assert.strictEqual(
            await symbolConflict(project, "Fresh"), undefined, name
        );
    }
});

test("вызов по строке не становится неоднозначным", async () => {
    const project = (imports, call) => ({
        "main.mac": "Macro ^Old()\nEnd;\n",
        "other.mac": "Macro Calc()\nEnd;\n",
        "user.mac": `Import ${imports};\nMacro T()\n  ${call};\nEnd;\n`
    });

    for (const imports of ["main, other", "other, main"]) {
        for (const call of [
            'ExecMacro("Old")', 'ExecMacro2("Old", 1)', 'RunDialog(1, "Old")',
            /* Было однозначно Calc из other. */
            'ExecMacro("Calc")'
        ]) {
            assert.match(
                await symbolConflict(project(imports, call), "Calc") || "",
                /здесь уже занято: user\.mac, строка 3/u,
                imports + ": " + call
            );
        }

        /* Было два Calc, после правки строка молча повела бы к другому. */
        assert.match(await symbolConflict({
            ...project(imports, 'ExecMacro("Calc")'),
            "main.mac": "Macro ^Calc()\nEnd;\n"
        }, "Fresh") || "", /Вызов Calc в user\.mac может вести и к/u, imports);

        /* Файл назван явно: одноимённая процедура другого ни при чём. */
        assert.strictEqual(await symbolConflict(
            project(imports, 'ExecMacroFile("main.mac", "Old")'), "Calc"
        ), undefined, imports);
    }
});

const inUser = async (main, body, { before = "Import main;\n", ...options } = {}) =>
    renameSymbol({
        "main.mac": main,
        "user.mac": `${before}Macro T(d, file)\n  ${body}\nEnd;\n`
    }, "New", options);
const OLD = "Macro ^Old()\nEnd;\n";
const everyOpen = [{}, { open: ["main.mac", "user.mac"] }];

test("строка для своей ExecMacro — данные, а не имя", async () => {
    for (const [before, body] of [
        ["Import main;\n", 'd.ExecMacro("Old");'],
        ["Import main;\n", 'd.ExecMacro2("Old"); d.R2M(d, "Old");'],
        ["Import main;\n", 'd.ExecMacroFile("main", "Old");'],
        ["Import main;\nMacro ExecMacro(s)\nEnd;\n", 'ExecMacro("Old");'],
        ["Import main;\nMacro ExecMacro2(s)\nEnd;\n", 'ExecMacro2("Old");'],
        ["Import main;\nMacro ExecMacroFile(f, s)\nEnd;\n",
            'ExecMacroFile("main.mac", "Old"); ExecMacroFile(file, "Old");'],
        ["Import main;\nMacro RunDialog(a, s)\nEnd;\n", 'RunDialog(1, "Old");']
    ]) {
        for (const options of everyOpen) {
            const { conflict, texts } =
                await inUser(OLD, body, { before, ...options });

            assert.strictEqual(conflict, undefined, body);
            assert.ok(texts["user.mac"].includes(body), texts["user.mac"]);
        }
    }

    /* И занятое имя в такой строке правке не мешает. */
    assert.strictEqual(
        (await inUser(OLD, 'd.ExecMacro("New");')).conflict, undefined
    );
});

test("скобки вокруг имени строки и имя файла из кусков", async () => {
    for (const options of everyOpen) {
        for (const body of [
            'ExecMacro(("Old"));', 'ExecMacro2((("Old")), 1);',
            'ExecMacroFile(("main.mac"), ("Old"));',
            'ExecMacroFile("ma" + "in" + ".mac", "Old");',
            'RunDialog(1, ("Old"));'
        ]) {
            const { conflict, texts } = await inUser(OLD, body, options);

            assert.strictEqual(conflict, undefined, body);
            assert.ok(
                texts["user.mac"].includes(body.replace("Old", "New")), body
            );
        }

        const { texts } = await inUser(
            "Class Doc()\n  Macro ^Old()\n  End;\nEnd;\n",
            'Var x = Doc(); R2M((x), ("Old"));', options
        );

        assert.ok(texts["user.mac"].includes('R2M((x), ("New"))'));
    }
});

test("файл ExecMacroFile неизвестен — F2 отказывает", async () => {
    for (const body of [
        'ExecMacroFile(file, "Old");', 'ExecMacroFile("main" + file, "Old");',
        'ExecMacroFile(d.Get(), ("Old"));'
    ]) {
        for (const options of everyOpen) {
            assert.match(
                (await inUser(OLD, body, options)).conflict || "",
                /ExecMacroFile запускает Old в user\.mac из файла/u, body
            );
        }

        /* Свою процедуру с этим именем такой вызов тоже может не звать. */
        assert.match((await renameSymbol({
            "main.mac": `${OLD}Macro T(d, file)\n  ${body}\nEnd;\n`
        }, "New")).conflict || "", /ExecMacroFile запускает/u);
        /* Метод и переменную ExecMacroFile не запускает. */
        assert.strictEqual((await inUser(
            "Class Doc()\n  Macro ^Old()\n  End;\nEnd;\n", body
        )).conflict, undefined);
    }
});

test("закрытую процедуру другой файл зовёт через ExecMacroFile", async () => {
    for (const options of everyOpen) {
        const { texts } = await inUser(
            "Private " + OLD, 'ExecMacroFile("main", "Old");',
            { before: "", ...options }
        );

        assert.ok(texts["user.mac"].includes('("main", "New")'));
        assert.match((await inUser(
            OLD, 'ExecMacroFile(file, "O" + "ld");', { before: "", ...options }
        )).conflict || "", /ExecMacroFile запускает/u);

        /* Файл без Import станет известен только при запуске. */
        for (const main of [OLD, "Private " + OLD]) {
            assert.match((await inUser(
                main, 'ExecMacroFile(file, "Old");', { before: "", ...options }
            )).conflict || "", /ExecMacroFile запускает/u, main);
        }
    }
});

test("имя внутри With: член объекта", async () => {
    const doc = "Class Doc()\n  Var ^Old;\nEnd;\n";
    const inWith = "Var x = Doc(), y; With (x) y = Old; Old = 1; End;";

    for (const options of everyOpen) {
        const { conflict, texts } = await inUser(doc, inWith, options);

        assert.strictEqual(conflict, undefined);
        assert.ok(texts["user.mac"].includes("y = New; New = 1;"));

        /* Класс известен, такого члена нет — имя внешнее. */
        assert.ok((await inUser(
            OLD + "Class Doc()\nEnd;\n", "Var x = Doc(); With (x) Old(); End;",
            options
        )).texts["user.mac"].includes("New(); End;"));

        for (const [main, body] of [
            /* Есть и там, и там: чьё важнее, не известно. */
            [doc, "Var Old; " + inWith],
            [OLD + "Class Doc()\n  Var Old;\nEnd;\n", inWith],
            /* Класс объекта неизвестен. */
            [OLD, "With (d) Old(); End;"],
            [doc, "With (d) Old = 1; End;"]
        ]) {
            assert.match((await inUser(main, body, options)).conflict || "",
                /Old в user\.mac стоит внутри With/u, main + body);
        }

        /* Чужая переменная внутри With правке не мешает. */
        assert.strictEqual((await inUser(
            OLD, "Var Old = 1; With (d) Print(Old); End;", options
        )).conflict, undefined);
    }
});

test("внутри With новое имя не сливается с соседним", async () => {
    const inMain = (text, options) => symbolConflict(
        { "main.mac": text }, "New", options
    );
    const DOC = "Class Doc()\n  Var New = 10;\n  Var Own;\nEnd;\n";
    const run = body => `Macro Run(any)\n  Var d = Doc(), o = Outer();\n  ${
        body}\nEnd;\n`;
    const OUTER = "Class Outer()\n  Var Far;\nEnd;\n";

    for (const text of [
        /* Внешнее имя получило бы имя поля, метода, поля внешнего With. */
        DOC + OUTER + "Var ^Old = 20;\n" + run("With (d) Print(New); Print(Old); End;"),
        "Class Doc()\n  Macro New()\n  End;\nEnd;\n" + OUTER +
            "Macro ^Old()\nEnd;\n" + run("With (d) New(); Old(); End;"),
        DOC + OUTER + "Var ^Old = 20;\n" +
            run("With (d) With (o) Print(Old); End; End;"),
        DOC + OUTER + "Var ^Old = 20;\n" + run("With (d) Print(New); End; Old = 1;"),
        DOC + OUTER + run("Var ^Old = 1; With (d) Print(New); End; Old = 2;"),
        /* Поле внешнего With получило бы имя поля внутреннего — и наоборот. */
        DOC + "Class Outer()\n  Var ^Old;\nEnd;\n" +
            run("With (o) With (d) Print(Old, New); End; End;"),
        DOC + "Class Outer()\n  Var ^Old;\nEnd;\n" +
            run("With (d) With (o) Print(Old, New); End; End;"),
        DOC + "Class Outer()\n  Var ^Old;\nEnd;\n" +
            run("With (d) With (o) Print(New); End; End;"),
        /* Поле получило бы имя внешней переменной. */
        "Class Doc()\n  Var ^Old = 10;\nEnd;\n" + OUTER + "Var New = 20;\n" +
            run("With (d) Print(Old); Print(New); End;"),
        "Class Doc()\n  Var ^Old = 10;\nEnd;\n" + OUTER + "Var New = 20;\n" +
            run("With (d) Print(New); End;"),
        /* Класс объекта неизвестен: такое поле у него может быть. */
        DOC + OUTER + "Var ^Old = 20;\n" + run("With (any) Print(New); End;")
    ]) {
        assert.match(await inMain(text) || "", /./u, text);
    }

    for (const text of [
        DOC + OUTER + "Var ^Old = 20;\n" + run("Print(Old); With (o) Print(Old); End;"),
        DOC + OUTER + "Var ^Old = 20;\n" + run("Print(d.New); With (o) Far = Old; End;"),
        DOC + "Class Outer()\n  Var ^Old;\nEnd;\n" +
            run("With (o) Print(Old); End; With (d) Print(New); End;"),
        /* Местная переменная одного макроса другому не видна. */
        DOC + OUTER + "Macro One()\n  Var ^Old = 1;\n  Return Old;\nEnd;\n" +
            run("With (any) Print(New); End; With (d) Print(New); End;")
    ]) {
        assert.strictEqual(await inMain(text), undefined, text);
    }

    /* Файл, где поле видно только через With, а прежнего имени нет вовсе. */
    for (const options of everyOpen) {
        const others = {
            "main.mac": "Class Doc()\n  Var ^Old;\nEnd;\n",
            "user.mac": "Import main;\nVar New = 1;\nMacro T()\n" +
                "  Var d = Doc();\n  With (d) Print(New); End;\nEnd;\n"
        };

        assert.match(await symbolConflict(others, "New", options) || "",
            /user\.mac, строка 5/u);
        assert.strictEqual(
            await symbolConflict(others, "Fresh", options), undefined
        );
    }
});

test("случайные With: F2 не меняет, какие имена на что ссылаются", async () => {
    let seed = 11;
    const random = limit => {
        seed = (seed * 1103515245 + 12345) % 2147483648;

        return Math.floor(seed / 65536) % limit;
    };
    const NAMES = ["One", "Two", "Six"];
    let renamed = 0;

    for (let round = 0; round < 120; round++) {
        const fields = [0, 1].map(() => NAMES.filter(() => random(2) > 0));
        const globals = NAMES.filter(() => random(2) > 0);
        const uses = [];
        const body = (depth, around) => Array.from({ length: 1 + random(2) }, () => {
            if (depth > 0 && random(3) > 0) {
                const at = random(2);

                return `With (v${at}) ${body(depth - 1, [at, ...around])} End;`;
            }

            const name = NAMES[random(3)];

            uses.push({ name, around });

            return `Print(${name});`;
        }).join(" ");
        const text = fields.map((names, at) => `Class C${at}()\n${
            names.map(name => `  Var ${name};\n`).join("")}End;\n`).join("") +
            globals.map(name => `Var ${name};\n`).join("") +
            `Macro Run()\n  Var v0 = C0(), v1 = C1();\n  ${body(3, [])}\nEnd;\n`;
        /* Все, кому имя могло бы достаться. */
        const ownersOf = (list, { name, around }) => [
            ...new Set(around.filter(at => list.fields[at].includes(name))),
            ...(list.globals.includes(name) ? ["global"] : [])
        ].join();
        const places = [...text.matchAll(/^ *Var (?=One|Two|Six)/gmu)];

        if (places.length === 0) {
            continue;
        }

        const place = places[random(places.length)];
        const start = place.index + place[0].length;
        const old = text.slice(start, start + 3);
        const next = NAMES.filter(name => name !== old)[random(2)];
        const { conflict, texts } = await renameSymbol({
            "main.mac": text.slice(0, start) + "^" + text.slice(start)
        }, next);

        if (conflict) {
            continue;
        }

        const after = { fields: [0, 1].map(at => [...texts["main.mac"]
            .split(`Class C${at}()`)[1].split("End;")[0]
            .matchAll(/Var (\w+)/gu)].map(item => item[1])),
        globals: [...texts["main.mac"].matchAll(/^Var (\w+)/gmu)]
            .map(item => item[1]) };
        const names = [...texts["main.mac"].matchAll(/Print\((\w+)\)/gu)]
            .map(item => item[1]);

        renamed++;
        uses.forEach((use, at) => assert.strictEqual(
            ownersOf(after, { ...use, name: names[at] }),
            ownersOf({ fields, globals }, use),
            `${text}\n${old} -> ${next}, обращение ${at}`
        ));
    }

    assert.ok(renamed > 10, `проверено правок: ${renamed}`);
});

test("открытое имя верхнего уровня не может быть встроенным", async () => {
    for (const [main, name] of [
        ["Var ^Old;\n", "Log"], ["Macro ^Old()\nEnd;\n", "GetTime"],
        ["Macro ^Old()\nEnd;\n", "Mod"],
        ["Const ^Old = 1;\n", "FileName"], ["Class ^Old()\nEnd;\n", "Abs"]
    ]) {
        assert.match(await symbolConflict({ "main.mac": main }, name) || "",
            /занято встроенной процедурой/u, main + name);
    }

    for (const [main, name] of [
        ["Private Var ^Old;\n", "Log"],
        ["Private Macro ^Old()\nEnd;\n", "GetTime"],
        ["Macro Run()\n  Var ^Old = 1;\n  Return Old;\nEnd;\n", "Log"],
        ["Class Doc()\n  Var ^Old;\nEnd;\n", "FileName"]
    ]) {
        assert.strictEqual(
            await symbolConflict({ "main.mac": main }, name), undefined, main
        );
    }
});

test("имя, склеенное из кусков строки, правится целиком", async () => {
    for (const options of everyOpen) {
        for (const [body, expected] of [
            ['ExecMacro("O" + "ld");', 'ExecMacro("New");'],
            ['ExecMacro("Ol" + "d" + "");', 'ExecMacro("New");'],
            ['ExecMacro("O" + "l" + "d");', 'ExecMacro("New");'],
            ['ExecMacroFile("main.mac", "O"+"ld");',
                'ExecMacroFile("main.mac", "New");'],
            ['ExecMacroFile("ma" + "in.mac", "Ol" + "d");',
                'ExecMacroFile("ma" + "in.mac", "New");']
        ]) {
            const { conflict, texts } = await inUser(OLD, body, options);

            assert.strictEqual(conflict, undefined, body);
            assert.ok(texts["user.mac"].includes(expected), texts["user.mac"]);
        }
    }
});

test("вызовы файла собираются раз, сколько бы в нём ни было правок", async () => {
    const collect = callSiteFacts.collectRslCallSites;
    let passes = 0;

    callSiteFacts.collectRslCallSites = tokens => {
        passes++;

        return collect(tokens);
    };

    try {
        const passesFor = async count => {
            passes = 0;
            assert.strictEqual(await symbolConflict({
                "main.mac": "Macro ^Old()\nEnd;\n",
                "user.mac": "Import main;\nMacro T()\n" +
                    '  ExecMacro("Old");\n'.repeat(count) + "End;\n"
            }, "Fresh", { open: ["main.mac", "user.mac"] }), undefined);

            return passes;
        };

        assert.strictEqual(await passesFor(60), await passesFor(2));
        assert.ok(passes > 0);
    } finally {
        callSiteFacts.collectRslCallSites = collect;
    }
});

test("F2 члена: в переменной бывает объект чужого класса", async () => {
    const classes = "Class A()\n Macro ^Common()\n End;\nEnd;\n" +
        "Class B()\n Macro Common()\n End;\nEnd;\n";
    const global = "Var S;\nMacro Put()\n  S = B();\nEnd;\n";
    const inMain = body => symbolConflict({
        "main.mac": classes + global + "Macro Go()\n" + body + "End;\n"
    }, "Fresh");

    assert.match(
        await inMain("  S = A();\n  Put();\n  S.Common();\n"),
        /В S бывает и объект класса B, а его Common не переименуется: main\.mac, строка 16/
    );
    assert.strictEqual(
        await inMain("  Put();\n  S = A();\n  S.Common();\n"), undefined,
        "здесь это только A"
    );
    assert.strictEqual(await symbolConflict({
        "main.mac": classes.replace(/Macro Common/u, "Macro Other") + global +
            "Macro Go()\n  S = A();\n  Put();\n  S.Common();\nEnd;\n"
    }, "Fresh"), undefined, "у B такого члена нет");

    /* Вызов в другом файле: он закрыт и читается с диска. */
    assert.match(await symbolConflict({
        "main.mac": classes,
        "user.mac": "Import main;\n" + global +
            "Macro Go()\n  S = A();\n  Put();\n  S.Common();\nEnd;\n"
    }, "Fresh"), /класса B, .*user\.mac, строка 9/);
});

test("F2 члена: чужой объект виден в любой записи и в обе стороны", async () => {
    const macro = (name, body, args = "") => `Macro ${name}(${args})\n${body}\nEnd;\n`;
    const classes = marked => ["A", "B"].map(name => `Class ${name}()\n` +
        macro((name === marked ? "^" : "") + "Common", "") + "End;\n").join("");
    const global = "Var S;\n" + macro("Put", "S = B();");
    const doubtful = "S = A();\nPut();\n";
    const box = "Class Box()\nVar item;\n" + macro("Fill", "item = A();") +
        macro("Swap", "item = B();") + "End;\n";
    const cases = [
        ["просто", doubtful + "S.Common();"],
        ["скобки", doubtful + "(S).Common();"],
        ["две пары", doubtful + "((S)).Common();"],
        ["With", doubtful + "With (S)\nCommon();\nEnd;"],
        ["With и скобки", doubtful + "With ((S))\nCommon();\nEnd;"],
        ["With внутри With", doubtful +
            "With (S)\nWith (T)\nCommon();\nEnd;\nEnd;", "Class T1()\nEnd;\n"],
        ["R2M", doubtful + 'CallR2M(R2M(S, "Common"));'],
        ["R2M и скобки", doubtful + 'CallR2M(R2M((S), "Common"));'],
        ["процедура отдаёт переменную", "S = A();\nGive().Common();",
            macro("Give", "S = A();\nPut();\nreturn S;")],
        ["присвоено из поля", "Var d = Box(), t;\nd.Fill();\nd.Swap();\n" +
            "t = d.item;\nt.Common();", box],
        ["поле объекта", "Var d = Box();\nd.Fill();\nd.Swap();\n" +
            "(d.item).Common();", box],
        ["поле через скобки", "Var d = Box();\nWith (d.item)\nCommon();\nEnd;",
            box]
    ];
    const conflictOf = (from, body, extra, open) => symbolConflict({
        "main.mac": classes(from),
        "user.mac": "Import main;\n" + global + (extra || "") + macro("Go", body)
    }, "Fresh", { open });

    for (const [label, body, extra] of cases) {
        for (const from of ["A", "B"]) {
            for (const open of [["main.mac"], ["main.mac", "user.mac"]]) {
                assert.match(
                    await conflictOf(from, body, extra, open) || "разрешено",
                    /бывает и объект класса [AB], .*user\.mac, строка|внутри With/u,
                    `${label}: переименован ${from}, открыты ${open.join()}`
                );
            }
        }
    }

    /* Переменная и поле объявлены рядом с классами, а не там, где зовут. */
    const shared = "Var G;\n" + macro("InitG", "G = A();") +
        macro("PutG", "G = B();") + box;

    for (const [label, body] of [
        ["чужая переменная", "G = A();\nPutG();\nG.Common();"],
        ["чужая, здесь не пишут", "PutG();\n(G).Common();"],
        ["поле пишут здесь", "Var d = Box();\nd.item = A();\nd.item = B();\n" +
            "d.item.Common();"],
        ["поле пишут там", "Var d = Box();\nd.Swap();\nd.item.Common();"],
        ["местная из чужой", "Var t;\nPutG();\nt = G;\nt.Common();"]
    ]) {
        for (const from of ["A", "B"]) {
            assert.match(
                await symbolConflict({
                    "main.mac": classes(from) + shared,
                    "user.mac": "Import main;\n" + macro("Go", body)
                }, "Fresh") || "разрешено",
                /бывает и объект класса [AB], .*user\.mac, строка/u,
                `${label}: переименован ${from}`
            );
        }
    }

    const sure = [
        ["(S).Common();", "только A"],
        ["With (S)\nCommon();\nEnd;", "только A"],
        ['R2M(S, "Common");', "только A"]
    ];

    for (const [body, label] of sure) {
        for (const from of ["A", "B"]) {
            assert.strictEqual(
                await conflictOf(from, "Put();\nS = A();\n" + body, "", ["main.mac"]),
                undefined, label + ": " + body
            );
        }
    }
});

void runPlanned();
