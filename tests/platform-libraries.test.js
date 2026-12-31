"use strict";

/**
 * Встроенные библиотеки `.d32`: Import с расширением и без него, страница
 * справки по переходу и отсутствие ложных сообщений.
 */

const assert = require("assert");
const { CompletionItemKind } = require("../server/node_modules/vscode-languageserver");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    buildLocalRslDiagnostics,
    buildWorkspaceRslDiagnostics
} = require("../server/out/diagnostics");
const {
    PlatformModuleCatalog
} = require("../server/out/builtins/platformModuleCatalog");
const {
    rslLibraryPage,
    rslLibrarySymbolLocation
} = require("../server/out/builtins/platformPage");
const {
    platformReference
} = require("../server/out/builtins/platformReference");
const { getDefaults } = require("../server/out/defaults");
const {
    resolveRslImportContext
} = require("../server/out/analysis/resolvedImportContext");
const {
    buildRslPlatformModuleDiagnostics
} = require("../server/out/diagnostics/platformModuleDiagnostics");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { createCompletionRegistry } = require("./completion-harness");
const { plan: test, runPlanned } = require("./helpers/suite");
const modules = require("../platform-modules/index.json").modules;

const ROOT = "file:///d:/lib/";
const MAIN = ROOT + "main.mac";
const NEVER = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined })
};

async function catalog(names = Object.keys(modules)) {
    const result = new PlatformModuleCatalog({ log: () => undefined });

    await result.ensureModules(names);

    return result;
}

/** Контекст файла с такими Import; files — остальные файлы проекта. */
async function contextOf(source, files = []) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, ...files.map(name => ROOT + name)]);
    files.forEach(name => index.updateExternalModule(
        ROOT + name, "Macro Own()\nEnd;\n", 1));
    index.updateOpenModule(MAIN, source, 1);

    return resolveRslImportContext(index, MAIN, {
        platformModules: await catalog()
    });
}

/** Куда ведёт переход с конца marker: модуль и строка страницы. */
async function follow(source, marker, options = {}) {
    const stand = createCompletionRegistry({
        uri: MAIN,
        source,
        platform: await catalog(),
        canOpenLibraryPages: options.canOpen !== false,
        definitionProvider: {
            findImportDefinition: async () => null,
            findDynamicDefinition: async () => null,
            createObjectLocationByUri: async uri => ({ uri, range: null })
        }
    });
    const answer = await stand.handlers[options.handler || "definition"]({
        textDocument: { uri: MAIN },
        position: stand.document.positionAt(
            source.indexOf(marker) + marker.length)
    }, NEVER);

    if (!answer) {
        return null;
    }

    const module = decodeURIComponent(new URL(answer.uri).search.slice(1));
    const { start, end } = answer.range;

    return {
        uri: answer.uri,
        module,
        line: start.line,
        name: rslLibraryPage(module).text.split("\n")[start.line]
            .slice(start.character, end.character)
    };
}

test("osfile и osfile.d32 — один известный модуль", async () => {
    for (const written of ["osfile", "OsFile", "\"osfile.d32\""]) {
        const context = await contextOf("Import " + written + ";\n");

        assert.strictEqual(context.completeness, "complete", written);
        assert.strictEqual(context.directImports[0].kind, "platform", written);
        assert.deepStrictEqual(
            context.visiblePlatformModules.map(name => name.toLowerCase()),
            ["osfile"]
        );
    }
});

test("файл проекта главнее одноимённой библиотеки", async () => {
    const own = await contextOf("Import prnfrm;\n", ["prnfrm.mac"]);

    assert.strictEqual(own.directImports[0].kind, "workspace");
    assert.deepStrictEqual(own.visiblePlatformModules, []);

    /* Расширение написано — речь о библиотеке. */
    const library = await contextOf("Import \"prnfrm.d32\";\n", ["prnfrm.mac"]);

    assert.strictEqual(library.directImports[0].kind, "platform");
});

test("чужая библиотека и прокладка оставляют контекст неполным", async () => {
    const foreign = await contextOf("Import \"nosuchlib.d32\";\n");

    assert.strictEqual(foreign.directImports[0].kind, "missing");
    assert.strictEqual(foreign.completeness, "opaque");
    /* iabs загружает другую библиотеку, и её имена неизвестны. */
    assert.strictEqual(
        (await contextOf("Import iabs;\n")).completeness,
        "opaque"
    );
});

test("библиотеку без документации по общему имени не советуют", async () => {
    const index = new WorkspaceIndex();
    const platform = await catalog();
    const resolver = new RslScopeResolver(index, getDefaults(), platform);
    const module = index.updateOpenModule(
        MAIN,
        "Macro Run()\n  Var a = iif(1, 2, 3);\n" +
            "  Var b = RsdCommand(\"\");\nEnd;\n",
        1
    );

    assert.deepStrictEqual(
        buildRslPlatformModuleDiagnostics(module, resolver, {
            platformModules: platform,
            visibleModules: []
        }).map(item => item.data.name),
        ["RsdCommand"]
    );
});

test("имя модуля без Import не видно, а с Import работает", async () => {
    const platform = await catalog();
    /** Имена, про которые сказано «модуль не подключён», и типы остальных. */
    const look = async (importText, body) => {
        const index = new WorkspaceIndex();
        const source = importText + "Macro Go()\n" + body + "\nEnd;\n";
        const module = index.updateOpenModule(MAIN, source, 1);
        const context = resolveRslImportContext(index, MAIN, {
            platformModules: platform
        });
        const resolver = new RslScopeResolver(index, getDefaults(), platform);

        return {
            missing: buildRslPlatformModuleDiagnostics(module, resolver, {
                platformModules: platform,
                visibleModules: context.visiblePlatformModules
            }).map(item => item.data.moduleName + "." + item.data.name),
            resolves: marker => resolver.resolveAt(
                MAIN, module.symbolTree, source.indexOf(marker) + marker.length - 1
            )?.symbol.name
        };
    };
    const cases = [
        ["prnfrm", "Var f = TRepForm();\nf.Write();", "TRepForm", ".Write"],
        ["RCW", "Var f = TRslChanel();\nf.Connect();", "TRslChanel", ".Connect"],
        ["RCW", "Var f = TRsAxServer();\nf.CreateComObject();", "TRsAxServer",
            ".CreateComObject"],
        ["RCW", "Var f = TRcwHost();\nf.AddModule();", "TRcwHost", ".AddModule"],
        ["RCW", "Var f = GetObjProps(Null);\nf.Size;", "GetObjProps", ".Size"],
        ["rslx", "Var f = TRslEvHandler();\nf.Clear();", "TRslEvHandler", ""],
        ["rslx", "Var f = ActiveX(\"a\");", "ActiveX", ""],
        /* В ядре они лежат в таблице rslx, рядом с ActiveX. */
        ["rslx", "Var f = ClrObj(\"a\", \"b\");", "ClrObj", ""],
        ["rslx", "Var f = MakeMoney(1, 2, 3);", "MakeMoney", ""],
        ["rsd", "Print(RSDBP_OUT);", "RSDBP_OUT", ""]
    ];

    for (const [name, body, used, member] of cases) {
        assert.strictEqual(getDefaults().find(used), undefined, used);

        const without = await look("", body);

        assert.deepStrictEqual(without.missing, [name + "." + used]);
        assert.strictEqual(without.resolves(used), undefined, used);

        const imported = await look("Import " + name + ";\n", body);

        assert.deepStrictEqual(imported.missing, [], used);
        assert.strictEqual(imported.resolves(used), used);

        if (member) {
            assert.strictEqual(imported.resolves(member), member.slice(1));
        }
    }

    /* rcw и rsd сами дают имена rslx: так пишут и руководство, и поставка. */
    for (const name of ["rcw", "rsd"]) {
        assert.deepStrictEqual(
            (await look(`Import ${name};\n`, "ActiveX(\"a\");")).missing, []);
    }
});

test("переход открывает страницу модуля и строку имени", async () => {
    const source = [
        "Import osfile, \"trsl.d32\", rsd, BankInter;",
        "Macro Run()",
        "  Var rs = RsdRecordset(\"\");",
        "  FileFindFirst(\"*\");",
        "  rs.MoveNext();",
        "  Return SubStr(\"abc\", 1);",
        "End;",
        ""
    ].join("\n");

    for (const [marker, module] of [
        ["Import osf", "osfile"],
        ["\"trs", "trsl"],
        ["BankInt", "BankInter"]
    ]) {
        const found = await follow(source, marker);

        assert.strictEqual(found?.module, module, marker);
        assert.strictEqual(found.line, 0);
    }

    for (const [marker, module, name] of [
        ["FileFindFi", "osfile", "FileFindFirst"],
        ["= RsdRec", "rsd", "RsdRecordset"],
        ["rs.MoveN", "rsd", "MoveNext"],
        ["SubSt", "", "SubStr"]
    ]) {
        const found = await follow(source, marker);

        assert.strictEqual(found?.module, module, marker);
        assert.strictEqual(found.name, name);
        assert.ok(found.line > 0);
    }

    assert.strictEqual(
        (await follow(source, "\n  r", { handler: "typeDefinition" }))?.name,
        "RsdRecordset"
    );
});

test("редактору без страниц справки адрес не отдаётся", async () => {
    const source = "Import osfile;\nFileFindClose();\n";

    for (const marker of ["Import osf", "FileFindCl"]) {
        assert.strictEqual(
            await follow(source, marker, { canOpen: false }), null);
    }
});

test("у каждого имени платформы есть строка на странице", async () => {
    const platform = await catalog();
    const missing = [];
    const check = (module, symbol) => {
        for (const item of [symbol, ...symbol.children]) {
            const place = rslLibrarySymbolLocation(module, item);
            const line = place && rslLibraryPage(module).text
                .split("\n")[place.range.start.line];

            if (!line?.toLowerCase().includes(item.name.toLowerCase())) {
                missing.push(module + ": " + item.name);
            }
        }
    };

    /* Страница разбивается на строки для каждого имени: берём библиотеки. */
    for (const [name, entry] of Object.entries(modules)) {
        if (!entry.library) {
            continue;
        }

        const body = require("../platform-modules/" + entry.file);

        for (const item of [
            ...body.classes, ...body.procedures,
            ...body.constants || [], ...body.variables || []
        ]) {
            check(name, platform.findSymbol([name], item.name).symbol);
        }
    }

    for (const name of ["SubStr", "TArray", "V_STRING", "{curdate}"]) {
        check("", getDefaults().findSymbol(name));
    }

    assert.deepStrictEqual(missing, []);
    assert.strictEqual(rslLibraryPage("nosuchmodule"), undefined);
    assert.strictEqual(
        getDefaults().findSymbol("TArray").kind, CompletionItemKind.Class);
});

test("страница сообщений RSL открывается по своему адресу", () => {
    const { text } = rslLibraryPage("#messages");

    assert.match(text, /«переопределение идентификатора»[^]*Private/u);
    assert.ok(text.split("\n").every(line => !line || line.startsWith("//") ||
        line.startsWith("    //")), "страница — одни комментарии");
});

test("rsl_find отвечает по имени библиотеки", () => {
    for (const query of ["osfile", "OSFILE.d32"]) {
        const text = platformReference(query).join("\n");

        assert.match(text, /^# модуль платформы osfile \(нужен Import osfile\): библиотека osfile\.d32$/mu);
        assert.match(text, /^ {2}FileFindFirst\(/mu);
    }
});

test("osfile и osfile.d32 рядом: повтор, пока своего osfile.mac нет", async () => {
    const platform = await catalog();
    const found = (imports, files = []) => {
        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([MAIN, ...files.map(name => ROOT + name)]);

        const module = index.updateOpenModule(MAIN, `Import ${imports};\n`, 1);

        return [
            ...buildLocalRslDiagnostics(module, index, {}),
            ...buildWorkspaceRslDiagnostics(
                module, index, {}, undefined,
                new RslScopeResolver(index, undefined, platform)
            )
        ].map(item => item.code).filter(code => /^duplicate/u.test(code));
    };

    for (const [expected, imports, files] of [
        [["duplicate-import"], 'osfile, "osfile.d32"'],
        [["duplicate-import"], '"OSFILE.D32", osfile'],
        [["duplicate-import"], '"osfile.d32", "osfile.d32"'],
        [["duplicate-import", "duplicate-import"],
            'osfile, "osfile.d32", "osfile.d32"'],
        [["duplicate-import-basename"], 'osfile, "osfile.d32"', ["osfile.mac"]],
        [["duplicate-import-basename"], 'mine, "mine.d32"'],
        /* Модуль платформы без `.d32` — не библиотека. */
        [["duplicate-import-basename"], 'PTInter, "PTInter.d32"'],
        /* Разные файлы проекта: чем это грозит, неизвестно. */
        [[], '"lib.mac", "lib.inc"', ["lib.mac", "lib.inc"]]
    ]) {
        assert.deepStrictEqual(found(imports, files), expected, imports);
    }
});

test("в сообщении имя библиотеки без приписанного .mac", async () => {
    const platform = await catalog();
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    const messagesOf = imports => {
        const module = index.updateOpenModule(MAIN, `Import ${imports};\n`, 1);

        return [
            ...buildLocalRslDiagnostics(module, index, {}),
            ...buildWorkspaceRslDiagnostics(
                module, index, {}, undefined,
                new RslScopeResolver(index, undefined, platform)
            )
        ].map(item => item.message);
    };

    for (const [imports, name] of [
        ['osfile, "osfile.d32"', "osfile.d32"],
        ['"osfile.d32", "osfile.d32"', "osfile.d32"],
        ['"OsFile.d32", osfile', "osfile.mac"],
        ["mine, mine", "mine.mac"]
    ]) {
        const messages = messagesOf(imports);

        assert.ok(
            messages.includes(`Модуль ${name} импортирован повторно`),
            imports + ": " + messages.join("; ")
        );
        assert.doesNotMatch(messages.join(), /\.d32\.mac/iu, imports);
    }
});

test("справка: Import при своём одноимённом файле и отсутствие документации", async () => {
    const answer = (query, hasFile) =>
        platformReference(query, hasFile).join("\n");
    const own = name => name.toLowerCase() === "osfile";

    assert.match(answer("osfile"), /нужен Import osfile\)/u);

    for (const query of ["osfile", "osfile.d32", "FileFindFirst"]) {
        const text = answer(query, own);

        assert.match(text, /нужен Import "osfile\.d32"\)/u, query);
        assert.match(text, /документации у библиотеки нет/u, query);
        assert.doesNotMatch(text, /Import osfile\b/u, query);
    }

    assert.doesNotMatch(answer("RsdRecordset"), /документации у библиотеки нет/u);
    assert.match(rslLibraryPage("prnfrm").text, /подключайте Import "prnfrm\.d32"/u);

    /* Наведение и подсказки берут описание из самого символа. */
    const platform = await catalog();
    const noted = (module, name) => JSON.stringify(
        platform.findSymbol([module], name).symbol.completionItem.documentation
    ).includes("предположительны");

    assert.ok(noted("osfile", "FileFindFirst"));
    assert.ok(noted("unzip", "TZipFile"));
    assert.ok(!noted("rsd", "RsdRecordset"));
});

runPlanned();
