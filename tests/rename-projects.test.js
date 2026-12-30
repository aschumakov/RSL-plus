"use strict";

/**
 * F2 не меняет, куда ведут обращения.
 *
 * Проекты случайные: несколько файлов с Import друг друга, одноимённые
 * процедуры, методы и переменные, наследование через границу файла. Если
 * переименование разрешено, правка применяется к текстам, проект собирается
 * заново, и каждое обращение обязано вести туда же, что и до неё. Часть файлов
 * открыта, часть закрыта: ответ от этого зависеть не должен.
 *
 * Обращения через точку и по строке сверяются с отдельной моделью по тексту
 * (linesOf): резолвер в судьях у самого себя своей ошибки не увидит.
 */

const assert = require("assert");
const {
    RslImporterNames
} = require("../server/out/analysis/imports/importerNames");
const {
    buildRslRenameEdit,
    findRslRenameConflict,
    RslRenameRefusal
} = require("../server/out/features/renameProvider");
const {
    findRslUsageConflict
} = require("../server/out/features/renameConflicts");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { sameUri } = require("../server/out/core/identity/uriKey");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { assertVaried, randomFrom } = require("./helpers/random");
const { plan: test, runPlanned } = require("./helpers/suite");

const PROJECTS = Number(process.env.RSL_F2_PROJECTS || 1500);
const FILES = ["one", "two", "three", "four"];
const NAMES = ["Calc", "Rate", "Save", "Abs"];
const BROKEN_DOT = ". // дальше\n        ";
const uriOf = name => "file:///d:/f2/" + name + ".mac";

/** Случайный проект: имя файла → текст. */
function randomProject(random) {
    const pick = items => items[Math.floor(random() * items.length)];
    const maybe = share => random() < share;
    const files = {};
    const classes = [];

    /** Точка обращения: за ней бывает и перенос строки. */
    const dot = () => maybe(0.4) ? BROKEN_DOT : ".";
    /** Объект класса: переменная, скобки, вызов, цепочка. */
    const object = (type, self) => {
        const file = type.slice("Class".length);

        return pick([
            ...type ? ["d", "d", "(d)", `Make${file}()`, `(Make${file}())`,
                `Box${file}()${dot()}Get()`, `Box${file}()${dot()}item`] : [],
            ...self ? ["this", "this"] : []
        ]);
    };
    const call = (indent, type, self) => {
        const name = pick(NAMES);
        const kind = random();

        return indent + (kind < 0.4
            ? `x = ${name}(1);`
            : kind < 0.47
                ? `ExecMacro("${name}");`
                : kind < 0.53
                    ? `ExecMacroFile("${pick(FILES)}.mac", "${name}");`
                    : kind < 0.6 || !type && !self
                        ? `${name} = 2;`
                        : kind < 0.72
                            ? `R2M(${object(type, self)}, "${name}");`
                            : `${object(type, self)}${dot()}${name}(1);`) + "\n";
    };
    const body = (indent, visible, self = false) => {
        const type = maybe(0.5) && pick(visible) || "";
        let text = maybe(0.25) ? `${indent}Var ${pick(NAMES)} = 1;\n` : "";

        text += type ? `${indent}Var d = ${type}();\n` : "";

        for (let left = 1 + Math.floor(random() * 3); left > 0; left--) {
            text += call(indent, type, self);
        }

        return text;
    };

    for (const file of FILES) {
        const others = FILES.filter(item => item !== file && maybe(0.4));

        /*
         * База — из подключённого файла: полученную от того, кто подключил
         * сам файл, обычное разрешение имён не видит, и сверять не с чем.
         */
        const base = classes.length > 0 && maybe(0.4) ? pick(classes) : "";
        const baseFile = base.slice("Class".length);

        if (base && !others.includes(baseFile)) {
            others.push(baseFile);
        }

        if (maybe(0.5)) {
            others.reverse();
        }

        let text = others.length > 0 ? `Import ${others.join(", ")};\n` : "";
        const taken = new Set();
        const free = () => pick(NAMES.filter(name => !taken.has(name)));

        for (let left = Math.floor(random() * 3); left > 0; left--) {
            const name = free();

            taken.add(name);
            text += (maybe(0.15) ? "Private " : "") + `Macro ${name}(p)\n` +
                body("  ", classes) + "End;\n";
        }

        if (maybe(0.6)) {
            const name = "Class" + file;
            const members = new Set();

            const from = base || (maybe(0.2) ? "TBFile" : "");

            text += `Class ${from ? `(${from}) ` : ""}${name}()\n`;

            if (maybe(0.3)) {
                members.add(pick(NAMES));
                text += maybe(0.3) ? "  Private" : "";
                text += `  Var ${[...members][0]};\n`;
            }

            for (const member of NAMES) {
                if (!members.has(member) && maybe(0.3)) {
                    text += (maybe(0.15) ? "  Private" : "") +
                        `  Macro ${member}(p)\n` +
                        body("    ", classes, true) + "  End;\n";
                }
            }

            text += `End;\nMacro Make${file}():${name}\n  Return ${name}();\n` +
                `End;\nClass Box${file}()\n  Var item:${name};\n` +
                `  Macro Get():${name}\n    Return ${name}();\n  End;\nEnd;\n`;
            classes.push(name);
        }

        files[file] = text + `Macro Run${file}(p)\n` + body("  ", classes) +
            "End;\n";
    }

    return files;
}

const DECLARED = /^( *)(Private *)?(?:Macro (\w+)\(p\)|Var (\w+);)$/u;
const CLASS = /^Class (?:\((\w+)\) )?(\w+)\(\)$/u;
const MEMBER = /^ +(?:R2M\((.+), "(\w+)"\)|(.+)\.(\w+)\(1\));$/u;
const BY_NAME = /^ +ExecMacro(?:File)?\((?:"(\w+)\.mac", )?"(\w+)"\);$/u;

/**
 * Куда ведут обращения через точку и по строке — по одному тексту.
 * Программы простые, на строке одно обращение: строка — его тождество, и
 * правка её не сдвигает. Неизвестное — пусто.
 */
function linesOf(files) {
    const classes = new Map();
    const procedures = new Map(FILES.map(file => [file, new Map()]));
    const imports = new Map();
    const uses = [];

    for (const file of FILES) {
        let owner;
        let type;

        imports.set(file, /^Import (.+);/u.exec(files[file])?.[1]
            .split(", ") || []);

        /* Перенос внутри обращения модели не важен: строк столько же. */
        files[file].replaceAll(BROKEN_DOT, ".").split("\n").forEach((line, at) => {
            const place = file + ":" + at;
            const [, base, className] = CLASS.exec(line) || [];
            const declared = DECLARED.exec(line);
            const member = MEMBER.exec(line);
            const named = BY_NAME.exec(line);

            if (className) {
                owner = { file, base, members: new Map() };
                classes.set(className, owner);
            } else if (line === "End;") {
                owner = undefined;
            } else if (declared) {
                (owner ? owner.members : procedures.get(file)).set(
                    declared[3] || declared[4],
                    { place, isPrivate: Boolean(declared[2]) }
                );
                type = undefined;
            } else if (/^ *Var d = /u.test(line)) {
                type = /= (\w+)\(/u.exec(line)[1];
            } else if (member) {
                const object = member[1] || member[3];
                const made = /(?:Make|Box)(\w+)\(\)/u.exec(object)?.[1];

                uses.push({
                    place, file, name: member[2] || member[4],
                    from: object === "this" ? owner
                        : made ? "Class" + made : type
                });
            } else if (named) {
                uses.push({
                    place, file, name: named[2], module: named[1], byName: true
                });
            }
        });
    }

    const seenFrom = file => {
        const result = new Set([file]);

        result.forEach(item =>
            imports.get(item).forEach(next => result.add(next)));

        return result;
    };
    /* Приватный член снаружи не виден: такое обращение и было ошибкой. */
    const memberOf = (from, name, isInside) => {
        for (let at = from; at; at = classes.get(at.base)) {
            const found = at.members.get(name);

            if (found) {
                return found.isPrivate && !isInside ? "" : found.place;
            }

            if (at.base === "TBFile" && name === "Next") {
                return "встроенное";
            }
        }

        return "";
    };
    const procedureOf = ({ file, module, name }) => {
        const shared = [...seenFrom(file)].filter(item => {
            const found = procedures.get(item).get(name);

            return found && !found.isPrivate;
        });
        const target = module || (procedures.get(file).has(name)
            ? file : shared.length === 1 ? shared[0] : undefined);
        const found = target && procedures.get(target).get(name);

        return !target && shared.length > 1
            ? "неоднозначно"
            /* ExecMacroFile запускает и закрытую процедуру. */
            : found && (!found.isPrivate || module || target === file)
                ? found.place : "";
    };

    return uses.map(use => {
        if (use.byName) {
            return [use.place, procedureOf(use)];
        }

        const from = typeof use.from === "string"
            ? classes.get(use.from) : use.from;

        return [use.place, from && seenFrom(use.file).has(from.file)
            ? memberOf(from, use.name, from === use.from) : ""];
    });
}

/** Обращение, которое вело к объявлению, а теперь ведёт не туда. */
function movedLine(files, after) {
    const now = new Map(linesOf(after));
    const moved = linesOf(files).find(([place, target]) =>
        target && target !== now.get(place));

    return moved && `${moved[0]}: вело ${moved[1]}, стало ` +
        (now.get(moved[0]) || "никуда");
}

function indexOf(files, isOpen = () => true) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles(FILES.map(uriOf));

    for (const file of FILES) {
        if (isOpen(file)) {
            index.updateOpenModule(uriOf(file), files[file], 1);
        } else {
            index.updateExternalModule(uriOf(file), files[file], 1);
        }
    }

    return index;
}

/** Куда ведёт каждое имя проекта: место объявления — номером слова в файле. */
function linksOf(files) {
    const index = indexOf(files);
    const resolver = new RslScopeResolver(index);
    const names = new RslImporterNames(index);
    const tokensOf = file => index.getModule(uriOf(file)).syntax.tokens;
    const places = new Map(FILES.flatMap(file => tokensOf(file).map(
        (token, at) => [uriOf(file) + "@" + token.start, file + "#" + at]
    )));
    const placeOf = (uri, symbol) =>
        places.get(uri + "@" + symbol.selectionRange.start) || "встроенное";

    return FILES.map(file => tokensOf(file).map((token, at) => {
        const module = index.getModule(uriOf(file));

        if (token.kind !== "identifier") {
            return "";
        }

        const found = resolver
            .resolveAt(module.uri, module.symbolTree, token.start);

        if (found) {
            return placeOf(found.uri, found.symbol);
        }

        if (tokensOf(file)[at - 1]?.raw === ".") {
            return "ничего";
        }

        return tokensOf(file)[at + 1]?.raw === "("
            ? names.ownersOf(module.uri, token.value).slice().sort()
                .map(uri => placeOf(uri, index.getModule(uri).symbolTree
                    .children.find(({ name }) =>
                        name.toLowerCase() === token.value.toLowerCase())))
                .join()
            : "";
    }));
}

function applied(files, edit) {
    const result = { ...files };

    for (const file of FILES) {
        const lines = files[file].split("\n");
        const edits = Object.entries(edit.changes)
            .filter(([uri]) => sameUri(uri, uriOf(file)))
            .flatMap(([, items]) => items)
            .sort((left, right) =>
                right.range.start.character - left.range.start.character);

        for (const { range: { start, end }, newText } of edits) {
            lines[start.line] = lines[start.line].slice(0, start.character) +
                newText + lines[start.line].slice(end.character);
        }

        result[file] = lines.join("\n");
    }

    return result;
}

/** Правка и причина отказа; закрытые файлы читаются из памяти. */
async function rename(files, index, module, offset, newName) {
    const resolver = new RslScopeResolver(index);
    const referenceIndex = {
        getCandidateUris: async (_uri, uris) => uris.slice(),
        findCandidates: async (name, uris) => FILES
            .filter(file => uris.some(uri => sameUri(uri, uriOf(file))) &&
                files[file].toLowerCase().includes(name))
            .map(file => ({ uri: uriOf(file), source: files[file] }))
    };
    const early = findRslRenameConflict(
        module, index, resolver, offset, newName
    );

    if (early) {
        return { refusal: early };
    }

    try {
        const target = resolver
            .resolveAt(module.uri, module.symbolTree, offset);
        const edit = await buildRslRenameEdit(
            module, index, resolver, referenceIndex, offset, newName
        );

        return edit ? {
            edit,
            refusal: await findRslUsageConflict(
                index, referenceIndex, resolver, target.uri,
                target.symbol.selectionRange.start, edit, newName
            )
        } : { refusal: "нечего" };
    } catch (error) {
        assert.ok(error instanceof RslRenameRefusal, error.stack);

        return { refusal: error.message };
    }
}

test("случайные проекты: обращения ведут туда же", async () => {
    const projects = [];
    const count = { allowed: 0, refused: 0, needless: 0, edits: 0 };
    const seed = Number(process.env.RSL_F2_SEED || 7);

    for (let at = 0; at < PROJECTS; at++) {
        const random = randomFrom(seed * 1000003 + at);
        const files = randomProject(random);

        projects.push(Object.values(files).join());

        const open = new Set(FILES.filter(() => random() < 0.5));
        const home = FILES[Math.floor(random() * FILES.length)];

        open.add(home);

        const index = indexOf(files, file => open.has(file));
        const module = index.getModule(uriOf(home));
        const resolver = new RslScopeResolver(index);
        const places = module.syntax.tokens.filter(token =>
            token.kind === "identifier" && NAMES.includes(token.value) &&
            resolver.resolveAt(module.uri, module.symbolTree, token.start)
                ?.uri.startsWith("file:"));

        if (places.length === 0) {
            continue;
        }

        const { start, value } = places[Math.floor(random() * places.length)];
        const names = [...NAMES, "Later", "Fresh"].filter(name => name !== value);
        const newName = names[Math.floor(random() * names.length)];
        const { edit, refusal } = await rename(
            files, index, module, start, newName
        );
        const story = () => `проект ${at}: ${value} → ${newName} в ${home}, ` +
            `открыты ${[...open].join()}\n` + FILES
            .map(file => `--- ${file}\n${files[file]}`).join("");

        /* Открыты файлы или закрыты — правка и причина отказа те же. */
        const allOpen = indexOf(files);

        const again = await rename(
            files, allOpen, allOpen.getModule(module.uri), start, newName
        );
        const brief = item => item.refusal
            ? "отказ" : JSON.stringify(applied(files, item.edit));

        assert.strictEqual(
            brief(again), brief({ edit, refusal }),
            [refusal, again.refusal, story()].join("\n")
        );

        if (!edit) {
            count.refused++;
            continue;
        }

        const result = applied(files, edit);
        const moved = movedLine(files, result);
        const before = linksOf(files);
        const after = linksOf(result);

        /* `d.Rate()` без такого члена и раньше было ошибкой. */
        before.forEach((links, file) => links.forEach((link, word) => {
            if (link === "ничего") {
                after[file][word] = link;
            }
        }));

        const same = !moved &&
            JSON.stringify(before) === JSON.stringify(after);

        if (refusal) {
            count.refused++;
            count.needless += same ? 1 : 0;

            if (same && process.env.RSL_F2_SHOW) {
                console.log(refusal + "\n" + story());
            }
            continue;
        }

        count.allowed++;
        count.edits += Object.values(edit.changes).flat().length;

        assert.ok(!moved, moved + "\n" + story());

        if (!same) {
            const file = before.findIndex((links, number) =>
                JSON.stringify(links) !== JSON.stringify(after[number]));
            const word = before[file].findIndex((link, number) =>
                link !== after[file][number]);

            assert.fail(`${FILES[file]}, слово ${word}: вело ` +
                `${before[file][word]}, стало ${after[file][word]}\n` +
                story() + JSON.stringify(edit.changes));
        }
    }

    console.log("[METRIC] проектов " + PROJECTS + ", " + JSON.stringify(count));
    assertVaried(projects);
    /* Отказать всем — тоже «ничего не испортить». */
    assert.ok(count.allowed > PROJECTS / 4, "разрешено мало");
    assert.ok(count.needless < count.refused / 10, "много лишних отказов");
});

void runPlanned();
