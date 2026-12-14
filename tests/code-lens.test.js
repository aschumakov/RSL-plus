"use strict";

/**
 * Строка над Macro и Class.
 *
 * Счёт идёт по всему проекту из графа ссылок, а пока граф не готов — по
 * этому файлу: обычный поиск одного объявления стоит от 40 мс до 3,4 с.
 */

const assert = require("assert");

const serverModulePath = require.resolve("../server/out/server");

require.cache[serverModulePath] = {
    id: serverModulePath,
    filename: serverModulePath,
    loaded: true,
    exports: {
        getTree: () => [],
        GetFileByNameRequest: () => undefined
    }
};

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    buildRslCodeLenses,
    RSL_SHOW_CALL_HIERARCHY_COMMAND,
    RSL_SHOW_REFERENCES_COMMAND
} = require("../server/out/features/codeLensProvider");

let passed = 0;
let failed = 0;

function test(name, action) {
    try {
        action();
        passed++;
        console.log("[OK] " + name);
    } catch (error) {
        failed++;
        console.error("[FAIL] " + name);
        console.error(error);
    }
}

const MAIN = "file:///d:/lens/main.mac";

function lenses(lines) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    return buildRslCodeLenses(
        index.updateOpenModule(MAIN, lines.join("\n") + "\n", 1)
    );
}

/** Заголовки строк счёта, по одной на объявление. */
function counts(lines) {
    return lenses(lines)
        .filter(lens => lens.command.command === RSL_SHOW_REFERENCES_COMMAND)
        .map(lens => lens.command.title);
}

const SOURCE = [
    "Macro Helper(value)",
    "  return value;",
    "End;",
    "",
    "Macro First()",
    "  return Helper(1);",
    "End;",
    "",
    "Macro Second()",
    "  return Helper(2) + Helper(3);",
    "End;",
    "",
    "Macro Lonely()",
    "  return 0;",
    "End;"
];

test("счёт использований и процедур", () => {
    assert.deepStrictEqual(
        counts(SOURCE),
        [
            "вхождений в файле: 3, процедур: 2",
            "в этом файле не встречается",
            "в этом файле не встречается",
            "в этом файле не встречается"
        ]
    );
});

test("по всему проекту — из графа ссылок", () => {
    const { RslReferenceGraph } = require("../server/out/analysis/referenceGraph");
    const {
        hashReferenceIdentifier
    } = require("../server/out/analysis/referenceSourceFacts");
    const { rslSurfaceOf } = require("../server/out/analysis/referenceSurface");
    const graph = new RslReferenceGraph({
        mayContain: (uri, _print, hashes) => uri.endsWith("named.mac") &&
            hashes.includes(hashReferenceIdentifier("lonely")) ||
            uri.endsWith("unknown.mac")
    });
    const file = (uri, links) => ({
        uri, mtimeMs: 1, size: 1, fingerprint: "1", imports: [], mentions: [],
        surface: rslSurfaceOf([], []), links
    });

    graph.put(file("file:///d:/lens/a.mac", {
        uris: [MAIN], ids: ["module/3:helper", "module"],
        data: [0, 0, 1, 3, 7, 1, 0, 0, 1, 4, 7, 1]
    }));

    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    const titles = () => buildRslCodeLenses(
        index.updateOpenModule(MAIN, SOURCE.join("\n") + "\n", 1), graph
    ).map(lens => lens.command.title).filter(title => title !== "кто вызывает");

    assert.strictEqual(titles()[0], "использований в проекте: 5, файлов: 2");
    assert.strictEqual(titles()[3], "из проекта не вызывается");

    graph.put(file("file:///d:/lens/named.mac"));
    assert.strictEqual(
        titles()[3], "вызовов не найдено, имя есть ещё в файлах: 1"
    );

    graph.put(file("file:///d:/lens/unknown.mac"));
    assert.strictEqual(
        titles()[3], "вызовов не найдено", "имена файла ещё неизвестны"
    );
});

test("на каждое объявление приходится две строки", () => {
    const all = lenses(SOURCE);

    assert.strictEqual(all.length, 8, "четыре объявления по две строки");
    assert.deepStrictEqual(
        [...new Set(all.map(lens => lens.command.command))].sort(),
        [RSL_SHOW_CALL_HIERARCHY_COMMAND, RSL_SHOW_REFERENCES_COMMAND].sort()
    );
});

test("строка указывает на имя объявления", () => {
    const first = lenses(SOURCE)[0];

    assert.strictEqual(first.range.start.line, 0);
    assert.strictEqual(
        first.range.start.character,
        "Macro ".length,
        "строка встаёт над именем, а не над словом Macro"
    );
    assert.deepStrictEqual(
        first.command.arguments,
        [MAIN, first.range.start],
        "команде передаются файл и позиция"
    );
});

test("обращение к члену объекта не считается", () => {
    assert.deepStrictEqual(
        counts([
            "Macro Handle(value)",
            "  return value;",
            "End;",
            "",
            "Macro Run(document)",
            "  return document.Handle(1);",
            "End;"
        ]),
        ["в этом файле не встречается", "в этом файле не встречается"],
        "document.Handle — другое имя"
    );
});

test("класс тоже получает строку", () => {
    const found = counts([
        "Class Panel",
        "  Macro Show()",
        "    return 1;",
        "  End;",
        "End;",
        "",
        "Macro Run()",
        "  Var p = Panel();",
        "  return p;",
        "End;"
    ]);

    assert.strictEqual(found.length, 3, "класс, его метод и процедура");
    assert.strictEqual(found[0], "вхождений в файле: 1, процедур: 1", "класс");
});

test("собственное объявление в счёт не идёт", () => {
    assert.deepStrictEqual(
        counts([
            "Macro Alone()",
            "  return 1;",
            "End;"
        ]),
        ["в этом файле не встречается"]
    );
});

test("рекурсивный вызов считается", () => {
    assert.deepStrictEqual(
        counts([
            "Macro Loop(value)",
            "  return Loop(value - 1);",
            "End;"
        ]),
        ["вхождений в файле: 1"],
        "вызов из самой себя — использование, но не чужая процедура"
    );
});

test("локальное имя, затеняющее процедуру, в счёт не идёт", () => {
    /*
     * Прежде `Var Foo = 1; Foo = 2; return Foo;` внутри чужой процедуры
     * показывалось как три использования процедуры Foo. Там это имя значит
     * переменную, и к процедуре отношения не имеет.
     */
    assert.deepStrictEqual(
        counts([
            "Macro Foo(value)",
            "  return value;",
            "End;",
            "",
            "Macro Shadowed()",
            "  Var Foo = 1;",
            "  Foo = 2;",
            "  return Foo;",
            "End;",
            "",
            "Macro Caller()",
            "  return Foo(1);",
            "End;"
        ]),
        [
            "вхождений в файле: 1, процедур: 1",
            "в этом файле не встречается",
            "в этом файле не встречается"
        ],
        "считается только настоящий вызов из Caller"
    );
});

test("параметр, затеняющий процедуру, в счёт не идёт", () => {
    assert.deepStrictEqual(
        counts([
            "Macro Foo(value)",
            "  return value;",
            "End;",
            "",
            "Macro Shadowed(Foo)",
            "  return Foo;",
            "End;"
        ]),
        ["в этом файле не встречается", "в этом файле не встречается"]
    );
});

test("файл без объявлений строк не даёт", () => {
    assert.deepStrictEqual(lenses(["Var moduleLevel = 1;"]), []);
});

if (failed > 0) {
    console.error("\nПройдено: " + passed + "\nОшибок: " + failed);
    process.exitCode = 1;
} else {
    console.log("\nПройдено: " + passed + "\nОшибок: " + failed);
}
