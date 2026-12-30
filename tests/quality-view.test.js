"use strict";

/**
 * Вкладка с отчётом о качестве: показывает последний, о котором просили, в
 * каком бы порядке ни пришли ответы сервера.
 */

const assert = require("assert");
const Module = require("module");

const { test } = require("./helpers/suite");

const subscription = { dispose() {} };
const commands = new Map();
const messages = [];
let panel;
let editor;

const vscode = {
    ProgressLocation: { Window: 10 },
    ViewColumn: { Beside: -2, One: 1 },
    commands: {
        registerCommand(name, action) {
            commands.set(name, action);

            return subscription;
        }
    },
    window: {
        get activeTextEditor() { return editor; },
        withProgress: (_options, action) => action(),
        showInformationMessage: text => {
            messages.push(text);

            return Promise.resolve(undefined);
        },
        showErrorMessage: text => { messages.push(text); },
        createWebviewPanel() {
            panel = {
                title: "",
                webview: {
                    html: "", onDidReceiveMessage() {}, postMessage() {}
                },
                onDidDispose() {},
                reveal() {},
                dispose() {}
            };

            return panel;
        }
    },
    workspace: {
        onDidChangeTextDocument: () => subscription,
        onDidCloseTextDocument: () => subscription,
        registerTextDocumentContentProvider: () => subscription
    }
};
const load = Module._load;

Module._load = function (name, ...rest) {
    return name === "vscode" ? vscode : load.call(this, name, ...rest);
};

const { registerQualityView } = require("../client/out/qualityView");

/** Запросы, на которые сервер ещё не ответил: файл → ответ. */
const waiting = new Map();

registerQualityView({ subscriptions: [] }, {
    isClientReady: () => true,
    getClient: () => ({
        sendRequest: (_type, { textDocument }) =>
            new Promise((resolve, reject) =>
                waiting.set(textDocument.uri, { resolve, reject }))
    })
});

const answer = title => {
    const place = { line: 0, character: 0 };

    return {
        text: title,
        report: {
            scope: "file", uri: title, title, units: [], findings: [],
            range: { start: place, end: place }, limits: {},
            totals: { defects: 0, high: 0, medium: 0, low: 0 }
        }
    };
};

/** Попросить отчёт о файле; ответ придёт потом. */
function ask(file) {
    editor = {
        document: {
            languageId: "rsl", version: 1, uri: { toString: () => file }
        },
        selection: { active: { line: 0, character: 0 } }
    };

    return commands.get("rsl.quality.file")();
}

async function main() {
    await test("поздний ответ не вытесняет отчёт, который просили позже",
        async () => {
            const first = ask("a.mac");
            const second = ask("b.mac");

            waiting.get("b.mac").resolve(answer("b.mac"));
            await second;
            assert.match(panel.title, /b\.mac/u);

            waiting.get("a.mac").resolve(answer("a.mac"));
            await first;
            assert.match(panel.title, /b\.mac/u);
            assert.deepStrictEqual(messages, []);
        });

    await test("об ошибке прежнего запроса не сообщаем", async () => {
        const log = console.error;

        console.error = () => undefined;

        try {
            const first = ask("a.mac");
            const second = ask("b.mac");

            waiting.get("a.mac").reject(new Error("нет"));
            await first;
            assert.deepStrictEqual(messages, []);

            waiting.get("b.mac").reject(new Error("нет"));
            await second;
            assert.strictEqual(messages.length, 1);
        } finally {
            console.error = log;
        }
    });
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
