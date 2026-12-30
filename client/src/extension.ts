import type { ExtensionContext } from "vscode";

import { registerClearIndex, removeLegacyIndexCache } from "./commands/clearIndex";
import { registerConnectClaude } from "./commands/connectClaude";
import { registerGenerateStub } from "./commands/generateStub";
import { registerInspectors } from "./commands/inspectors";
import { registerNavigation } from "./commands/navigation";
import { registerStructuralCommands } from "./commands/structuralSearch";
import { registerRslDependencyView } from "./dependencyView";
import { registerEditorCommands } from "./editorCommands";
import { registerLibraryPages } from "./libraryPage";
import { registerMacroList } from "./macroList";
import { registerQualityView } from "./qualityView";
import {
    serverEnvironment,
    startLanguageClient,
    stopLanguageClient
} from "./serverConnection";

/** Точка входа расширения. */
export function activate(context: ExtensionContext): void {
    /*
     * Локальные команды редактора регистрируются до создания language
     * client. Enter не должен зависеть от запуска сервера или фоновой
     * инвентаризации workspace.
     */
    registerEditorCommands(context, serverEnvironment);
    registerQualityView(context, serverEnvironment);
    void removeLegacyIndexCache(context.storageUri);
    registerConnectClaude(context);

    const client = startLanguageClient(context);

    registerClearIndex(context, client);
    registerInspectors(context, client);
    registerNavigation(context);
    registerStructuralCommands(context, client);
    registerGenerateStub(context, client);
    /* Панель зависимостей: спрашивает сервер по узлу, когда его раскрывают. */
    registerRslDependencyView(context, client);
    registerMacroList(context, client);
    registerLibraryPages(context, client);
}

export function deactivate(): Promise<void> | undefined {
    return stopLanguageClient();
}
