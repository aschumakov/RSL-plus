import {
    commands,
    env,
    ProgressLocation,
    window,
    type ExtensionContext,
    type OutputChannel
} from "vscode";

import {
    claudePluginHome,
    claudeRunner,
    connectClaudePlugin,
    findClaudeCli,
    manualClaudeCommands,
    syncClaudePlugin
} from "../claudePlugin";

/* Окно вывода одно на окно VS Code, а не новое при каждом запуске. */
let claudeChannel: OutputChannel | undefined;

export function registerConnectClaude(context: ExtensionContext): void {
    /* Плагин Claude Code — в постоянный каталог, той же версии, что расширение. */
    void syncClaudePlugin(context.extensionPath).catch(() => undefined);
    context.subscriptions.push(
        commands.registerCommand("rsl.connectClaude", () =>
            connectClaudeCommand(context.extensionPath))
    );
}

/** Команда «RSL: Подключить к Claude Code». */
async function connectClaudeCommand(extensionPath: string): Promise<void> {
    const home = claudePluginHome();

    try {
        await syncClaudePlugin(extensionPath, home);
    } catch (error) {
        void window.showErrorMessage(
            "RSL: не удалось записать плагин в " + home + ": " + String(error)
        );
        return;
    }

    const cli = findClaudeCli();

    if (!cli) {
        const copy = "Скопировать команды";
        const choice = await window.showWarningMessage(
            "RSL: Claude Code не найден. Выполните в терминале две команды — " +
            "они подключат плагин из " + home + ".",
            copy
        );

        if (choice === copy) {
            await env.clipboard.writeText(manualClaudeCommands(home));
        }
        return;
    }

    const channel = claudeChannel ??=
        window.createOutputChannel("RSL-plus: Claude Code");
    channel.show(true);
    channel.appendLine("claude: " + cli);

    try {
        const message = await window.withProgress(
            {
                location: ProgressLocation.Notification,
                title: "RSL: подключение плагина к Claude Code…"
            },
            () => connectClaudePlugin(
                claudeRunner(cli),
                home,
                line => channel.appendLine(line)
            )
        );
        void window.showInformationMessage("RSL: " + message);
    } catch (error) {
        void window.showErrorMessage(
            "RSL: " + (error instanceof Error ? error.message : String(error)) +
            ". Подробности — в окне вывода «RSL-plus: Claude Code»."
        );
    }
}
