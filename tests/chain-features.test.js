"use strict";

/**
 * Цепочки обращений в настоящих features.
 *
 * Типизировать цепочку слой типов умел, а сами features по-прежнему искали
 * идентификатор непосредственно перед точкой. Следствий было два, и оба
 * плохие.
 *
 * Первое: `GetRecordset().` и `cmd.Execute().` не считались обращением к
 * члену вовсе — и после точки показывался ОБЩИЙ список имён. Это прямое
 * нарушение правила «globals после точки — никогда», и нарушали его оба пути.
 *
 * Второе: `cmd.Execute().MoooveNext()` не проверялся: получателя не нашли,
 * значит и состав не спросили.
 *
 * Здесь — тип получателя цепочки, её границы при наборе и проверка описок.
 * Общие имена после точки, в том числе после цепочки, — в fast-full-parity.
 */

const assert = require("assert");
const { lexRsl, syntaxTokens } = require("../server/out/parsing/lexer");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { getDefaults } = require("../server/out/defaults");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const { RslTypeEngine } = require("../server/out/analysis/typeEngine");
const {
    getRslMemberSet,
    rslMemberSetCompletions
} = require("../server/out/analysis/memberSet");
const {
    readRslAccessChain,
    findRslChainDot
} = require("../server/out/analysis/accessChain");
const {
    collectUnknownVariables
} = require("../server/out/diagnostics/unknownVariableDiagnostics");
const { plan: test, runPlanned } = require("./helpers/suite");

const URI = "file:///d:/chainfeat/main.mac";

const SOURCE = [
    "Import rsd;",
    "Class TChild",
    "  Var Value: TStream;",
    "End;",
    "Class THolder",
    "  Var Child: TChild;",
    "End;",
    "Macro GetRecordset(): RsdRecordset",
    "End;",
    "Macro T()",
    "  Var cmd: RsdCommand;",
    "  Var obj: THolder;",
    "  GetRecordset().",
    "  cmd.Execute().",
    "  obj.Child.",
    "End;",
    ""
].join("\n");

let stand;

async function board() {
    if (!stand) {
        const catalog = new PlatformModuleCatalog({ log: () => undefined });

        await catalog.ensureModules(["rsd"]);

        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([URI]);

        const module = index.updateOpenModule(URI, SOURCE, 1);
        const resolver = new RslScopeResolver(index, getDefaults(), catalog);

        stand = {
            module,
            engine: new RslTypeEngine(index, resolver)
        };
    }

    return stand;
}

/** Тип получателя и его состав в позиции сразу за написанной цепочкой. */
async function afterChain(marker) {
    const { engine } = await board();
    const offset = SOURCE.indexOf(marker) + marker.length;
    const type = engine.resolveReceiverType(URI, offset, true);
    const options = engine.memberOptions(URI, offset);
    const set = type.kind === "class"
        ? getRslMemberSet(type.name, options)
        : undefined;

    return {
        type,
        chained: set && set.resolved
            ? rslMemberSetCompletions(set, options).map(item =>
                String(item.label))
            : []
    };
}

const CHAINS = [
    ["GetRecordset().", "RsdRecordset"],
    ["cmd.Execute().", "RsdRecordset"],
    ["obj.Child.", "TChild"]
];

test("тип получателя цепочки определяется", async () => {
    for (const [marker, expected] of CHAINS) {
        const answer = await afterChain(marker);

        assert.strictEqual(
            answer.type.name,
            expected,
            marker + ": ожидался " + expected + ", получен «" +
                (answer.type.name || answer.type.kind) + "»"
        );
        assert.ok(
            answer.chained.length > 0,
            marker + ": состав обязан быть непустым"
        );
    }
});

test("при наборе цепочка не переходит через перевод строки", async () => {
    /*
     * Незаконченное `obj.` в конце строки — обычное состояние при наборе, и
     * предыдущая строка к этому обращению отношения не имеет. Без правила
     * цепочка склеивалась и приводила к чужому классу: `obj.Child.` после",
     * строки `cmd.Execute().` давала звенья cmd, Execute(), obj, Child.
     */
    const { module } = await board();
    const offset = SOURCE.indexOf("obj.Child.") + "obj.Child.".length;
    const dot = findRslChainDot(module.syntax.tokens, offset);

    assert.ok(dot >= 0);
    assert.deepStrictEqual(
        readRslAccessChain(module.syntax.tokens, dot, true)
            .map(item => item.name),
        ["obj", "Child"],
        "звенья обязаны быть только из своей строки"
    );

    /* Всем остальным нужно то, что написано: в RSL это одно обращение. */
    const { tokens } = lexRsl("(box. // откуда\n  Get()).\n  Old.\n  Value");

    assert.deepStrictEqual(
        readRslAccessChain(syntaxTokens(tokens), syntaxTokens(tokens).length - 2)
            .map(item => item.name),
        ["box", "Get", "Old"]
    );
});

test("описка в члене по цепочке находится", async () => {
    const catalog = new PlatformModuleCatalog({ log: () => undefined });

    await catalog.ensureModules(["rsd"]);

    const cases = [
        [
            "цепочка через метод",
            [
                "Import rsd;",
                "Macro T()",
                "  Var cmd: RsdCommand;",
                "  cmd.Execute().MoooveNext();",
                "End;",
                ""
            ].join("\n"),
            ["MoooveNext"]
        ],
        [
            "цепочка через процедуру",
            [
                "Import rsd;",
                "Macro Get(): RsdRecordset",
                "End;",
                "Macro T()",
                "  Get().MoooveNext();",
                "End;",
                ""
            ].join("\n"),
            ["MoooveNext"]
        ],
        [
            "верный член по цепочке",
            [
                "Import rsd;",
                "Macro T()",
                "  Var cmd: RsdCommand;",
                "  cmd.Execute().MoveNext();",
                "End;",
                ""
            ].join("\n"),
            []
        ]
    ];

    for (const [label, source, expected] of cases) {
        const uri = "file:///d:/chainfeat/" + label.replace(/\s/gu, "-") +
            ".mac";
        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([uri]);

        const module = index.updateOpenModule(uri, source, 1);
        const resolver = new RslScopeResolver(index, getDefaults(), catalog);
        const found = collectUnknownVariables(module, resolver, {
            mode: "safe",
            checkMembers: true
        })
            .filter(item => item.kind === "member")
            .map(item => item.name);

        assert.deepStrictEqual(found, expected, label);

        /* На что ругается проверка, того не видит и слой типов — и наоборот. */
        const member = expected[0] || "MoveNext";

        assert.strictEqual(
            !!new RslTypeEngine(index, resolver)
                .resolveMember(uri, source.indexOf(member), member),
            expected.length === 0,
            label
        );
    }
});

void runPlanned();
