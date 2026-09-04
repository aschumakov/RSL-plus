"use strict";

/**
 * Совпадение путей на настоящих providers.
 *
 * Прежний harness сравнивал внутренние помощники, а расходятся между собой
 * не они, а то, что видит пользователь: Hover, переход, подпись, подсказка.
 * Здесь дёргаются именно они — быстрый путь через общий вход интерактивных
 * ответов, полный через модель.
 *
 * Что недопустимо:
 *
 *   общие имена после точки;
 *   разные члены у разных путей;
 *   окончательный «не найдено» при неполном составе;
 *   Problems говорят «члена нет», пока Hover его показывает.
 *
 * Что допустимо: быстрый путь честно отвечает «нужна модель». Ответ придёт,
 * когда модель достроится, и до тех порт ничего неверного не показано.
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
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { getDefaults } = require("../server/out/defaults");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const {
    resolveRslReference
} = require("../server/out/features/interactiveReferenceResolver");
const {
    createRslInteractiveContext
} = require("../server/out/features/interactiveContext");
const {
    createFastDocumentSnapshot
} = require("../server/out/services/fastDocumentSnapshot");
const {
    buildRslHoverContent
} = require("../server/out/features/hoverFormatter");
const {
    buildRslSignatureHelp
} = require("../server/out/features/signatureHelpProvider");
const { RslTypeEngine } = require("../server/out/analysis/typeEngine");
const {
    collectUnknownVariables
} = require("../server/out/diagnostics/unknownVariableDiagnostics");
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");

let passed = 0;
let failed = 0;
const tests = [];

function test(name, action) {
    tests.push({ name, action });
}

const URI = "file:///d:/parity2/main.mac";
const GLOBALS = ["MakeArray", "MsgBox", "StrLen"];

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
    "  Var rs: RsdRecordset;",
    "  Var cmd: RsdCommand;",
    "  Var obj: THolder;",
    "  rs.MoveNext();",
    "  GetRecordset().MoveNext();",
    "  cmd.Execute().MoveNext();",
    "  obj.Child.Value;",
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
            catalog,
            index,
            module,
            resolver,
            engine: new RslTypeEngine(index, resolver),
            document: TextDocument.create(URI, "rsl", 1, SOURCE)
        };
    }

    return stand;
}

/** Ответ быстрого пути настоящим входом интерактивных ответов. */
async function fastOutcome(marker, memberName) {
    const { index, resolver, document } = await board();
    const offset = SOURCE.indexOf(marker) + marker.indexOf(memberName) + 1;
    /*
     * Контекст собирается так же, как его собирает сервер: модель ему НЕ
     * даётся — это и есть быстрый путь, отвечающий до её готовности.
     */
    const context = createRslInteractiveContext(
        {
            index,
            resolver,
            getFastDocumentSnapshot: item =>
                createFastDocumentSnapshot(item),
            getCurrentModule: () => undefined
        },
        document,
        offset,
        () => false
    );

    return resolveRslReference(context, index, resolver);
}

/** Ответ полного пути: та же позиция, но по модели. */
async function fullAnswer(marker, memberName) {
    const { index, module, resolver, engine } = await board();
    const at = SOURCE.indexOf(marker) + marker.indexOf(memberName);
    const resolved = resolver.resolveAt(URI, module.symbolTree, at);

    return {
        resolved,
        hover: resolved
            ? buildRslHoverContent(index, resolved.uri, resolved.symbol).value
            : "",
        member: engine.resolveMember(URI, at, memberName)
    };
}

const CASES = [
    ["простой получатель", "  rs.MoveNext();", "MoveNext"],
    ["вызов процедуры", "  GetRecordset().MoveNext();", "MoveNext"],
    ["вызов метода", "  cmd.Execute().MoveNext();", "MoveNext"],
    ["поле поля", "  obj.Child.Value;", "Value"]
];

test("быстрый путь никогда не отвечает про постороннее имя", async () => {
    /*
     * Худший исход: на члене цепочки быстрый путь искал имя среди обычных и
     * мог ответить про совсем другое объявление. Теперь он отдаёт такой
     * вопрос модели.
     */
    for (const [label, marker, member] of CASES) {
        const outcome = await fastOutcome(marker, member);

        assert.ok(
            outcome.kind === "resolved" ||
                outcome.kind === "needs-model" ||
                outcome.kind === "blocked",
            label + ": неожиданный ответ " + outcome.kind
        );

        if (outcome.kind === "resolved") {
            assert.strictEqual(
                outcome.reference.origin,
                "member",
                label + ": ответ обязан быть про член, а не про имя"
            );
            assert.strictEqual(
                outcome.reference.name.toLowerCase(),
                member.toLowerCase(),
                label + ": ответ про другое имя"
            );
        }
    }
});

test("полный путь разрешает член во всех четырёх формах", async () => {
    for (const [label, marker, member] of CASES) {
        const answer = await fullAnswer(marker, member);

        assert.ok(
            answer.member,
            label + ": слой типов обязан разрешить член"
        );
        assert.strictEqual(
            answer.member.symbol.name.toLowerCase(),
            member.toLowerCase(),
            label + ": разрешён другой член"
        );
    }
});

test("если ответили оба, это один и тот же член", async () => {
    for (const [label, marker, member] of CASES) {
        const fast = await fastOutcome(marker, member);
        const full = await fullAnswer(marker, member);

        if (fast.kind !== "resolved" || !full.member) {
            continue;
        }

        assert.strictEqual(
            fast.reference.name.toLowerCase(),
            full.member.symbol.name.toLowerCase(),
            label + ": пути разрешили разные члены"
        );
    }
});

test("Hover и подпись не показывают постороннего", async () => {
    const { index, module, resolver } = await board();

    for (const [label, marker, member] of CASES) {
        const at = SOURCE.indexOf(marker) + marker.indexOf(member);
        const resolved = resolver.resolveAt(URI, module.symbolTree, at);

        if (!resolved) {
            continue;
        }

        const hover = buildRslHoverContent(
            index,
            resolved.uri,
            resolved.symbol
        ).value;

        for (const name of GLOBALS) {
            assert.ok(
                !hover.includes(name),
                label + ": Hover показал «" + name + "»: " + hover
            );
        }

        /* Подпись на том же месте — про тот же член. */
        const help = buildRslSignatureHelp(
            module,
            resolver,
            SOURCE.indexOf(marker) + marker.indexOf(member) + member.length + 1
        );

        if (help && help.signatures.length > 0) {
            assert.ok(
                help.signatures[0].label
                    .toLowerCase()
                    .includes(member.toLowerCase()),
                label + ": подпись про другое: " + help.signatures[0].label
            );
        }
    }
});

test("Problems и Hover не спорят про существование члена", async () => {
    /*
     * Главный инвариант выпуска в самой прямой форме: если проверка молчит,
     * значит член либо есть, либо недоказуемо отсутствует — и в обоих
     * случаях Hover не обязан говорить «нет такого». А если проверка
     * ругается, Hover не должен этот член показывать.
     */
    const { module, resolver, engine } = await board();
    const reported = new Set(
        collectUnknownVariables(module, resolver, {
            mode: "safe",
            checkMembers: true
        })
            .filter(item => item.kind === "member")
            .map(item => item.name.toLowerCase())
    );

    assert.deepStrictEqual(
        [...reported],
        [],
        "в этом файле все члены настоящие, жалоб быть не должно"
    );

    for (const [label, marker, member] of CASES) {
        const at = SOURCE.indexOf(marker) + marker.indexOf(member);

        assert.ok(
            engine.resolveMember(URI, at, member),
            label + ": член виден слою типов — значит и Hover его покажет"
        );
    }
});

test("описка: проверка ругается, а член нигде не показывается", async () => {
    const { catalog } = await board();
    const uri = "file:///d:/parity2/typo.mac";
    const source = [
        "Import rsd;",
        "Macro T()",
        "  Var cmd: RsdCommand;",
        "  cmd.Execute().MoooveNext();",
        "End;",
        ""
    ].join("\n");
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([uri]);

    const module = index.updateOpenModule(uri, source, 1);
    const resolver = new RslScopeResolver(index, getDefaults(), catalog);
    const engine = new RslTypeEngine(index, resolver);
    const at = source.indexOf("MoooveNext");
    const reported = collectUnknownVariables(module, resolver, {
        mode: "safe",
        checkMembers: true
    })
        .filter(item => item.kind === "member")
        .map(item => item.name);

    assert.deepStrictEqual(reported, ["MoooveNext"]);
    assert.strictEqual(
        engine.resolveMember(uri, at, "MoooveNext"),
        undefined,
        "того, на что ругается проверка, слой типов показывать не должен"
    );
});

(async () => {
    for (const item of tests) {
        try {
            await item.action();
            passed++;
            console.log("[OK] " + item.name);
        } catch (error) {
            failed++;
            console.error("[FAIL] " + item.name);
            console.error(error);
        }
    }

    console.log(
        failed === 0
            ? "\nПройдено: " + passed
            : "\nПройдено: " + passed + ", провалено: " + failed
    );

    if (failed > 0) {
        process.exitCode = 1;
    }
})();
