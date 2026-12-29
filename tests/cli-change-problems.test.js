"use strict";

/**
 * «Проверь мои изменения»: changes печатает только новые проблемы.
 *
 * Давние предупреждения изменённого файла не показываются, сдвиг строк
 * после правки не делает старое сообщение новым, а исправленное
 * считается как исчезнувшее.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-change-problems-"));

process.env.RSL_PLUS_INDEX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-change-index-"));

const write = (name, lines) => fs.writeFileSync(path.join(ROOT, name), lines.join("\r\n") + "\r\n");
const git = (...args) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args
], { cwd: ROOT, stdio: "pipe" });
const changes = () => execFileSync(process.execPath, [CLI, "changes", "HEAD", "--context", ROOT], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
});

write("main.mac", [
    "Macro Run()",
    "    var oldUnused = 1;",
    "    var fixedLater = 2;",
    "    return 0;",
    "End;"
]);
git("init", "-q");
git("add", "-A");
git("commit", "-qm", "1");

function testOnlyNew() {
    write("main.mac", [
        "// строка сверху сдвигает всё ниже",
        "Macro Run()",
        "    var oldUnused = 1;",
        "    var fixedLater = 2;",
        "    if (fixedLater",
        "    return 0;",
        "End;"
    ]);

    const out = changes();

    /* fixedLater теперь читается: его «не используется» исчезло. */
    assert.match(out, /^# проверка изменённых файлов: новых ошибок [1-9]\d*, предупреждений 0; исчезло прежних: 1; давние не показаны$/mu);
    assert.match(out, /^main\.mac:5 {2}E /mu);
    assert.doesNotMatch(out, /oldUnused/u);
    console.log("[OK] показаны только новые ошибки, давнее предупреждение — нет");
}

function testFixed() {
    write("main.mac", [
        "Macro Run()",
        "    var oldUnused = 1;",
        "    var fixedLater = 2;",
        "    return fixedLater;",
        "End;"
    ]);

    assert.match(changes(), /новых ошибок 0, предупреждений 0; исчезло прежних: 1;/u);
    console.log("[OK] исправленное предупреждение считается исчезнувшим");
}

function testUnchanged() {
    git("checkout", "--", "main.mac");
    assert.doesNotMatch(changes(), /проверка изменённых/u);
    console.log("[OK] без изменений проверки нет");
}

function testDeletedFile() {
    write("lib.mac", ["Macro Rate(a)", "    return a;", "End;"]);
    write("caller.mac", [
        "Macro Go()", '    ExecMacroFile("lib.mac", "Rate", 1);', "End;"
    ]);
    git("add", "-A");
    git("commit", "-qm", "2");
    fs.rmSync(path.join(ROOT, "lib.mac"));

    assert.match(changes(),
        /lib\.mac {2}\/\/ удалена: macro Rate\(a\)\r?\n {2}остались вызовы без объявления: 1: caller\.mac:2/u);
    git("checkout", "--", "lib.mac");
    console.log("[OK] удалён весь файл: вызовы через ExecMacroFile названы");
}

function testChangedCaller() {
    const heir = name => [
        "Class TBase()", "    Macro Cost(a)", "        return a;", "    End;", "End;",
        "Class (TBase) TChild()", "    Macro " + name + "(a)", "        return 0;",
        "    End;", "End;"
    ];
    const caller = top => [
        "Import kin;", ...top, "Macro Use()", "    Var d:TChild = TChild();",
        "    return d.Cost(1);", "End;"
    ];

    write("kin.mac", heir("Cost"));
    write("user.mac", caller([]));
    git("add", "-A");
    git("commit", "-qm", "3");
    write("kin.mac", heir("Other"));
    write("user.mac", caller(["// зовущий файл", "// тоже изменён"]));

    assert.match(changes(),
        /удалён метод: macro TChild\.Cost\(a\)\r?\n {2}теперь зовут TBase\.Cost из kin\.mac: 1: user\.mac:6/u);
    console.log("[OK] зовущий файл тоже изменён: прежнее место вызова узнано");
}

function testEditedCallLines() {
    const kin = name => [
        "Class TOld()", "    Macro Cost(a)", "        return a;", "    End;", "End;",
        "Class (TOld) TNew()", "    Macro " + name + "(a)", "        return 0;",
        "    End;", "End;"
    ];
    /* Каждый вызов — в своей процедуре; рядом всегда зовут и базовый метод. */
    const user = calls => ["Import kin2;", ...calls.flatMap((call, at) => [
        `Macro Use${at}()`, "    Var d:TNew = TNew();", "    Var r:TOld = TOld();",
        "    r.Cost(7);", ...call.split("\n"), "End;"
    ])];
    const edited = [
        "        return d.Cost(1);", "    return d.Cost(1); // цена",
        "    return d.Cost(2);", "    return d.Cost( 1 );",
        "    return d.\n        Cost(1);",
        /* Объект другой: тот ли это вызов, точно не видно. */
        "    return TNew().Cost(1);"
    ];

    write("kin2.mac", kin("Cost"));
    write("user2.mac", user(edited.map(() => "    return d.Cost(1);")));
    git("add", "-A");
    git("commit", "-qm", "5");
    write("kin2.mac", kin("Other"));

    /* Вызов базового метода правили тоже, но он вёл и ведёт туда же. */
    const now = user(edited).map(line => line.replace("r.Cost(7)", "r.Cost(8)"));
    const line = text => now.findIndex((item, at) => at > 0 && item === text) + 1;

    write("user2.mac", now);

    const answer = changes().replace(/\r/gu, "");
    const places = edited.map(text => "user2.mac:" + line(text.split("\n").pop()));

    assert.ok(answer.includes(
        "удалён метод: macro TNew.Cost(a)\n  теперь зовут TOld.Cost из " +
        "kin2.mac: 5: " + places.slice(0, 5).join(", ") + "\n"
    ), answer);
    assert.ok(answer.includes(
        "kin2.mac: 1: " + places[5] +
        " (звали ли раньше удалённое, точно не видно)"
    ), answer);
    console.log("[OK] строку вызова правили тоже: вызов узнан");
}

function testRenamedNamesakes() {
    const kin = (first, second) => [
        "Class TRoot()", "    Macro Rate(a)", "        return a;", "    End;",
        "End;",
        ...[["TA", first], ["TB", second]].flatMap(([type, name]) => [
            `Class (TRoot) ${type}()`, `    Macro ${name}(a)`,
            "        return 0;", "    End;", "End;"
        ])
    ];
    const user = (a, b) => [
        "Import kin3;", "Macro UseBoth()", `    Var ${a}:TA = TA();`,
        `    Var ${b}:TB = TB();`, `    ${a}.Rate(1);`, `    ${b}.Rate(2);`,
        "End;"
    ];

    write("kin3.mac", kin("Rate", "Rate"));
    write("user3.mac", user("a", "b"));
    git("add", "-A");
    git("commit", "-qm", "6");
    write("kin3.mac", kin("RateA", "RateB"));
    write("user3.mac", user("a2", "b2"));

    const answer = changes().replace(/\r/gu, "");

    /* Чей вызов был чьим, не узнать: сомнение названо у обоих. */
    for (const type of ["TA", "TB"]) {
        assert.ok(answer.includes(
            `удалён метод: macro ${type}.Rate(a)\n  теперь зовут TRoot.Rate ` +
            "из kin3.mac: 2: user3.mac:5, user3.mac:6 " +
            "(звали ли раньше удалённое, точно не видно)"
        ), answer);
    }

    console.log("[OK] одноимённые методы двух классов: вызовы не потеряны");
}

function testNamesakeFolders() {
    fs.mkdirSync(path.join(ROOT, "a"));
    fs.mkdirSync(path.join(ROOT, "b"));
    write("a/part.mac", ["Macro Same(a)", "    return a;", "End;"]);
    write("b/part.mac", ["Macro Same(a)", "    return a;", "End;"]);
    write("runs.mac", [
        "Macro Go()", '    ExecMacroFile("a/part.mac", "Same", 1);',
        '    ExecMacroFile("b/part.mac", "Same", 1);',
        '    ExecMacroFile("part.mac", "Same", 1);', "End;"
    ]);
    git("add", "-A");
    git("commit", "-qm", "4");
    fs.rmSync(path.join(ROOT, "a/part.mac"));

    const answer = changes().replace(/\r/gu, "");

    /* Второй вызов как вёл в b, так и ведёт. */
    assert.match(answer, /удалена: macro Same\(a\)\n {2}остались вызовы без объявления: 1: runs\.mac:2\n {2}ExecMacroFile возьмёт одноимённую из b\/part\.mac: 1: runs\.mac:4 \(звали ли раньше удалённое, точно не видно\)/u);
    assert.doesNotMatch(answer, /runs\.mac:3/u);
    git("checkout", "--", "a/part.mac");
    console.log("[OK] одноимённые файлы в разных каталогах не смешаны");
}

testOnlyNew();
testFixed();
testUnchanged();
testDeletedFile();
testChangedCaller();
testEditedCallLines();
testRenamedNamesakes();
testNamesakeFolders();
