"use strict";

/*
 * Где объявлено имя и кто им пользуется — точно, по TypeScript.
 *
 * Поиск по тексту смешивает одноимённые методы разных классов и слова из
 * комментариев; здесь отвечает та же служба, что и в редакторе.
 *
 *   npm run where -- readRslAhead
 *   npm run where -- RslImportLinks.importersOf
 */

const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");
const [owner, name] = (([last, before]) => [before, last])(
    String(process.argv[2] || "").split(".").reverse()
);

if (!name) {
    console.error("Использование: npm run where -- <имя или Класс.член>");
    process.exit(2);
}

const relative = file => path.relative(ROOT, file).split(path.sep).join("/");

/** Объявления и их использования в одном проекте TypeScript. */
function search(project) {
    const directory = path.join(ROOT, project);
    const config = ts.getParsedCommandLineOfConfigFile(
        path.join(directory, "tsconfig.json"), {},
        { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined }
    );
    const service = ts.createLanguageService({
        ...ts.sys,
        /* У ts.sys это признак, а службе нужна функция. */
        useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
        getScriptFileNames: () => config.fileNames,
        getScriptVersion: () => "1",
        getScriptSnapshot: file => {
            const text = ts.sys.readFile(file);

            return text === undefined
                ? undefined : ts.ScriptSnapshot.fromString(text);
        },
        getCurrentDirectory: () => directory,
        getCompilationSettings: () => config.options,
        getDefaultLibFileName: ts.getDefaultLibFilePath
    });
    const program = service.getProgram();
    const lineOf = (file, offset) => program.getSourceFile(file)
        .getLineAndCharacterOfPosition(offset).line + 1;
    const found = new Map();
    const items = service.getNavigateToItems(name, 200, undefined, true)
        .filter(item => item.name === name &&
            (!owner || item.containerName === owner));

    for (const item of items) {
        const text = program.getSourceFile(item.fileName).text;
        const start = text.indexOf(name, item.textSpan.start);
        const users = new Map();

        for (const { references } of
            service.findReferences(item.fileName, start) || []) {
            for (const { fileName, textSpan } of references) {
                users.set(fileName, (users.get(fileName) || new Set())
                    .add(lineOf(fileName, textSpan.start)));
            }
        }

        found.set(
            relative(item.fileName) + ":" + lineOf(item.fileName, start) +
                "  " + item.kind + " " +
                (item.containerName ? item.containerName + "." : "") + name,
            users
        );
    }

    return found;
}

/* Общее для клиента и сервера найдётся в обоих: места складываются. */
const all = new Map();

/* Клиент разбирается, только если имя там есть: это вдвое быстрее. */
const inClient = ts.sys.readDirectory(path.join(ROOT, "client", "src"), [".ts"])
    .some(file => fs.readFileSync(file, "utf8").includes(name));

for (const project of inClient ? ["server", "client"] : ["server"]) {
    for (const [title, users] of search(project)) {
        all.set(title, new Map([...all.get(title) || [], ...users]));
    }
}

for (const [title, users] of all) {
    console.log(title);

    for (const [file, lines] of users) {
        console.log("    " + relative(file) + ":" + [...lines].join(","));
    }
}

const tests = fs.readdirSync(path.join(ROOT, "tests"))
    .filter(file => file.endsWith(".js") &&
        new RegExp("\\b" + name.replace(/\$/gu, "\\$&") + "\\b", "u").test(
            fs.readFileSync(path.join(ROOT, "tests", file), "utf8")
        ));

if (all.size === 0) {
    console.log("Не объявлено: " + (owner ? owner + "." : "") + name);
}

if (tests.length > 0) {
    console.log("Имя встречается в тестах: " + tests.join(", "));
}
