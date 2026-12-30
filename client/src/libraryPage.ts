/*
 * Страница справки по модулю платформы.
 *
 * Ctrl+Click по `Import osfile` или по имени из библиотеки открывает её во
 * вкладке только для чтения. Текст готовит сервер: builtins/platformPage.
 */

import { workspace, type ExtensionContext } from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

import type { RslLibraryScheme } from "../../shared/protocol/libraryPage";
import { sendRslRequest } from "./rslRequests";

const SCHEME: RslLibraryScheme = "rsl-library";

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
        })
    );
}
