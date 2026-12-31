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
 *
 * Второй набор — программы, где в одной переменной бывают объекты двух
 * классов. Их судья выполняет программу: чей метод зовут на самом деле, видно
 * только так.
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
const { sampleCount } = require("./test-mode");

const PROJECTS = Number(process.env.RSL_F2_PROJECTS || sampleCount(1500));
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

const MACROS = ["Go", "Put", "Swap"];

/** Программа командами: её и печатают (printed), и выполняют (executed). */
function randomProgram(random) {
    const pick = items => items[Math.floor(random() * items.length)];
    const made = () => pick(["A()", "A()", "A()", "B()"]);
    const places = ["S", "S", "S", "T", "D.item", "Give()"];
    const forms = [
        place => [`${place}.Common();`],
        place => [`(${place}).Common();`],
        place => [`((${place})).Common();`],
        place => [`With (${place})`, "Common();", "End;"],
        place => [`With ((${place}))`, "Common();", "End;"],
        place => [`R2M(${place}, "Common");`],
        place => [`R2M((${place}), "Common");`]
    ];
    const block = (from, depth) => Array.from(
        { length: 1 + Math.floor(random() * 3) }, () => {
            const kind = random();
            /* Зовут только нижние макросы: иначе программа не кончится. */
            const next = MACROS.slice(from + 1);

            return kind < 0.25
                ? { put: pick(["S", "S", "T", "D.item"]), value: made() }
                : kind < 0.32
                    ? { put: pick(["S", "T"]), value: pick(places) }
                    : kind < 0.5 && next.length > 0
                        ? { call: pick(next), byName: random() < 0.3 }
                        : kind < 0.55
                            ? { note: pick(MACROS) }
                            : kind < 0.68 && depth < 2
                                ? {
                                    branch: block(from, depth + 1),
                                    other: random() < 0.5 &&
                                        block(from, depth + 1)
                                }
                                : kind < 0.75 && depth < 2
                                    ? { loop: block(from, depth + 1) }
                                    : { use: pick(places), form: pick(forms) };
        });

    return MACROS.map((_name, at) => [
        ...block(at, 0), { use: pick(places), form: pick(forms) }
    ]);
}

/** Текст программы; у каждого обращения запоминается строка с именем. */
function printed(program) {
    const lines = ["Import one;", "Var S;", "Var D = Box();",
        "Macro Give()", "return S;", "End;"];
    const print = commands => commands.forEach(item => {
        if (item.use) {
            const form = item.form(item.use);

            item.line = lines.length +
                form.findIndex(line => line.includes("Common"));
            lines.push(...form);
        } else if (item.put) {
            lines.push(`${item.put} = ${item.value};`);
        } else if (item.call) {
            lines.push(item.byName
                ? `ExecMacro("${item.call}");` : `${item.call}();`);
        } else if (item.note) {
            lines.push(`println("${item.note}");`);
        } else if (item.loop) {
            lines.push("While (p)");
            print(item.loop);
            lines.push("End;");
        } else {
            lines.push("If (p)");
            print(item.branch);

            if (item.other) {
                lines.push("Else");
                print(item.other);
            }

            lines.push("End;");
        }
    });

    program.forEach((commands, at) => {
        lines.push(`Macro ${MACROS[at]}(p)`, "Var T;");
        print(commands);
        lines.push("End;");
    });

    return lines.join("\n") + "\n";
}

/** Объекты каких классов дошли до обращений: строка → классы. */
function executed(program, random) {
    const seen = new Map();
    const shared = {};
    const run = (name) => {
        const local = {};
        const homeOf = place => place === "T" ? local : shared;
        const valueOf = place => place === "Give()"
            ? shared.S : homeOf(place)[place];
        const perform = commands => commands.forEach(item => {
            if (item.use) {
                const found = valueOf(item.use);

                seen.set(item.line, (seen.get(item.line) || new Set())
                    .add(found));
            } else if (item.put) {
                homeOf(item.put)[item.put] = /^[AB]\(\)$/u.test(item.value)
                    ? item.value[0] : valueOf(item.value);
            } else if (item.call) {
                run(item.call);
            } else if (item.loop) {
                for (let left = Math.floor(random() * 4); left > 0; left--) {
                    perform(item.loop);
                }
            } else if (item.branch) {
                perform(random() < 0.5 ? item.branch : item.other || []);
            }
        });

        perform(program[MACROS.indexOf(name)]);
    };

    for (let round = 0; round < 60; round++) {
        /* Макрос запускают и сам по себе, и после других. */
        if (round % 5 === 0) {
            Object.keys(shared).forEach(key => delete shared[key]);
        }

        run(MACROS[Math.floor(random() * MACROS.length)]);
    }

    return seen;
}

test("случайные программы: у объекта другого класса имя не меняется", async () => {
    const count = { allowed: 0, refused: 0, needless: 0, renamed: 0 };
    const programs = [];
    const classOf = name => `Class ${name}()\nMacro Common()\nEnd;\nEnd;\n`;
    const one = classOf("A") + classOf("B") + "Class Box()\nVar item;\nEnd;\n";
    const seed = Number(process.env.RSL_F2_SEED || 7);

    for (let at = 0; at < PROJECTS; at++) {
        const random = randomFrom(seed * 1000033 + at);
        const program = randomProgram(random);
        const files = { one, two: printed(program), three: "", four: "" };
        const seen = executed(program, random);
        const owner = random() < 0.5 ? "A" : "B";
        const index = indexOf(files, file => file === "one" || random() < 0.5);
        const { edit, refusal } = await rename(
            files, index, index.getModule(uriOf("one")),
            one.indexOf("Common", one.indexOf(`Class ${owner}`)), "Fresh"
        );

        programs.push(files.two);

        const lines = edit ? applied(files, edit).two.split("\n") : [];
        const broken = [...seen].find(([line, classes]) => [...classes]
            .some(name => name && lines[line] !== undefined &&
                lines[line].includes("Fresh") !== (name === owner)));

        if (refusal) {
            count.refused++;
            count.needless += edit && !broken ? 1 : 0;

            if (edit && !broken && process.env.RSL_F2_SHOW) {
                console.log(refusal + "\n" + files.two);
            }
            continue;
        }

        count.allowed++;
        count.renamed += lines.filter(line => line.includes("Fresh")).length;
        assert.ok(!broken, broken && `программа ${at}: ${owner}.Common, строка ` +
            `${broken[0] + 1}, там бывают ${[...broken[1]].join()}\n` +
            lines.map((line, row) => `${row + 1} ${line}`).join("\n"));
    }

    console.log("[METRIC] программ " + PROJECTS + ", " + JSON.stringify(count));
    assertVaried(programs);
    assert.ok(count.allowed > PROJECTS / 10, "разрешено мало");
});

void runPlanned();
