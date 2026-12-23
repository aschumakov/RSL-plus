"use strict";

/**
 * Слои сервера: кто кого вправе подключать.
 *
 * Считаются только связи времени выполнения: `import type` исчезает при сборке
 * и слоёв не связывает. Запрещено то, что однажды уже приходилось распутывать:
 * правило из analysis, которое живёт в обработчике команды редактора, нельзя
 * позвать из командной строки, не притащив весь редактор.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const ts = require("typescript");
const { test } = require("./helpers/suite");

const ROOT = path.join(__dirname, "..").split(path.sep).join("/");
const HIGH = ["features", "cli", "services"];
/** Слой → чего он не подключает. */
const FORBIDDEN = {
    language: ["*", "parsing"],
    parsing: ["*", "language"],
    symbols: ["*", "language", "parsing", "core"],
    core: ["*", "language", "parsing"],
    builtins: ["*", "core", "language", "parsing", "symbols"],
    resolver: [...HIGH, "diagnostics", "quality", "indexing", "config"],
    analysis: [...HIGH, "diagnostics", "quality", "config"],
    indexing: [...HIGH, "diagnostics", "quality"],
    diagnostics: [...HIGH, "quality", "config"],
    quality: [...HIGH, "indexing", "config"],
    features: ["cli"],
    cli: ["features", "services"]
};
/** Разрешённые исключения — с причиной. */
const ALLOWED = new Set([
    /* Собирает проверку проекта целиком: индекс, Import и сами правила. */
    "analysis/projectAnalysis → diagnostics/diagnosticEngine",
    "analysis/projectAnalysis → config/projectFiles"
]);

function sourcesIn(directory) {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const full = directory + "/" + entry.name;

        return entry.isDirectory()
            ? entry.name === "out" || entry.name === "node_modules"
                ? []
                : sourcesIn(full)
            : /\.ts$/u.test(entry.name) ? [full] : [];
    });
}

function isTypeOnly(node) {
    const clause = node.importClause;
    const names = clause?.namedBindings;

    return node.isTypeOnly || clause?.isTypeOnly ||
        clause && !clause.name && names && ts.isNamedImports(names) &&
            names.elements.length > 0 &&
            names.elements.every(item => item.isTypeOnly);
}

/** Связи времени выполнения: из какого файла в какой, без расширения. */
function linksOf(files) {
    const known = new Set(files);
    const links = [];

    for (const file of files) {
        const source = ts.createSourceFile(
            file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022
        );

        for (const node of source.statements) {
            const target = (ts.isImportDeclaration(node) ||
                ts.isExportDeclaration(node)) && node.moduleSpecifier?.text;

            if (!target || !target.startsWith(".") || isTypeOnly(node)) {
                continue;
            }

            const base = path.posix.join(path.posix.dirname(file), target);

            links.push([
                file,
                [base + ".ts", base + "/index.ts"]
                    .find(name => known.has(name)) || base
            ]);
        }
    }

    return links;
}

const SERVER = ROOT + "/server/src";
const links = linksOf(["server/src", "client/src", "shared"]
    .flatMap(directory => sourcesIn(ROOT + "/" + directory)));
const nameOf = file =>
    path.posix.relative(SERVER, file).replace(/\.ts$/u, "");
/** Папка слоя; у файлов в корне server/src слоя нет. */
const layerOf = file => /^([^/.]+)\//u.exec(nameOf(file))?.[1] || "";

test("слои не подключают то, что выше них", () => {
    const wrong = [];

    assert.ok(links.length > 500, "связи не прочитались");

    for (const [from, to] of links) {
        const layer = layerOf(from);
        const target = layerOf(to);
        const rule = FORBIDDEN[layer];
        const link = `${nameOf(from)} → ${nameOf(to)}`;

        if (!rule || !target || target === layer || ALLOWED.has(link)) {
            continue;
        }

        if (rule[0] === "*" ? !rule.includes(target) : rule.includes(target)) {
            wrong.push(link);
        }
    }

    assert.deepStrictEqual(wrong, []);
});

test("shared ни от кого не зависит, клиент не подключает сервер", () => {
    const outside = links.filter(([from, to]) =>
        from.startsWith(ROOT + "/shared/") && !to.startsWith(ROOT + "/shared/") ||
        from.startsWith(ROOT + "/client/") && to.startsWith(ROOT + "/server/") ||
        from.startsWith(ROOT + "/server/") && to.startsWith(ROOT + "/client/"));

    assert.deepStrictEqual(outside, []);
});

test("циклов между файлами нет", () => {
    const targets = new Map();

    for (const [from, to] of links) {
        targets.set(from, [...(targets.get(from) || []), to]);
    }

    /* 1 — файл в текущей цепочке, 2 — проверен вместе со всеми, кого зовёт. */
    const state = new Map();
    const visit = (file, chain) => {
        if (state.get(file) === 2) {
            return;
        }

        assert.notStrictEqual(
            state.get(file), 1,
            [...chain.slice(chain.indexOf(file)), file].map(nameOf).join(" → ")
        );
        state.set(file, 1);
        (targets.get(file) || []).forEach(to => visit(to, [...chain, file]));
        state.set(file, 2);
    };

    [...targets.keys()].forEach(file => visit(file, []));
});
