// Минимальный LSP-клиент: ведёт себя как агент (Claude Code), без initializationOptions.
// node lsp-probe.js <server.js> <root> <decode: cp1251|utf8>
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const [serverJs, root, decodeMode = "cp1251", shim = "no"] = process.argv.slice(2);
const t0 = Date.now();
const ms = () => (Date.now() - t0) + "ms";
const proc = spawn(process.execPath, [serverJs, "--stdio"], { stdio: ["pipe", "pipe", "pipe"] });
proc.stderr.on("data", d => process.stderr.write("[stderr] " + d));

let buf = Buffer.alloc(0), nextId = 1;
const pending = new Map();
const notes = [];
function send(msg) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...msg }), "utf8");
    proc.stdin.write("Content-Length: " + body.length + "\r\n\r\n");
    proc.stdin.write(body);
}
function request(method, params) {
    const id = nextId++;
    send({ id, method, params });
    return new Promise(res => pending.set(id, { res, at: Date.now(), method }));
}
const serverRequests = {};
proc.stdout.on("data", chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const len = +/Content-Length: (\d+)/i.exec(buf.slice(0, sep).toString())[1];
        if (buf.length < sep + 4 + len) return;
        const msg = JSON.parse(buf.slice(sep + 4, sep + 4 + len).toString("utf8"));
        buf = buf.slice(sep + 4 + len);
        if (msg.id !== undefined && msg.method) {
            serverRequests[msg.method] = (serverRequests[msg.method] || 0) + 1;
            // Агентский клиент: на конфигурацию отвечает пусто, остальное подтверждает.
            send({ id: msg.id, result: msg.method === "workspace/configuration" ? (msg.params.items || []).map(() => null) : null });
        } else if (msg.id !== undefined) {
            const p = pending.get(msg.id); pending.delete(msg.id);
            p && p.res({ result: msg.result, error: msg.error, ms: Date.now() - p.at });
        } else {
            notes.push({ at: ms(), method: msg.method, params: msg.params });
        }
    }
});

const uriOf = f => pathToFileURL(path.join(root, f)).href;
function textOf(f) {
    const bytes = fs.readFileSync(path.join(root, f));
    return new TextDecoder(decodeMode === "utf8" ? "utf-8" : "windows-1251").decode(bytes);
}
const short = loc => loc && (decodeURIComponent(loc.uri || loc.targetUri).replace(/^.*rsmacro\//i, "") + ":" + ((loc.range || loc.targetSelectionRange).start.line + 1));

(async () => {
    const init = await request("initialize", {
        processId: process.pid,
        rootUri: pathToFileURL(root).href,
        workspaceFolders: [{ uri: pathToFileURL(root).href, name: "rsmacro" }],
        capabilities: { textDocument: { definition: {}, references: {}, hover: {}, documentSymbol: { hierarchicalDocumentSymbolSupport: true }, publishDiagnostics: {} }, workspace: { symbol: {}, configuration: true, workspaceFolders: true } }
    });
    console.log("initialize", init.ms + "ms", "providers:", Object.keys(init.result.capabilities).filter(k => /Provider$/.test(k)).join(","));
    send({ method: "initialized", params: {} });

    const file = "cb/pmterror.mac";
    if (shim === "shim") {
        send({ method: "clientReady", params: null });
        send({ method: "activeDocumentChanged", params: { uri: uriOf(file) } });
    }
    send({ method: "textDocument/didOpen", params: { textDocument: { uri: uriOf(file), languageId: "rsl", version: 1, text: textOf(file) } } });

    // Строка 434 (0-based 433): stat = CheckUnusualCoreOperation (...)
    const pos = { line: 433, character: 20 };
    const def = await request("textDocument/definition", { textDocument: { uri: uriOf(file) }, position: pos });
    console.log("definition", def.ms + "ms", JSON.stringify((Array.isArray(def.result) ? def.result : [def.result]).map(short)), def.error ? JSON.stringify(def.error) : "");

    const hover = await request("textDocument/hover", { textDocument: { uri: uriOf(file) }, position: pos });
    console.log("hover", hover.ms + "ms", JSON.stringify(hover.result && hover.result.contents).slice(0, 300));

    const syms = await request("textDocument/documentSymbol", { textDocument: { uri: uriOf(file) } });
    console.log("documentSymbol", syms.ms + "ms", (syms.result || []).length, "top-level");

    for (const q of ["CheckUnusualCoreOperation", "PaymentObj"]) {
        const ws = await request("workspace/symbol", { query: q });
        console.log("workspace/symbol " + q, ws.ms + "ms", (ws.result || []).length, "hits", JSON.stringify((ws.result || []).slice(0, 3).map(s => s.name + "@" + short(s.location))));
    }

    const refs = await request("textDocument/references", { textDocument: { uri: uriOf(file) }, position: pos, context: { includeDeclaration: true } });
    console.log("references", refs.ms + "ms", (refs.result || []).length, "hits", JSON.stringify((refs.result || []).slice(0, 5).map(short)), refs.error ? JSON.stringify(refs.error) : "");

    if (shim === "shim") {
        for (let i = 0; i < 60; i++) {
            const st = await request("rsl/serverStatus", null);
            const w = await request("workspace/symbol", { query: "CheckUnusualCoreOperation" });
            if (i % 5 === 0 || (w.result || []).length) console.log("t=" + ms(), "ws hits", (w.result || []).length, JSON.stringify(st.result).slice(0, 400));
            if ((w.result || []).length) break;
            await new Promise(r => setTimeout(r, 5000));
        }
        const def2 = await request("textDocument/definition", { textDocument: { uri: uriOf(file) }, position: pos });
        console.log("definition after warmup", def2.ms + "ms", JSON.stringify((Array.isArray(def2.result) ? def2.result : [def2.result]).map(short)));
        const refs2 = await request("textDocument/references", { textDocument: { uri: uriOf(file) }, position: pos, context: { includeDeclaration: true } });
        console.log("references after warmup", refs2.ms + "ms", (refs2.result || []).length, JSON.stringify((refs2.result || []).slice(0, 6).map(short)));
        const hv = await request("textDocument/hover", { textDocument: { uri: uriOf(file) }, position: pos });
        console.log("hover after warmup", hv.ms + "ms", JSON.stringify(hv.result && hv.result.contents).slice(0, 300));
    }
    // Повтор после прогрева: сколько стоит второй раз.
    const ws2 = await request("workspace/symbol", { query: "CheckUnusualCoreOperation" });
    console.log("workspace/symbol again", ws2.ms + "ms", (ws2.result || []).length, "hits");

    await new Promise(r => setTimeout(r, 3000));
    const diag = notes.filter(n => n.method === "textDocument/publishDiagnostics" && n.params.uri === uriOf(file)).pop();
    const ds = diag ? diag.params.diagnostics : [];
    console.log("diagnostics for opened file:", ds.length, "errors:", ds.filter(d => d.severity === 1).length, JSON.stringify(ds.filter(d => d.severity === 1).slice(0, 5).map(d => (d.range.start.line + 1) + " " + d.code + " " + d.message)));
    console.log("server->client requests:", JSON.stringify(serverRequests));
    const custom = {};
    notes.forEach(n => custom[n.method] = (custom[n.method] || 0) + 1);
    console.log("notifications:", JSON.stringify(custom));
    const logs = notes.filter(n => n.method === "window/logMessage").map(n => n.params.message).filter(m => /кэш|cache|хранилищ|catalog|persist/i.test(m)).slice(0, 5);
    console.log("storage-related logs:", JSON.stringify(logs));

    await request("shutdown", null);
    send({ method: "exit" });
    setTimeout(() => process.exit(0), 500);
})();
