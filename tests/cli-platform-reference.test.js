"use strict";

/**
 * Справка по платформе в `def` и rsl_find.
 *
 * Имена стандартной библиотеки и модулей поставки в проекте не объявлены,
 * и прежде на них был ответ «не найдено». Теперь — подпись, описание,
 * члены класса и Import, без которого имя не видно.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-platform-"));

process.env.RSL_PLUS_INDEX_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-platform-index-"));
fs.writeFileSync(path.join(ROOT, "main.mac"), "Macro SubStrEx(s)\r\n    return SubStr(s, 1);\r\nEnd;\r\n");

const def = name => execFileSync(process.execPath, [CLI, "def", name, "--context", ROOT], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
});

function testStandard() {
    const out = def("substr");

    assert.match(out, /^# substr: в проекте не объявлено — имя платформы, справка ниже;/mu);
    assert.match(out, /^# встроенное в RSL, Import не нужен: процедура SubStr$/mu);
    assert.match(out, /^SubStr \(string, integer1 \[, integer2\]\): String — /mu);

    const member = def("TBFile.AddFilter");

    assert.match(member, /^# встроенное в RSL, Import не нужен: класс TBFile$/mu);
    assert.match(member, /^ {2}AddFilter\(cond: String\): Bool — /mu);
    assert.doesNotMatch(member, /DropFilter/u);
    console.log("[OK] стандартная библиотека: процедура и член класса");
}

function testModule() {
    const out = def("RsdRecordset");

    assert.match(out, /^# модуль платформы rsd \(нужен Import rsd\): класс RsdRecordset$/mu);
    assert.match(out, /^ {2}MoveNext\(\): Bool — /mu);
    assert.match(def("RsdRecordset.MoveNext"), /^ {2}MoveNext\(\): Bool — [^\n]*\n?$/mu);
    assert.match(def("RsdRecordset.NoSuchMember"), /члена NoSuchMember в справке нет/u);
    console.log("[OK] модуль поставки: класс с членами и Import");
}

function testProjectFirst() {
    const out = def("SubStrEx");

    assert.match(out, /^# SubStrEx: объявлений 1;/mu);
    assert.doesNotMatch(out, /платформ/u);
    assert.match(def("nosuchname"), /^# nosuchname: не найдено;/mu);
    console.log("[OK] имя проекта — без справки, незнакомое — «не найдено»");
}

testStandard();
testModule();
testProjectFirst();
