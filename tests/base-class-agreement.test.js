"use strict";

/**
 * Предок класса: редактор и командная строка отвечают одинаково.
 *
 * Данные у них разные — каталог проекта и записи индекса, — а правило одно.
 * Каждый случай проверяется обоими, вверх и вниз.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");

const { runRslCli } = require("../server/out/cli/main");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    findRslImplementations,
    prepareRslTypeHierarchy,
    rslSubtypes,
    rslSupertypes
} = require("../server/out/features/navigation/typeHierarchyProvider");
const { plan: test, runPlanned } = require("./helpers/suite");
const { removeTree } = require("./helpers/temp");

const DOC = "Class TDoc()\nEnd;\n";
const KID = "Class (TDoc) TKid()\nEnd;\n";
const TWO = { "a.mac": DOC, "b.mac": DOC, "bridge.mac": "Import a;\n" };
const child = header => ({ ...TWO, "kid.mac": header + "\n" + KID });

/** Что в файлах, где предок; у нескольких мест предок неизвестен. */
const CASES = [
    ["Import a", child("Import a;"), ["a.mac:1"]],
    ["через bridge", child("Import bridge;"), ["a.mac:1"]],
    ["Import a, b", child("Import a, b;"), ["a.mac:1"]],
    ["Import b, a", child("Import b, a;"), ["b.mac:1"]],
    ["ближний Import раньше дальнего", child("Import bridge, b;"), ["b.mac:1"]],
    ["с расширением", child('Import "a.mac";'), ["a.mac:1"]],
    ["с расширением и без", child('Import "a.mac", b;'), ["a.mac:1"]],
    ["другой регистр", child("Import B;"), ["b.mac:1"]],
    ["без Import, тёзок двое", child(""), ["a.mac:1", "b.mac:1"]],
    ["без Import, класс один",
        { "a.mac": DOC, "kid.mac": KID }, ["a.mac:1"]],
    ["Import принёс подключивший",
        { ...child(""), "main.mac": "Import b, kid;\n" }, ["b.mac:1"]],
    ["подключившие спорят", {
        ...child(""),
        "one.mac": "Import a, kid;\n", "two.mac": "Import b, kid;\n"
    }, ["a.mac:1", "b.mac:1"]],
    ["свой класс ближе Import",
        { "a.mac": DOC, "kid.mac": "Import a;\n" + DOC + KID }, ["kid.mac:2"]],
    ["класс внутри Macro не предок", {
        "a.mac": DOC,
        "kid.mac": "Import a;\nMacro M()\n  Class TDoc()\n  End;\nEnd;\n" + KID
    }, ["a.mac:1"]],
    ["чужой private не предок",
        { "a.mac": "Private " + DOC, "b.mac": DOC, "kid.mac": "Import a;\n" + KID },
        ["b.mac:1"]],
    ["Import ведёт в два файла", {
        "z/doc.mac": DOC, "m/doc.mac": DOC, "kid.mac": "Import doc;\n" + KID
    }, ["m/doc.mac:1"]],
    ["класс не на первой строке закрытого файла", {
        "a.mac": "\n\n" + DOC, "kid.mac": "Import a;\n" + KID
    }, ["a.mac:3"]],
    ["имя платформы без Import",
        {
            "a.mac": "Class TRepForm()\nEnd;\n",
            "kid.mac": "Class (TRepForm) TKid()\nEnd;\n"
        }, [], "TRepForm"]
];

const urlOf = (root, name) => pathToFileURL(path.join(root, name)).href;

function editorAnswer(root, files, base, openKid) {
    const index = new WorkspaceIndex();
    const placeOf = ({ uri, range }) =>
        uri.slice(urlOf(root, "").length).replace(/^\//u, "") + ":" +
        (range.start.line + 1);

    index.registerWorkspaceFiles(Object.keys(files).map(name => urlOf(root, name)));

    for (const [name, text] of Object.entries(files)) {
        if (openKid && name === "kid.mac") {
            index.updateOpenModule(urlOf(root, name), text, 1);
        } else {
            index.updateExternalModule(urlOf(root, name), text, 1);
        }
    }

    const [kid] = prepareRslTypeHierarchy(index, "TKid");
    const up = rslSupertypes(index, kid);

    /* Вниз — от каждого класса с этим именем. */
    const down = prepareRslTypeHierarchy(index, base)
        .filter(item => rslSubtypes(index, item).some(heir => heir.name === "TKid"));

    /* Переход к реализации из файла предка видит то же. */
    for (const item of up) {
        assert.ok(findRslImplementations(index, base, item.uri)
            .some(({ uri }) => uri === kid.uri), "реализация из " + item.uri);
    }

    return { up: up.map(placeOf).sort(), down: down.map(placeOf).sort() };
}

async function commandAnswer(root, base) {
    const run = async (...argv) => {
        const lines = [];

        await runRslCli([
            "hierarchy", ...argv, "--context", root,
            "--index-dir", path.join(root, ".index")
        ], root, { stdout: line => lines.push(line), stderr: () => undefined });

        /* Итог — строки с «#», остальное — само дерево. */
        return lines.join("\n").split("\n").filter(line => !line.startsWith("#"));
    };
    const placeIn = line => /^\s*(\S+\.mac:\d+) /u.exec(line)?.[1];
    const [first] = await run("TKid", "--up");
    const down = [];
    let top = "";

    for (const line of await run(base, "--down")) {
        if (/^\S/u.test(line)) {
            top = placeIn(line);
        } else if (/ TKid\(/u.test(line)) {
            down.push(top);
        }
    }

    return { up: placeIn(first), text: first, down: down.sort() };
}

for (const [title, files, expected, base = "TDoc"] of CASES) {
    test(title, async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-base-"));

        try {
            for (const [name, text] of Object.entries(files)) {
                fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
                fs.writeFileSync(path.join(root, name), text, "utf8");
            }

            for (const openKid of [false, true]) {
                assert.deepStrictEqual(
                    editorAnswer(root, files, base, openKid),
                    { up: expected, down: expected },
                    openKid ? "редактор, файл открыт" : "редактор"
                );
            }

            const command = await commandAnswer(root, base);

            assert.deepStrictEqual(command.down, expected, "командная строка, вниз");

            if (expected.length === 1) {
                assert.strictEqual(command.up, expected[0], "командная строка, вверх");
            } else {
                assert.strictEqual(command.up, undefined, command.text);
                assert.match(command.text,
                    expected.length > 1 ? /одноимённых классов 2/u : /платформа/u);
            }
        } finally {
            removeTree(root);
        }
    });
}

runPlanned();
