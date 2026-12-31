"use strict";

/**
 * Быстрый и полный пути обязаны видеть одну картину.
 *
 * Подсказка отвечает дважды: из компактного индекса версии, пока полная
 * модель считается, и из модели, когда она готова. Пользователь этой разницы
 * знать не должен, и одно различие между ними недопустимо категорически:
 *
 *     недопустимо   fast -> MakeArray, заготовки, глобальные процедуры
 *                   full -> MoveNext
 *
 * То есть после точки один путь показывает общие имена, а другой члены. Это
 * не «менее точный ответ», а неверный: таких имён в этой позиции не бывает.
 *
 * Допустимо другое:
 *
 *     допустимо     fast -> MoveNext...        full -> MoveNext...
 *     допустимо     fast -> пусто (member-only) full -> MoveNext...
 *
 * Второе — честное «пока не знаю»: ответ помечается приблизительным и
 * спрашивается заново, когда модель готова.
 *
 * И вторая половина: если оба пути разрешили символ, это обязан быть один и
 * тот же символ. Разные ответы на один вопрос хуже отсутствия ответа.
 * Быстрый путь проверяется настоящим входом интерактивных ответов, полный —
 * моделью, Hover и подписью.
 */

const assert = require("assert");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { getDefaults } = require("../server/out/defaults");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const {
    buildRslFastMemberCompletions
} = require("../server/out/features/completion/fastCompletionProvider");
const {
    getFastCompletionIndex
} = require("../server/out/analysis/fastCompletionIndex");
const {
    collectRslClassMembers
} = require("../server/out/analysis/fastClassChain");
const { RslTypeEngine } = require("../server/out/analysis/typeEngine");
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
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const { plan: test, runPlanned } = require("./helpers/suite");

const URI = "file:///d:/parity/main.mac";

/**
 * Имена, которых после точки не бывает ни при каком незнании.
 *
 * Встроенная процедура, заготовка и глобальное имя — то самое, что
 * показывалось вместо членов.
 */
const GLOBALS = ["MakeArray", "MsgBox", "StrLen", "Macro", "If"];

let catalog;

async function platform() {
    if (!catalog) {
        catalog = new PlatformModuleCatalog({ log: () => undefined });
        await catalog.ensureModules(["rsd"]);
    }

    return catalog;
}

/** Оба ответа на одну позицию: быстрый и полный. */
async function bothPaths(source, marker) {
    const known = await platform();
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([URI]);

    const module = index.updateOpenModule(URI, source, 1);
    const resolver = new RslScopeResolver(index, getDefaults(), known);
    const offset = source.indexOf(marker) + marker.length;
    const snapshot = {
        uri: URI,
        version: 1,
        text: source,
        lex: module.lex
    };
    const fastIndex = getFastCompletionIndex(snapshot);
    const fast = buildRslFastMemberCompletions(
        snapshot,
        offset,
        className => collectRslClassMembers(className, {
            resolver,
            uri: URI,
            imports: module.imports,
            fastIndex,
            offset
        }),
        fastIndex
    );
    const full = resolver.getCompletions(URI, module.symbolTree, offset);

    return {
        index,
        module,
        resolver,
        offset,
        fast,
        fastLabels: fast.kind === "resolved-members"
            ? fast.items.map(item => String(item.label))
            : [],
        fullLabels: full.map(item => String(item.label))
    };
}

function hasGlobals(labels) {
    return GLOBALS.filter(name =>
        labels.some(label => label.toLowerCase() === name.toLowerCase()));
}

test("после точки ни один путь не показывает общих имён", async () => {
    /*
     * Перебираются все состояния незнания разом: известный класс, класс без
     * типа, необъявленное имя. Общих имён не должно быть ни в одном.
     */
    const cases = [
        ["известный класс", [
            "Import rsd;",
            "Macro T()",
            "  Var rs: RsdRecordset;",
            "  rs.m"
        ].join("\n"), "  rs.m"],
        ["неизвестный класс", [
            "Macro T()",
            "  Var q: НетТакогоКласса;",
            "  q.m"
        ].join("\n"), "  q.m"],
        ["необъявленное имя", [
            "Macro T()",
            "  unknownThing.m"
        ].join("\n"), "  unknownThing.m"],
        ["нетипизированный параметр", [
            "Macro T(param)",
            "  param.m"
        ].join("\n"), "  param.m"],
        /* Перед точкой скобка: получателя «не нашли» — и шёл общий список. */
        ["вызов процедуры", [
            "Import rsd;",
            "Macro GetRecordset(): RsdRecordset",
            "End;",
            "Macro T()",
            "  GetRecordset()."
        ].join("\n"), "  GetRecordset()."],
        ["вызов метода", [
            "Import rsd;",
            "Macro T()",
            "  Var cmd: RsdCommand;",
            "  cmd.Execute()."
        ].join("\n"), "  cmd.Execute()."],
        ["поле поля", [
            "Class TChild",
            "  Var Value;",
            "End;",
            "Class THolder",
            "  Var Child: TChild;",
            "End;",
            "Macro T()",
            "  Var obj: THolder;",
            "  obj.Child."
        ].join("\n"), "  obj.Child."]
    ];

    for (const [label, source, marker] of cases) {
        const answer = await bothPaths(source, marker);

        assert.deepStrictEqual(
            hasGlobals(answer.fastLabels),
            [],
            label + ": быстрый путь показал общие имена: " +
                answer.fastLabels.slice(0, 8).join(", ")
        );
        assert.deepStrictEqual(
            hasGlobals(answer.fullLabels),
            [],
            label + ": полный путь показал общие имена: " +
                answer.fullLabels.slice(0, 8).join(", ")
        );
    }
});

test("неизвестный тип: пустой member-only, а не общий список", async () => {
    const answer = await bothPaths(
        [
            "Macro T()",
            "  Var q: НетТакогоКласса;",
            "  q.m"
        ].join("\n"),
        "  q.m"
    );

    assert.strictEqual(
        answer.fast.kind,
        "unresolved-member-access",
        "быстрый путь обязан честно сказать «пока не знаю»"
    );
    assert.deepStrictEqual(
        answer.fullLabels,
        [],
        "полный путь тоже ничего не предлагает"
    );
});

test("известный класс: состав у обоих путей один и тот же", async () => {
    /*
     * Не просто «оба непусты»: состав обязан совпасть по именам. Разные
     * наборы означали бы, что у путей разные представления о классе.
     */
    const answer = await bothPaths(
        [
            "Import rsd;",
            "Macro T()",
            "  Var rs: RsdRecordset;",
            "  rs."
        ].join("\n"),
        "  rs."
    );
    const fast = [...answer.fastLabels].map(item => item.toLowerCase()).sort();
    const full = [...answer.fullLabels].map(item => item.toLowerCase()).sort();

    assert.ok(full.includes("movenext"), full.slice(0, 8).join(", "));
    assert.deepStrictEqual(
        fast,
        full,
        "составы разошлись: только у быстрого " +
            fast.filter(item => !full.includes(item)).join(", ") +
            "; только у полного " +
            full.filter(item => !fast.includes(item)).join(", ")
    );
});

test("тождество символа: все пути ведут к одному члену", async () => {
    /*
     * Быстрый путь на члене цепочки искал имя среди обычных и мог ответить про
     * совсем другое объявление. Теперь такой вопрос он отдаёт модели, а
     * простой получатель обязан узнать сам.
     */
    const source = [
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
    const { index, module, resolver } = await bothPaths(source, "  rs.MoveNext");
    const engine = new RslTypeEngine(index, resolver);
    const document = TextDocument.create(URI, "rsl", 1, source);

    for (const [marker, member, fastKind, type] of [
        ["  rs.MoveNext", "MoveNext", "resolved", "RsdRecordset"],
        ["  GetRecordset().MoveNext", "MoveNext", "needs-model", "RsdRecordset"],
        ["  cmd.Execute().MoveNext", "MoveNext", "needs-model", "RsdRecordset"],
        ["  obj.Child.Value", "Value", "needs-model", "TChild"]
    ]) {
        const at = source.indexOf(marker) + marker.length - member.length;
        /* Место в последнем слове получателя; у цепочки там скобка. */
        const receiver = fastKind === "resolved" ? at - 2 : at;
        const viaEngine = engine.resolveMember(URI, receiver, member);
        const viaResolver = resolver.resolveAt(URI, module.symbolTree, at);
        /* Модель контексту НЕ даётся: это и есть путь до её готовности. */
        const fast = resolveRslReference(createRslInteractiveContext(
            {
                index,
                resolver,
                getFastDocumentSnapshot: createFastDocumentSnapshot,
                getCurrentModule: () => undefined
            },
            document,
            at + 1,
            () => false
        ), index, resolver);

        assert.strictEqual(viaEngine?.symbol.name, member, marker);
        assert.strictEqual(viaResolver?.symbol.name, member, marker);
        assert.strictEqual(viaResolver.symbol.id, viaEngine.symbol.id, marker);
        assert.strictEqual(
            engine.resolveReceiverType(URI, at).name, type, marker
        );
        assert.strictEqual(fast.kind, fastKind, marker);

        if (fast.kind === "resolved") {
            assert.strictEqual(fast.reference.origin, "member", marker);
            assert.strictEqual(fast.reference.name, member, marker);

            /* Тот же метод, названный строкой: R2M(rs, "MoveNext"). */
            const byName = resolver.resolveMemberReference(
                URI, module.symbolTree, receiver, member
            );

            assert.strictEqual(byName?.symbol.id, viaEngine.symbol.id, marker);
            assert.strictEqual(byName.uri, viaEngine.uri, marker);
        }

        assert.ok(
            buildRslHoverContent(index, viaResolver.uri, viaResolver.symbol)
                .value.includes(member + (member === "Value" ? ":" : "(")),
            marker
        );

        /* Подпись на том же месте — про тот же член; у поля её нет. */
        const help = buildRslSignatureHelp(
            module, resolver, at + member.length + 1
        );

        assert.strictEqual(
            help?.signatures[0].label.startsWith("MoveNext("),
            member === "MoveNext" ? true : undefined,
            marker
        );
    }
});

void runPlanned();
