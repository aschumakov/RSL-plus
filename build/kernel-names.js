"use strict";

/**
 * Имена, которые даёт само ядро RS-Bank: platform-modules/kernel.json.
 *
 *   node build/kernel-names.js <каталог макросов поставки>
 *
 * Справка описывает не все имена платформы. Но макросы поставки рабочие, и
 * если они читают имя, которого нет ни в самом файле, ни в его Import, ни в
 * справке, то заводит его ядро. Правило отбора:
 *
 *   — имя читают без объявления не меньше чем в трёх разных файлах;
 *   — объявляют его гораздо реже, чем читают: иначе это обычное имя, для
 *     которого в поставке просто забыли Import;
 *   — класс, от которого в поставке наследуют, а описания нет нигде,
 *     берётся и по одному файлу.
 *
 * Сюда же входят имена текстовых модулей .inc и .ext: плагин такие файлы не
 * читает, и без списка каждая их константа считалась бы неопределённой.
 *
 * Запускается руками, когда меняется поставка; нужна собранная server/out.
 */

const fs = require("fs");
const path = require("path");

const { lexRsl, normalizeIdentifier } = require("../server/out/parsing/lexer");
const { decodeRslSourceText } = require("../server/out/core/textDecoding");
const {
    extractCompactDeclarations
} = require("../server/out/analysis/declarationExtractor");
const { getDefaults } = require("../server/out/defaults");
const {
    isRslKeyword,
    isRslSystemConstant,
    isRslType
} = require("../server/out/language/rslLanguageReference");

const DIRECTORY = path.join(__dirname, "..", "platform-modules");
const MIN_FILES = 3;
const DECLARATIONS = new Set([
    "var", "const", "array", "file", "record", "macro", "class", "onerror",
    "import"
]);

/*
 * Переменные, через которые макрос отвечает ядру. По тексту их не отличить
 * от забытого VAR, поэтому список ведётся руками. OC_RESULT: 22 макроса
 * поставки присваивают её, объявляет один.
 */
const VARIABLES = ["oc_result"];

const isSymbol = (token, raw) =>
    !!token && token.kind === "symbol" && token.raw === raw;

function moduleFiles(root) {
    const result = [];
    const visit = directory => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const full = path.join(directory, entry.name);

            if (entry.isDirectory()) {
                visit(full);
            } else if (/\.(mac|inc|ext)$/iu.test(entry.name)) {
                result.push(full);
            }
        }
    };

    visit(root);

    return result;
}

function readModule(file) {
    const source = decodeRslSourceText(fs.readFileSync(file));

    if (source.includes("\0")) {
        return undefined;
    }

    const tokens = lexRsl(source, { includeTrivia: false }).tokens;
    const snapshot = extractCompactDeclarations(source, {
        skipReturnHints: true,
        includePrivate: true,
        includeNestedCallables: true,
        includeCallableParameters: true,
        tokens
    });
    const own = new Set();
    const addAll = items => items.forEach(item => {
        own.add(normalizeIdentifier(item.name));
        addAll(item.children);
    });

    addAll(snapshot.declarations);

    const used = new Set();
    const bases = new Set();
    let declaring = false;

    tokens.forEach((token, at) => {
        if (isSymbol(token, ";")) {
            declaring = false;
        }

        if (token.kind !== "identifier" || token.raw.startsWith("{")) {
            return;
        }

        const name = normalizeIdentifier(token.value);
        const before = tokens[at - 1];

        if (DECLARATIONS.has(name)) {
            declaring = true;
        } else if (
            isSymbol(before, "(") &&
            normalizeIdentifier(tokens[at - 2]?.value || "") === "class"
        ) {
            bases.add(name);
        } else if (isSymbol(before, ".") || isSymbol(before, ":")) {
            /* Член или тип. */
        } else if (
            (declaring && !isSymbol(before, "=")) ||
            isSymbol(tokens[at + 1], "=")
        ) {
            own.add(name);
        } else {
            used.add(name);
        }
    });

    return {
        base: path.basename(file).toLowerCase(),
        text: !/\.mac$/iu.test(file),
        exported: new Set(snapshot.declarations
            .filter(item => item.visibility === "public")
            .map(item => normalizeIdentifier(item.name))),
        own,
        bases,
        used: [...used].filter(name => !own.has(name)),
        imports: snapshot.imports.map(name => {
            const base = path.posix.basename(
                name.toLowerCase().replace(/\\/gu, "/")
            );

            return /\.(mac|inc|ext)$/u.test(base) ? base : base + ".mac";
        })
    };
}

function main() {
    const root = process.argv[2];

    if (!root) {
        console.error("Нужен каталог макросов поставки");
        process.exit(2);
    }

    const modules = moduleFiles(root).map(readModule).filter(Boolean);
    const byName = new Map();
    const exported = new Map();
    const own = new Map();
    const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);

    for (const item of modules) {
        byName.set(item.base, [...(byName.get(item.base) || []), item]);
        item.exported.forEach(name => bump(exported, name));
        item.own.forEach(name => bump(own, name));
    }

    const readers = new Map();

    for (const item of modules) {
        const visible = new Set([item]);

        /* Множество растёт по ходу обхода: это и есть замыкание Import. */
        for (const current of visible) {
            for (const name of current.imports) {
                (byName.get(name) || []).forEach(found => visible.add(found));
            }
        }

        for (const name of item.used) {
            if (![...visible].some(found => found.exported.has(name))) {
                readers.set(
                    name,
                    (readers.get(name) || new Set()).add(item.base)
                );
            }
        }
    }

    const described = new Set([
        ...Object.keys(JSON.parse(fs.readFileSync(
            path.join(DIRECTORY, "symbols.json"), "utf8"
        )).symbols),
        ...getDefaults().completionItems.map(item => String(item.label))
    ].map(normalizeIdentifier));
    const unknown = name =>
        name.length > 2 && !described.has(name) && !isRslKeyword(name) &&
        !isRslType(name) && !isRslSystemConstant(name);
    const names = new Set();

    for (const [name, files] of readers) {
        if (
            files.size >= MIN_FILES && unknown(name) &&
            (exported.get(name) || 0) * 4 <= files.size &&
            (own.get(name) || 0) * 2 <= files.size
        ) {
            names.add(name);
        }
    }

    for (const item of modules) {
        [...item.bases]
            .filter(name => unknown(name) && !item.own.has(name) &&
                !exported.has(name))
            .forEach(name => names.add(name));

        if (item.text) {
            [...item.exported].filter(unknown).forEach(name => names.add(name));
        }
    }

    fs.writeFileSync(
        path.join(DIRECTORY, "kernel.json"),
        JSON.stringify({
            version: 1,
            variables: VARIABLES,
            names: [...names].sort()
        }, undefined, 1) + "\n"
    );
    console.log("Файлов: " + modules.length + ", имён ядра: " + names.size);
}

main();
