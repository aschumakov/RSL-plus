"use strict";

/**
 * Порядок предков один у всех ответов.
 *
 * Подсказка после точки, Hover и переход обязаны назвать одно и то же
 * объявление. При двух базах это не само собой: обход в ширину и в глубину
 * находят разные. Ближе к классу — значит раньше.
 *
 *     TChild ── TLeft ── TTop.CodeX: String
 *          └── TRight.CodeX: Integer
 */

const assert = require("assert");

const serverModulePath = require.resolve("../server/out/server");

require.cache[serverModulePath] = {
    id: serverModulePath,
    filename: serverModulePath,
    loaded: true,
    exports: {
        getTree: () => [],
        GetFileByNameRequest: () => undefined
    }
};

const {
    CompletionItemKind
} = require("../server/node_modules/vscode-languageserver");
const {
    BuiltinCatalog
} = require("../server/out/builtins/builtinSymbol");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { getRslMemberSet } = require("../server/out/analysis/memberSet");

const property = (name, typeName) => ({
    name, typeName, kind: CompletionItemKind.Property, summary: ""
});
const type = (name, bases, children = []) => ({
    name, bases, children, kind: CompletionItemKind.Class, typeName: name,
    summary: ""
});
const catalog = new BuiltinCatalog([
    type("TTop", [], [property("CodeX", "String"), property("Far", "Date")]),
    type("TLeft", ["TTop"]),
    type("TRight", [], [property("CodeX", "Integer")]),
    type("TChild", ["TLeft", "TRight"])
]);

function stand(source) {
    const uri = "file:///d:/project/main.mac";
    const index = new WorkspaceIndex();
    const module = index.updateOpenModule(uri, source, 1);
    const resolver = new RslScopeResolver(index, catalog);

    return {
        uri,
        module,
        resolver,
        typeAt: marker => resolver.resolveAt(
            uri, module.symbolTree, source.indexOf(marker) + marker.length - 1
        )?.symbol.typeName.toLowerCase()
    };
}

{
    const source = "Macro T()\n  var obj: TChild;\n  obj.CodeX;\n  obj.Far;\nEnd;\n";
    const { uri, module, resolver, typeAt } = stand(source);
    const listed = resolver.getCompletions(
        uri, module.symbolTree, source.indexOf("obj.") + 4
    ).filter(item => item.label === "CodeX");
    const level = getRslMemberSet("TChild", { resolver, uri, imports: [] })
        .levels.find(item => item.value.symbol.children
            .some(child => child.name === "CodeX"));

    assert.strictEqual(typeAt("obj.CodeX"), "integer", "разрешение члена");
    assert.strictEqual(listed.length, 1);
    assert.ok(/integer/iu.test(JSON.stringify(listed[0])), "подсказка");
    assert.strictEqual(level.value.symbol.name, "TRight", "состав класса");
    assert.strictEqual(typeAt("obj.Far"), "date", "дальний предок");
    console.log("[OK] подсказка, разрешение и состав называют одно объявление");
}

{
    const { typeAt } = stand(
        "Class (TChild) Mine\n  Macro Get()\n    return CodeX;\n  End;\nEnd;\n"
    );

    assert.strictEqual(typeAt("return CodeX"), "integer");
    console.log("[OK] унаследованный член без получателя — тот же");
}

{
    const { typeAt } = stand(
        "Class (B) A\n  var x: Integer;\nEnd;\nClass (A) B\n  var y: String;\nEnd;\n" +
        "Macro T()\n  var a: A;\n  a.y;\n  a.none;\nEnd;\n"
    );

    assert.strictEqual(typeAt("a.y"), "string");
    assert.strictEqual(typeAt("a.none"), undefined);
    console.log("[OK] базы по кругу обход не зацикливают");
}
