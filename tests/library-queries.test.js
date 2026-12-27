"use strict";

/**
 * Функции базовой поставки в ответах команд и инструментов Claude.
 *
 * Проект зовёт их наравне со своими, а поиск знал только файлы проекта:
 * на функцию поставки отвечал «не найдено», на вопрос о её вызовах —
 * «объявление не найдено», а с файлом поставки в visible_from падал.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { RslMcpTools } = require("../server/out/cli/mcpTools");

const CLI = path.join(__dirname, "..", "bin", "rsl-plus.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-lib-project-"));
const LIBRARY = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-lib-delivery-"));

process.env.RSL_PLUS_INDEX_DIR =
    fs.mkdtempSync(path.join(os.tmpdir(), "rsl-lib-index-"));

function write(root, name, lines) {
    const file = path.join(root, name);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, lines.join("\r\n") + "\r\n");
}

write(LIBRARY, "Core/total.mac", ["import ora_lib, shared;", "Macro Total()", "End;"]);
write(LIBRARY, "Core/ora_lib.mac", [
    "Macro OraCommand(query: string)",
    "    return query;",
    "End;",
    "Private Macro OraHidden()",
    "End;",
    "Macro Twice(x)",
    "End;",
    "Class ActiveX(name)",
    "End;"
]);
write(LIBRARY, "Other/lonely.mac", ["Macro LonelyMacro(a, b)", "End;"]);
write(ROOT, "rsl-plus.json", [
    JSON.stringify({ imports: { libraryPaths: [LIBRARY] } })
]);
/* main.mac видит OraCommand только по цепочке: total -> ora_lib. */
write(ROOT, "main.mac", [
    "import total;",
    "Macro Main()",
    "    OraCommand(\"a\");",
    "    OraCommand(\"b\");",
    "    SharedMacro();",
    "End;"
]);
/* Модуль проекта, который подключает только поставка. */
write(ROOT, "shared.mac", ["Macro SharedMacro()", "End;"]);
write(ROOT, "copy.mac", ["Macro Twice(x)", "End;"]);

function run(command, ...args) {
    const { status, stdout, stderr } = spawnSync(
        process.execPath, [CLI, command, ...args, "--context", ROOT],
        { encoding: "utf8" }
    );

    return { status, stdout, stderr };
}

async function main() {
    const chained = run("def", "OraCommand").stdout;

    assert.match(chained, /объявлений 1;.*модулей библиотек 2/u);
    assert.match(chained, /ora_lib\.mac:1 .*\(библиотека\)/u);
    assert.match(run("def", "OraHidden").stdout, /не найдено/u,
        "приватное из поставки не вызвать");
    console.log("[OK] def: функция поставки по цепочке Import");

    const both = run("def", "Twice").stdout;

    assert.match(both, /объявлений 2/u);
    assert.match(both, /^copy\.mac:1 [^(]*\(x\)$/mu, "своё — без пометки");
    assert.match(both, /ora_lib\.mac:6 .*\(библиотека\)/u);
    assert.match(run("symbols", "Comm").stdout, /OraCommand/u);

    const platform = run("def", "ActiveX").stdout;

    assert.match(platform, /ora_lib\.mac:8 .*\(библиотека\)/u);
    assert.match(platform, /встроенное в RSL/u, "справка не пропадает");
    console.log("[OK] копия в проекте не скрывает исходную из поставки");

    assert.match(
        run("def", "LonelyMacro").stdout,
        /lonely\.mac:1 .*проект этот файл не подключает/u
    );
    assert.match(run("def", "NoSuchMacro").stdout,
        /не найдено.*библиотеки просмотрены целиком, файлов 3/u);
    console.log("[OK] файл поставки, до которого проект не доходит");

    const used = run("refs", "OraCommand");

    assert.strictEqual(used.status, 0, used.stderr);
    assert.match(used.stdout, /использований 2 в файлах: 1/u);
    assert.doesNotMatch(used.stdout, /не учтены вызовы/u);
    assert.match(run("refs", "Twice").stdout, /copy\.mac:1/u,
        "спрашивают о своём, а не о библиотечном");
    assert.match(run("refs", "NoSuchMacro").stderr, /объявление не найдено/u);
    console.log("[OK] refs: вызовы функции поставки посчитаны");

    assert.strictEqual(run("index", "build").status, 0);

    const names = path.join(
        new RslMcpTools(ROOT).session.indexDirectory, "library-names-v1.json"
    );

    /* Первый вопрос читает файлы, второй берёт имена из индекса. */
    for (let round = 0; round < 2; round++) {
        assert.match(run("def", "LonelyMacro").stdout,
            /lonely\.mac:1 .*проект этот файл не подключает/u);
        assert.match(run("def", "NoSuchMacro").stdout,
            /не найдено.*библиотеки просмотрены целиком, файлов 3/u);
        assert.ok(fs.existsSync(names), "имена поставки лежат в индексе");
    }

    /* Поставку обновили после построения индекса. */
    write(LIBRARY, "Other/lonely.mac", [
        "Macro LonelyMacro(a, b)", "End;", "Macro LatelyAdded()", "End;"
    ]);
    write(LIBRARY, "Other/fresh.mac", ["Macro FreshMacro()", "End;"]);
    assert.match(run("def", "LatelyAdded").stdout, /lonely\.mac:3 /u);
    assert.match(run("def", "FreshMacro").stdout, /fresh\.mac:1 /u);
    console.log("[OK] имена поставки из индекса сверяются с диском");

    const linked = run("def", "SharedMacro", "--links").stdout;

    assert.match(linked, /зовут: мест 1/u);
    assert.doesNotMatch(linked, /не учтены/u);
    assert.match(run("refs", "OraCommand", "--impact").stdout, /напрямую: мест 2/u);
    console.log("[OK] граф ссылок знает цепочку через поставку");

    const tools = new RslMcpTools(ROOT);
    const library = path.join(LIBRARY, "Core", "ora_lib.mac");

    for (const from of ["ora_lib.mac", library]) {
        assert.match(
            await tools.call("rsl_find", { name: "OraCommand", visible_from: from }),
            /объявлений 1; видно из .*ora_lib\.mac[^]*return query/u
        );
    }

    assert.match(
        await tools.call("rsl_file", { file: "ora_lib.mac" }),
        new RegExp("^# " + library.replace(/\\/gu, "/")
            .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "iu")
    );
    console.log("[OK] visible_from с файлом поставки");

    const pattern = "macro\\s+\\w*command\\s*\\([^)]*string";

    assert.match(
        run("text", "macro\\s+s\\w+\\(", "--regex").stdout, /совпадений 1 [^]*shared\.mac:1/u
    );
    assert.match(
        await tools.call("rsl_find", {
            text: pattern, regex: true, folder: LIBRARY
        }),
        /совпадений 1 [^]*ora_lib\.mac:1/u
    );
    assert.match(run("text", "Comm", "--regex", "--word").stdout, /совпадений 0/u);
    assert.match(run("text", "macro(", "--regex").stderr, /выражение с ошибкой/u);
    assert.match(run("text", "macro(").stdout, /совпадений 2/u,
        "без ключа скобка — просто скобка");
    console.log("[OK] text: регулярное выражение и каталог поставки");

    /* Каталог поставки и его же подкаталог; тем же сеансом Claude. */
    write(ROOT, "rsl-plus.json", [JSON.stringify({
        imports: { libraryPaths: [path.join(LIBRARY, "Core"), LIBRARY] }
    })]);
    assert.match(
        await tools.call("rsl_find", {
            text: pattern, regex: true, folder: LIBRARY
        }),
        /совпадений 1 /u, "файл из двух каталогов — один"
    );

    const moved = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-lib-moved-"));

    write(moved, "total.mac", ["Macro OraCommand(sql, limit)", "End;"]);
    write(ROOT, "rsl-plus.json", [
        JSON.stringify({ imports: { libraryPaths: [moved] } })
    ]);

    const replaced = await tools.call("rsl_find", { name: "OraCommand" });

    assert.match(replaced, /total\.mac:1 .*OraCommand\(sql, limit\)/u);
    assert.doesNotMatch(replaced, /ora_lib/u, "прежняя поставка забыта");
    assert.match(
        await tools.call("rsl_usages", { name: "OraCommand" }),
        /total\.mac:1 [^]*использований 2 /u
    );
    console.log("[OK] сеанс замечает смену каталогов библиотек");

    /* «Очистить индекс»: каталог удалён, редактор создал его заново. */
    const catalogOf = () => tools.session.openedCatalog();
    const known = await catalogOf();

    assert.strictEqual(await catalogOf(), known, "без причины не перечитывается");
    fs.renameSync(tools.session.indexDirectory, tools.session.indexDirectory + "-old");
    fs.mkdirSync(tools.session.indexDirectory);
    assert.notStrictEqual(await catalogOf(), known);
    console.log("[OK] сеанс замечает очищенный индекс");
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
