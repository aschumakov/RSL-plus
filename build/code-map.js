"use strict";

/*
 * Карта исходников для разработки: docs/dev/map.md.
 *
 * По строке на файл: имя, зачем он нужен и какие тесты его подключают.
 * Описание — первое предложение пояснения в начале файла; нет его — берётся
 * комментарий к главному классу или функции, затем первый в файле. Карту
 * руками не правят: её собирают заново перед поиском и перед коммитом.
 *
 *   npm run map
 */

const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const ROOT = path.join(__dirname, "..");
const TARGET = path.join(ROOT, "docs", "dev", "map.md");
const SOURCES = ["server/src", "client/src", "shared/protocol"];
const MAX_TESTS = 6;

function filesOf(directory) {
    return fs.readdirSync(path.join(ROOT, directory), { withFileTypes: true })
        .flatMap(entry => entry.isDirectory()
            ? filesOf(directory + "/" + entry.name)
            : [directory + "/" + entry.name])
        .filter(file => file.endsWith(".ts") && !file.endsWith(".d.ts"));
}

/** Первое предложение комментария одной строкой. */
function firstSentence(comment) {
    const text = comment
        .replace(/^\/\*+|\*\/$/gu, "")
        .split(/\r?\n/u)
        .map(line => line.replace(/^\s*\* ?/u, "").trim())
        .join("\n")
        .trim()
        .split("\n\n")[0]
        .replace(/\n/gu, " ");

    return /^.*?[.!?](?=\s+[А-ЯA-Z`«]|$)/u.exec(text)?.[0] || text;
}

/** Пояснение к файлу и признак, что оно написано именно о файле. */
function describe(file, text) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const commentsOf = node => (
        ts.getLeadingCommentRanges(text, node.getFullStart()) || []
    ).map(range => text.slice(range.pos, range.end))
        .filter(comment => comment.startsWith("/*"));
    const [first] = source.statements;

    /* Комментарий в самом начале, отделённый пустой строкой. */
    const opening = /^\/\*[\s\S]*?\*\/(?=\r?\n\r?\n)/u.exec(text);

    if (opening) {
        return { text: firstSentence(opening[0]), own: true };
    }

    const isImport = node => ts.isImportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node);

    if (first) {
        const top = commentsOf(first);

        /* Комментарий прямо над объявлением — о нём, а не о файле. */
        if (top.length > (isImport(first) ? 0 : 1)) {
            return { text: firstSentence(top[0]), own: true };
        }
    }

    const body = source.statements.filter(node => !isImport(node));
    const above = body[0] ? commentsOf(body[0]) : [];

    /* В несколько абзацев пишут о файле, а не о типе под комментарием. */
    if (above.length > 1 || /\n\s*\*\s*\n/u.test(above[0] || "")) {
        return { text: firstSentence(above[0]), own: true };
    }

    const exported = body.filter(node =>
        (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) &&
        node.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)
    );
    const main = exported.find(ts.isClassDeclaration) || exported[0];
    const comment = main && commentsOf(main).pop() ||
        body.flatMap(commentsOf).find(item => item.startsWith("/**"));

    return { text: comment ? firstSentence(comment) : "", own: false };
}

const tests = fs.readdirSync(path.join(ROOT, "tests"))
    .filter(name => name.endsWith(".test.js"))
    .map(name => ({
        name: name.slice(0, -".test.js".length),
        text: fs.readFileSync(path.join(ROOT, "tests", name), "utf8")
    }));
const sections = new Map();
const silent = [];

for (const file of SOURCES.flatMap(filesOf).sort()) {
    const about = describe(file, fs.readFileSync(path.join(ROOT, file), "utf8"));
    const built = file.replace("/src/", "/out/").replace(/\.ts$/u, "");
    const users = tests
        .filter(({ text }) => text.includes(built + "\"") ||
            text.includes(built + ".js\""))
        .map(({ name }) => name);
    const directory = path.posix.dirname(file);
    const line = "- **" + path.posix.basename(file, ".ts") + "** — " +
        (about.text || "(нет пояснения)") +
        (users.length > 0
            ? " Тесты: " + users.slice(0, MAX_TESTS).join(", ") +
                (users.length > MAX_TESTS
                    ? " и ещё " + (users.length - MAX_TESTS) : "") + "."
            : "");

    if (!about.text) {
        silent.push(file);
    }

    sections.set(directory, [...sections.get(directory) || [], line]);

    if (process.argv.includes("--foreign") && !about.own) {
        console.log(file + " | " + about.text);
    }
}

fs.mkdirSync(path.dirname(TARGET), { recursive: true });
fs.writeFileSync(TARGET, "# Карта исходников\n\nСобрана `npm run map`, " +
    "руками не правится. Тесты лежат в `tests/<имя>.test.js`.\n" +
    [...sections].map(([directory, lines]) =>
        "\n## " + directory + "\n\n" + lines.join("\n") + "\n").join(""));
console.log("docs/dev/map.md: разделов " + sections.size);

if (silent.length > 0) {
    console.log("Без пояснения в начале файла:\n  " + silent.join("\n  "));
}
