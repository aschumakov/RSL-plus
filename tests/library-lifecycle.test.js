"use strict";

/**
 * Поставка меняется, а ответы остаются верными.
 *
 * Ожидание здесь не выписано: после каждого изменения те же вопросы задаются
 * трижды — сеансу MCP, который работал всё это время, команде с прежним
 * индексом и команде с индексом, построенным с нуля. Последний ответ и есть
 * верный, поэтому ошибка актуализации видна, какой бы ни была её причина.
 * У команды своя копия индекса: общий успел бы обновить сеанс.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { plan: test, runPlanned } = require("./helpers/suite");
const { removeTree } = require("./helpers/temp");
const { sampleCount } = require("./test-mode");

const { runRslQuery } = require("../server/out/cli/queryCommands");
const { RslQuerySession } = require("../server/out/cli/querySession");

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-lib-life-"));

process.on("exit", () => removeTree(ROOT));

const macro = (...names) => names.map(name => "Macro " + name + "()\r\nEnd;\r\n")
    .join("");
let projects = 0;
let later = 0;
const now = Date.now;

Date.now = () => now() + later;

/** Проект, две библиотеки и правки в них: пути — «project/…», «first/…». */
function stage() {
    const base = path.join(ROOT, "stage" + ++projects);
    const at = name => path.join(base, name);
    const write = (name, text) => {
        fs.mkdirSync(path.dirname(at(name)), { recursive: true });
        fs.writeFileSync(at(name), text);
    };
    const libraries = (...names) => write("project/rsl-plus.json", JSON.stringify({
        imports: { libraryPaths: names.map(at) }
    }));

    libraries("first", "second");
    /* До Target проект доходит только через поставку: gateway -> one. */
    write("project/main.mac",
        "Import gateway, late;\r\nMacro Main()\r\n  Target();\r\n  Late();\r\nEnd;\r\n");
    write("project/other.mac",
        "Import gateway;\r\nMacro Other()\r\n  Extra();\r\nEnd;\r\n");
    write("first/Cb/gateway.mac", "Import one, both;\r\n" + macro("Gate"));
    write("first/Cb/one.mac", macro("Target"));
    write("first/two.mac", macro("Target"));
    write("first/both.mac", macro("Extra"));
    write("second/both.mac", macro("Extra", "Spare"));

    return {
        base, at, write, libraries,
        remove: name => fs.rmSync(at(name)),
        rename: (from, to) => fs.renameSync(at(from), at(to))
    };
}

const QUESTIONS = [
    ["def", "Target"],
    ["def", "Extra"],
    ["def", "Late"],
    ["imports", "main.mac", { closure: true }],
    ["refs", "Target", { in: "one.mac" }],
    ["refs", "Target", { in: "two.mac" }],
    ["refs", "Extra"],
    ["refs", "Late"]
];
const IMPACT = [
    ["refs", "Target", { in: "one.mac", impact: true }],
    ["refs", "Target", { in: "two.mac", impact: true }],
    ["refs", "Extra", { impact: true }],
    ["def", "Main", { links: true }]
];

/** Ответ или отказ: «объявление не найдено» — тоже ответ. */
async function ask(action) {
    try {
        return (await action()).join("\n");
    } catch (error) {
        return "отказ: " + error.message;
    }
}

async function command(project, index, args) {
    const lines = [];
    const before = process.env.RSL_PLUS_INDEX_DIR;

    process.env.RSL_PLUS_INDEX_DIR = index;

    try {
        const code = await runRslQuery(
            args[0], [...args.slice(1), "--context", project], project,
            {
                stdout: line => lines.push(line),
                stderr: line => /объявление не найдено|граф/u.test(line) &&
                    lines.push(line)
            }
        );

        return code === 0 ? lines : ["код " + code, ...lines];
    } finally {
        process.env.RSL_PLUS_INDEX_DIR = before;
    }
}

function argumentsOf([name, positional, options = {}]) {
    return [name, positional, ...Object.entries(options).flatMap(
        ([key, value]) => value === true ? ["--" + key] : ["--" + key, value]
    )];
}

const MODES = [
    { title: "с графом", build: "build", questions: [...QUESTIONS, ...IMPACT] },
    { title: "без графа", build: "catalog", questions: QUESTIONS }
];

let scenarios = 0;

function scenario(title, change) {
    /*
     * Без графа — те же вопросы по тому же составу, только короче путь. В
     * обычном прогоне так идёт каждый третий сценарий, перед выпуском — все:
     * сценарий трижды строит индекс, и это почти всё время файла.
     */
    const modes = scenarios++ % 3 === 0 || sampleCount(3) === 3
        ? MODES : MODES.slice(0, 1);

    for (const mode of modes) {
        test(title + " — " + mode.title, async () => {
            const place = stage();
            const project = place.at("project");
            const index = place.at("index");
            const answers = async (source, questions) => {
                const result = {};

                for (const question of questions) {
                    result[JSON.stringify(question)] =
                        await ask(() => source(question));
                }

                return result;
            };
            const byCommand = directory => question =>
                command(project, directory, argumentsOf(question));

            process.env.RSL_PLUS_INDEX_DIR = index;
            await command(project, index, ["index", mode.build]);

            const session = new RslQuerySession(project);
            const bySession = ([name, positional, options]) =>
                session.query(name, positional, options);

            await answers(byCommand(index), mode.questions);
            await answers(bySession, mode.questions);
            fs.cpSync(index, place.at("copy"), { recursive: true });
            await change(place);
            /* Имена файлов поставки сеанс перечитывает не чаще раза в минуту. */
            later += 3_600_000;

            const live = await answers(bySession, mode.questions);
            const again = await answers(
                byCommand(place.at("copy")), mode.questions
            );

            await command(project, index, ["index", mode.build]);

            const rebuilt = await answers(byCommand(index), mode.questions);
            const clean = place.at("clean");

            await command(project, clean, ["index", mode.build]);

            const expected = await answers(byCommand(clean), mode.questions);

            assert.deepStrictEqual(rebuilt, expected, "index build поверх прежнего");
            assert.deepStrictEqual(again, expected, "команда с прежним индексом");
            assert.deepStrictEqual(live, await answers(
                ([name, positional, options]) =>
                    new RslQuerySession(project).query(name, positional, options),
                mode.questions
            ), "тот же сеанс MCP");
        });
    }
}

scenario("поставка подключает другой модуль", place =>
    place.write("first/Cb/gateway.mac", "Import two, both;\r\n" + macro("Gate")));
scenario("в модуле поставки сменились функции", place =>
    place.write("first/both.mac", macro("Another", "Extra", "Target")));
scenario("недостающий модуль появился в поставке", place =>
    place.write("first/New/late.mac", macro("Late")));
scenario("модуль поставки удалён, есть такой же в следующей", place =>
    place.remove("first/both.mac"));
scenario("модуль поставки удалён совсем", place =>
    place.remove("first/Cb/one.mac"));
scenario("модуль поставки переименован", place =>
    place.rename("first/two.mac", "first/late.mac"));
scenario("каталоги поставки в другом порядке", place =>
    place.libraries("second", "first"));
scenario("одноимённый модуль подключает другую реализацию", place => {
    place.write("second/Cb/gateway.mac", "Import two, both;\r\n" + macro("Gate"));
    place.libraries("second", "first");
});
scenario("каталог и его подкаталог", place =>
    place.libraries("first", "first/Cb", "second"));
scenario("такой же модуль появился в проекте", place =>
    place.write("project/one.mac", macro("Target", "Own")));
scenario("ничего не изменилось", () => undefined);

runPlanned();
