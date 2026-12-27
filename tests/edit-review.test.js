"use strict";

/**
 * Ответ rsl_edit: что сломала правка, а не что было в файле раньше.
 *
 * Агент исправляет то, что видит. Поэтому новые предупреждения показаны, как и
 * ошибки, давние — нет, забытое с прошлой правки остаётся в ответе, а смена
 * параметров называет чужие вызовы.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { plan: test, runPlanned } = require("./helpers/suite");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-edit-review-"));

process.env.RSL_PLUS_INDEX_DIR =
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-edit-review-index-"));

const { RslMcpTools } = require("../server/out/cli/mcpTools");

const at = name => path.join(ROOT, name);
const write = (name, lines) =>
    fs.writeFileSync(at(name), lines.join("\r\n") + "\r\n");

write("base.mac", [
    "Macro Helper(a, b)", "    return a + b;", "End;",
    "Macro Rest(a)", "    return a;", "End;"
]);
write("main.mac", [
    "Import base;",
    "Macro Run()",
    "    var oldUnused = 1;",
    "    FromHost();",
    "    return Helper(1, 2) + Rest(3);",
    "End;"
]);

let tools = new RslMcpTools(ROOT);
const edit = (file, old, next) => tools.call("rsl_edit", { file, old, new: next });

test("новое предупреждение показано, давнее — нет", async () => {
    const answer = await edit(
        "main.mac", "    FromHost();", "    var fresh = 1;\n    FromHost();"
    );

    assert.match(answer, /# после ваших правок: новых ошибок 0, предупреждений 1;/u);
    assert.match(answer, /main\.mac:4 {2}W unused-declaration — .*fresh/u);
    assert.doesNotMatch(answer, /oldUnused.*не используется/u);
    /* FromHost неизвестно и раньше: его даёт запускающая программа. */
    assert.doesNotMatch(answer, /не найдены объявления/u);
});

test("забытое с прошлой правки остаётся, исправленное уходит", async () => {
    const again = await edit("main.mac", "Rest(3)", "Rest(4)");

    assert.match(again, /предупреждений 1;[^]*fresh/u);
    assert.match(
        await edit("main.mac", "    var fresh = 1;\n", ""),
        /новых ошибок 0, предупреждений 0;/u
    );
});

test("файл изменили мимо rsl_edit: сравнение начинается заново", async () => {
    write("other.mac", ["Macro A()", "    return 1;", "End;"]);
    await edit("other.mac", "return 1;", "return 2;");
    write("other.mac", ["Macro A()", "    var theirs;", "    return 2;", "End;"]);

    const answer = await edit("other.mac", "return 2;", "return 3;");

    assert.match(answer, /предупреждений 0;/u);
});

test("имя, ставшее неизвестным, названо: опечатка и удалённое объявление", async () => {
    write("names.mac", [
        "Macro B()", "    var total = 1;", "    return total;", "End;"
    ]);

    const typo = await edit("names.mac", "return total;", "return totl;");

    assert.match(typo, /names\.mac {2}\/\/ не найдены объявления новых имён: totl \(3\) —/u);
    await edit("names.mac", "return totl;", "return total;");
    assert.match(
        await edit("names.mac", "    var total = 1;\n", ""),
        /новых имён: total \(2\)/u
    );
});

test("проект выключил проверку имён: строки о них нет", async () => {
    write("quiet.mac", ["Macro C()", "    return 1;", "End;"]);
    fs.writeFileSync(at("rsl-plus.json"),
        JSON.stringify({ diagnostics: { unknownVariables: "off" } }));

    try {
        assert.doesNotMatch(
            await edit("quiet.mac", "return 1;", "return nobody;"), /nobody \(/u
        );
    } finally {
        fs.rmSync(at("rsl-plus.json"));
    }
});

test("смена параметров и удаление называют чужие вызовы", async () => {
    const params = await edit("base.mac", "Helper(a, b)", "Helper(a, b, c)");

    assert.match(params, /macro Helper\(a, b, c\) {2}\/\/ было: macro Helper\(a, b\)/u);
    assert.match(params, /передают параметров: 2 — мест 1/u);
    assert.match(params, /main\.mac:5 {2}Run \(аргументов 2\)/u);

    /* Тело чужих вызовов не ломает. */
    const body = await edit("base.mac", "return a + b;", "return a + b + c;");

    assert.doesNotMatch(body, /зовут|было:/u);

    const removed = await tools.call("rsl_edit", {
        file: "base.mac", macro: "Rest", new: "Macro Rest2(a)\n    return a;\nEnd;"
    });

    assert.match(removed, /удалена: macro Rest\(a\)\n {2}остались вызовы без объявления: 1: main\.mac:5/u);
});

test("такое же предупреждение в другой процедуре — новое", async () => {
    write("twins.mac", [
        "Macro First()", "    var spare;", "    return 1;", "End;",
        "Macro Second()", "    return 2;", "End;"
    ]);

    const moved = await tools.call("rsl_edit", {
        file: "twins.mac",
        old: "    var spare;\n    return 1;\nEnd;\nMacro Second()\n",
        new: "    return 1;\nEnd;\nMacro Second()\n    var spare;\n"
    });

    assert.match(moved, /предупреждений 1; исчезло прежних: 1;[^]*twins\.mac:5 {2}W unused-declaration/u);

    /* Переименованная процедура приносит свои предупреждения с собой. */
    write("renamed.mac", ["Macro Old()", "    var spare;", "    return 1;", "End;"]);
    assert.match(
        await edit("renamed.mac", "Macro Old()", "Macro Renamed()"),
        /предупреждений 0;/u
    );
});

test("вызовы, молча доставшиеся одноимённой процедуре, названы", async () => {
    write("near.mac", ["Macro Rate(a)", "    return a;", "End;"]);
    write("far.mac", ["Macro Rate(a)", "    return a * 2;", "End;"]);
    write("bank.mac", [
        "Import far, near;", "Macro Pay()", "    return Rate(1);", "End;"
    ]);

    const names = ["near.mac", "far.mac"];
    const nearest = (await Promise.all(names.map(file =>
        tools.call("rsl_usages", { name: "Rate", declared_in: file }))))
        .findIndex(answer => /bank\.mac/u.test(answer));
    const [used, other] = nearest === 0 ? names : names.reverse();
    const moved = "  теперь зовут одноимённую из " + other + ": 1: bank.mac:3";

    const hidden = await edit(used, "Macro Rate(a)", "Private Macro Rate(a)");

    assert.ok(hidden.includes(
        used + "  // закрыта от других файлов: macro Rate(a)\n" + moved
    ), hidden);

    /* Вернули: вызов снова здесь, и об одноимённой сказано. */
    const opened = await edit(used, "Private Macro Rate(a)", "Macro Rate(a)");

    assert.match(opened, /зовут: мест 1/u);
    assert.ok(opened.includes("одноимённые есть и в " + other), opened);

    const removed = await tools.call("rsl_edit", {
        file: used, macro: "Rate", new: "Macro Other(a)\n    return a;\nEnd;"
    });

    assert.ok(removed.includes(
        used + "  // удалена: macro Rate(a)\n" + moved
    ), removed);

    /* И то же с новой процедурой: она забирает вызов себе. */
    assert.match(
        await edit(used, "Macro Other(a)", "Macro Rate(a)"),
        /macro Rate\(a\) {2}\/\/ новая\n {2}одноимённые есть и в [^]*bank\.mac:3/u
    );
});

test("закрытую процедуру, которую звали, видно: вызовы без объявления", async () => {
    write("shop.mac", ["Macro Sell(a)", "    return a;", "End;"]);
    write("shopper.mac", [
        "Import shop;", "Macro Go()", "    return Sell(1);", "End;"
    ]);

    assert.match(
        await edit("shop.mac", "Macro Sell(a)", "Private Macro Sell(a)"),
        /закрыта от других файлов: macro Sell\(a\)\n {2}остались вызовы без объявления: 1: shopper\.mac:3/u
    );
});

test("вызов через ExecMacroFile удалённой процедуры виден", async () => {
    write("lib.mac", ["Macro Fee(a)", "    return a;", "End;"]);
    write("spare.mac", ["Macro Fee(a)", "    return a;", "End;"]);
    write("starter.mac", [
        "Macro Start()", '    ExecMacroFile("lib.mac", "Fee", 1);', "End;"
    ]);

    /* Закрытую ExecMacroFile запускает и дальше. */
    assert.doesNotMatch(
        await edit("lib.mac", "Macro Fee(a)", "Private Macro Fee(a)"), /starter/u
    );
    await edit("lib.mac", "Private Macro Fee(a)", "Macro Fee(a)");

    assert.match(
        await edit("lib.mac", "Macro Fee(a)", "Macro Other2(a)"),
        /удалена: macro Fee\(a\)\n {2}остались вызовы без объявления: 1: starter\.mac:2/u
    );

    /* Файл по-прежнему видит Fee, но уже чужую. */
    await edit("lib.mac", "Macro Other2(a)", "Import spare;\nMacro Fee(a)");
    assert.match(
        await edit("lib.mac", "Macro Fee(a)", "Macro Other2(a)"),
        /возьмёт одноимённую из Import этого файла: 1: starter\.mac:2/u
    );
});

test("удалённый и закрытый метод: названы обращения, оставшиеся ничьими", async () => {
    write("box.mac", [
        "Class TBox()", "    Macro Weigh()", "        return 1;", "    End;",
        "End;", "Class TBag()", "    Macro Weigh()", "        return 2;",
        "    End;", "End;"
    ]);
    write("boxes.mac", [
        "Import box;", "Macro Use(any)", "    var box = TBox(), bag = TBag();",
        "    box.Weigh();", "    bag.Weigh();", "    any.Weigh();", "End;"
    ]);

    const rename = (from, to) => tools.call("rsl_edit", {
        file: "box.mac",
        old: "Class TBox()\n    " + from, new: "Class TBox()\n    " + to
    });

    assert.match(
        await rename("Macro Weigh()", "Private Macro Weigh()"),
        /закрыт метод: [^\n]*Weigh\(\)\n[^\n]*\.Weigh[^\n]*: 2: boxes\.mac:4, boxes\.mac:6/iu
    );
    assert.match(
        await rename("Private Macro Weigh()", "Macro Mass()"),
        /удалён метод: [^\n]*Weigh\(\)\n[^\n]*: 2: boxes\.mac:4, boxes\.mac:6/iu
    );
});

test("длинный ответ на правку не предлагает повторить её", async () => {
    write("long.mac", [
        "Macro Wide()", "    return \"" + "x".repeat(20000) + "\";", "End;"
    ]);

    const answer = await edit("long.mac", "Macro Wide()", "Macro Wide2()");

    assert.match(answer, /правка сделана — не повторяйте её/u);
    assert.doesNotMatch(answer, /page/u);
    await assert.rejects(
        tools.call("rsl_edit", {
            file: "long.mac", old: "Macro Wide2()", new: "Macro Wide3()", page: 2
        }),
        /нет page[^]*Файл не изменён/u
    );
    assert.match(fs.readFileSync(at("long.mac"), "latin1"), /Wide2/u);
});

test("давнее «не используется» в изменённом заголовке — не новое", async () => {
    write("head.mac", ["Macro F(oldParam)", "    return 1;", "End;"]);

    const answer = await edit("head.mac", "F(oldParam)", "F(oldParam, extra)");

    assert.match(answer, /предупреждений 1;[^]*extra/u);
    assert.doesNotMatch(answer, /unused-declaration — .*oldParam/u);
});

test("после ошибки разбора следствия не перечислены", async () => {
    write("broken.mac", ["Macro D(x)", "    return x;", "End;"]);

    const answer = await edit("broken.mac", "return x;", "return (x;\n    unknownHere();");

    assert.match(answer, /broken\.mac:2 {2}E missing-closing-bracket — /u);
    assert.doesNotMatch(answer, /не найдены объявления/u);
});

test("сбой проверки — не отказ: файл уже записан", async () => {
    write("safe.mac", ["Macro E()", "    return 1;", "End;"]);
    tools = new RslMcpTools(ROOT);
    tools.session.freshCatalog = () => Promise.reject(new Error("индекс занят"));

    const answer = await edit("safe.mac", "return 1;", "return 2;");

    assert.match(answer, /заменено 1[^]*файл записан, но проверка не выполнена: индекс занят/u);
    assert.match(fs.readFileSync(at("safe.mac"), "latin1"), /return 2;/u);
});

runPlanned();
