"use strict";

/*
 * Команды расширения: каждая из package.json обязана появиться при запуске.
 *
 * Регистрация разложена по файлам, и забытый вызов компилятор не заметит —
 * пользователь увидит «command not found».
 */

const assert = require("assert");
const Module = require("module");

const registered = new Set();
const subscription = { dispose() {} };
/** Любое неизвестное свойство VS Code — функция, возвращающая подписку. */
const stub = own => new Proxy(own, {
    get: (target, name) => name in target
        ? target[name]
        : /^[A-Z]/u.test(String(name))
            ? class {}
            : () => subscription
});
const vscode = stub({
    commands: stub({
        registerCommand(name) {
            assert.ok(!registered.has(name), "команда дважды: " + name);
            registered.add(name);

            return subscription;
        }
    }),
    window: stub({
        activeTextEditor: undefined,
        createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} })
    }),
    workspace: stub({
        workspaceFolders: undefined,
        getConfiguration: () => ({
            get: (_name, value) => value,
            inspect: () => undefined
        })
    }),
    StatusBarAlignment: { Right: 2 }
});
let started = 0;
const languageClient = {
    TransportKind: { ipc: 1 },
    LanguageClient: class {
        onNotification() { return subscription; }
        sendNotification() { return Promise.resolve(); }
        sendRequest() { return Promise.resolve(undefined); }
        start() { started++; return Promise.resolve(); }
        stop() { return Promise.resolve(); }
    }
};
const load = Module._load;

Module._load = function (name, ...rest) {
    if (name === "vscode") {
        return vscode;
    }

    if (name === "vscode-languageclient/node") {
        return languageClient;
    }

    /* Плагин Claude Code при запуске пишется в профиль: тесту это не нужно. */
    if (name.endsWith("claudePlugin")) {
        return stub({ syncClaudePlugin: () => Promise.resolve() });
    }

    return load.call(this, name, ...rest);
};

const { activate, deactivate } = require("../client/out/extension");
const { contributes } = require("../package.json");

activate({
    subscriptions: [],
    extensionPath: __dirname,
    storageUri: undefined,
    asAbsolutePath: name => name
});

const missing = contributes.commands
    .map(({ command }) => command)
    .filter(command => !registered.has(command));

assert.deepStrictEqual(missing, []);
assert.strictEqual(started, 1);
console.log("[OK] зарегистрированы все команды: " + contributes.commands.length);

deactivate().then(() => console.log("[OK] остановка дожидается сервера"));
