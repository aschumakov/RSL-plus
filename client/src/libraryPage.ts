/*
 * Страница справки по модулю платформы.
 *
 * Ctrl+Click по `Import osfile` или по имени из библиотеки открывает её во
 * вкладке только для чтения. Текст готовит сервер: builtins/platformPage.
 */

import {
    commands, Uri, window, workspace, type ExtensionContext
} from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

import type {
    RslLibraryScheme, RslMessagesPage
} from "../../shared/protocol/libraryPage";
import { sendRslRequest } from "./rslRequests";

const SCHEME: RslLibraryScheme = "rsl-library";
const MESSAGES: RslMessagesPage = "#messages";

export function registerLibraryPages(
    context: ExtensionContext,
    client: LanguageClient
): void {
    context.subscriptions.push(
        workspace.registerTextDocumentContentProvider(SCHEME, {
            provideTextDocumentContent: async uri =>
                await sendRslRequest(client, "rsl/libraryPage", {
                    module: uri.query
                }) ?? "// Справки по этому модулю нет"
        }),
        commands.registerCommand("rsl.showMessages", async () => {
            const page = await workspace.openTextDocument(Uri.from({
                scheme: SCHEME,
                path: "/Сообщения RSL (справка).mac",
                query: MESSAGES
            }));

            await window.showTextDocument(page);
        })
    );
}
