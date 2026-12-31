"use strict";

/**
 * Переименование файла: ссылки правит общий разбор Import.
 *
 * У File Rename была своя упрощённая машина состояний: «встретили слово
 * import — до точки с запятой правим совпавшие идентификаторы». Строковую
 * форму `Import "lib.mac";` она не видела вовсе, про пути не знала, а
 * поддерживаемый синтаксис Import с тех пор ушёл вперёд.
 *
 * Отдельно проверяется, что открытый и уже разобранный документ не лексируется
 * второй раз: его поток токенов уже лежит в модели.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const lexerModule = require("../server/out/parsing/lexer");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    buildRslFileRenameEdit
} = require("../server/out/features/fileRenameProvider");
const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const { plan: test, runPlanned } = require("./helpers/suite");
const { temporaryDirectory } = require("./helpers/temp");

const USER = "file:///d:/rename/user.mac";
const OLD = "file:///d:/rename/lib.mac";
const NEW = "file:///d:/rename/other.mac";

/** Правки в файле-пользователе при переименовании lib.mac -> other.mac. */
async function renameWith(source, options = {}, newUri = NEW) {
    const counter = options.count;
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([USER, OLD]);
    index.updateExternalModule(OLD, "Macro LibOne()\nEnd;\n", 1);

    const documents = new Map();

    if (options.open) {
        documents.set(USER, TextDocument.create(USER, "rsl", 1, source));
    }

    /*
     * Модуль открытый: у внешней сводки нет потока токенов, а кандидатов
     * ищут в том числе по нему. Каталог наполняется отдельно — так же, как
     * это делает загрузчик.
     */
    const module = index.updateOpenModule(USER, source, 1);

    index.catalog.record(module);

    const stop = counter ? counter() : undefined;
    const edit = await buildRslFileRenameEdit(
        {
            index,
            getDocument: uri => documents.get(uri),
            log: () => undefined
        },
        [{ oldUri: OLD, newUri }]
    );

    if (stop) {
        stop();
    }
    const edits = edit?.changes?.[USER] || [];

    return { edit, edits, text: apply(source, edits) };
}

/** Применить правки к тексту: с конца, чтобы позиции не разъезжались. */
function apply(source, edits) {
    const lineStarts = lexerModule.lexRsl(source).lineStarts;
    const offsetAt = position =>
        lineStarts[position.line] + position.character;

    return [...edits]
        .sort((left, right) =>
            offsetAt(right.range.start) - offsetAt(left.range.start))
        .reduce(
            (text, item) =>
                text.slice(0, offsetAt(item.range.start)) +
                item.newText +
                text.slice(offsetAt(item.range.end)),
            source
        );
}

const TAIL = "\nMacro Run()\n  return LibOne();\nEnd;\n";

test("Import lib;", async () => {
    assert.strictEqual(
        (await renameWith("Import lib;" + TAIL)).text,
        "Import other;" + TAIL
    );
});

test('Import "lib.mac";', async () => {
    /* Прежняя машина состояний строковую форму не видела вовсе. */
    assert.strictEqual(
        (await renameWith('Import "lib.mac";' + TAIL)).text,
        'Import "other.mac";' + TAIL
    );
});

test("Import с путём", async () => {
    assert.strictEqual(
        (await renameWith('Import "sub/lib.mac";' + TAIL)).text,
        'Import "sub/other.mac";' + TAIL,
        "путь обязан сохраниться"
    );
});

test("несколько имён в одной директиве", async () => {
    assert.strictEqual(
        (await renameWith("Import alpha, lib, beta;" + TAIL)).text,
        "Import alpha, other, beta;" + TAIL,
        "соседние имена трогать нельзя"
    );
});

test("ExecMacroFile без расширения, с путём и в скобках", async () => {
    for (const written of ['"lib"', '("lib")', '(("lib.mac"))']) {
        const source =
            `Macro Run()\n  return ExecMacroFile(${written}, "Go");\nEnd;\n`;

        assert.strictEqual(
            (await renameWith(source)).text,
            source.replace("lib", "other"), written
        );
    }
});

test("закрытый файл читается с диска; комментарий не ссылка", async () => {
    /* У внешней сводки нет ни текста, ни токенов — только имя файла. */
    const directory = temporaryDirectory("rsl-rename-");
    const uriOf = name => pathToFileURL(path.join(directory, name)).href;
    const index = new WorkspaceIndex();
    const files = {
        "lib.mac": "Macro Helper()\nEnd;\n",
        "user.mac": "Import lib;\n/* lib.mac */\nMacro Run()\n" +
            '  ExecMacroFile("lib.mac", "Go");\nEnd;\n',
        "other.mac": "Macro Alone()\nEnd;\n"
    };

    index.registerWorkspaceFiles(Object.keys(files).map(uriOf));

    for (const [name, text] of Object.entries(files)) {
        fs.writeFileSync(path.join(directory, name), text);
        index.updateExternalModule(uriOf(name), text, 1);
    }

    const { changes } = await buildRslFileRenameEdit(
        { index, getDocument: () => undefined, log: () => undefined },
        [{ oldUri: uriOf("lib.mac"), newUri: uriOf("helpers.mac") }]
    );

    assert.deepStrictEqual(Object.keys(changes), [uriOf("user.mac")]);
    assert.strictEqual(
        apply(files["user.mac"], changes[uriOf("user.mac")]),
        "Import helpers;\n/* lib.mac */\nMacro Run()\n" +
            '  ExecMacroFile("helpers.mac", "Go");\nEnd;\n'
    );
});

test("перенос в другой каталог имени не меняет", async () => {
    const { edit } = await renameWith(
        "Import lib;" + TAIL, {}, "file:///d:/rename/nested/lib.mac"
    );

    assert.strictEqual(edit, null);
});

test("ExecMacroFile", async () => {
    const source = 'Macro Run()\n  return ExecMacroFile("lib.mac", "Go");\nEnd;\n';

    assert.strictEqual(
        (await renameWith(source)).text,
        'Macro Run()\n  return ExecMacroFile("other.mac", "Go");\nEnd;\n'
    );
});

test("обычная строка ссылкой не считается", async () => {
    const source = 'Macro Run()\n  MsgBox("lib.mac");\nEnd;\n';

    assert.deepStrictEqual(
        (await renameWith(source)).edits,
        [],
        "текст сообщения при переименовании файла не меняется"
    );
});

test("похожее имя не трогается", async () => {
    const source = "Import library;" + TAIL;

    assert.deepStrictEqual(
        (await renameWith(source)).edits,
        [],
        "library — другое имя"
    );
});

test("несохранённые правки открытого документа учитываются", async () => {
    /*
     * В индексе одна версия текста, в редакторе другая: правки обязаны
     * считаться по той, что видит пользователь.
     */
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([USER, OLD]);
    index.updateExternalModule(OLD, "Macro LibOne()\nEnd;\n", 1);

    /* В индексе прежняя версия текста, в редакторе — со вставленной строкой. */
    const saved = 'Import "lib.mac";\n\nMacro Run()\nEnd;\n';

    index.catalog.record(index.updateOpenModule(USER, saved, 1));

    const unsaved = '// новая строка\n' + saved;
    const edit = await buildRslFileRenameEdit(
        {
            index,
            getDocument: uri => uri === USER
                ? TextDocument.create(USER, "rsl", 2, unsaved)
                : undefined,
            log: () => undefined
        },
        [{ oldUri: OLD, newUri: NEW }]
    );

    assert.strictEqual(
        apply(unsaved, edit?.changes?.[USER] || []),
        '// новая строка\nImport "other.mac";\n\nMacro Run()\nEnd;\n',
        "правка считается по тексту редактора, а не по отставшей модели"
    );
});

test("разобранный документ не лексируется второй раз", async () => {
    const source = 'Import "lib.mac";' + TAIL;
    let calls = 0;
    /* Считаются только вызовы ВНУТРИ построения правок. */
    const count = () => {
        const original = lexerModule.lexRsl;

        lexerModule.lexRsl = function (...args) {
            calls++;

            return original.apply(this, args);
        };

        return () => {
            lexerModule.lexRsl = original;
        };
    };
    const result = await renameWith(source, { open: true, count });

    assert.strictEqual(
        result.text,
        'Import "other.mac";' + TAIL,
        "правка обязана получиться"
    );
    assert.strictEqual(
        calls,
        0,
        "токены той же версии уже есть: лексировать заново незачем"
    );
});

void runPlanned();
