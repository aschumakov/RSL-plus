import type {
    CancellationToken,
    ExecuteCommandParams,
    Range,
    SelectionRangeParams
} from "vscode-languageserver/node";

import {
    buildSelectionRanges,
    GO_TO_BLOCK_END_COMMAND,
    GO_TO_BLOCK_START_COMMAND,
    resolveBlockNavigationPosition,
    resolveCurrentBlockRange
} from "./blockNavigation";
import type {
    IRslLanguageFeatureEnvironment
} from "./languageFeatureEnvironment";
import { parsedRequestDocument } from "./requestHelpers";

interface IRslCurrentBlockRangeParams {
    textDocument: { uri: string };
    position: { line: number; character: number };
    currentRange?: Range;
}

/** Выделение и переходы по блокам кода. */
export function registerRslBlockNavigation(
    environment: IRslLanguageFeatureEnvironment
): void {
    const { connection, documents, ensureDocumentParsed, index } = environment;

    connection.onSelectionRanges(async (
        params: SelectionRangeParams,
        cancellationToken: CancellationToken
    ) => {
        const document = await parsedRequestDocument(
            environment, params, cancellationToken
        );

        if (!document) {
            return [];
        }
        const module = index.getCurrentModule(
            document.uri,
            document.version
        );
        return module
            ? buildSelectionRanges(module, params.positions)
            : [];
    });

    connection.onRequest(
        "rsl/currentBlockRange",
        async (
            params: IRslCurrentBlockRangeParams,
            cancellationToken: CancellationToken
        ) => {
            const document = await parsedRequestDocument(
                environment, params, cancellationToken
            );

            if (!document) {
                return null;
            }
            const module = index.getCurrentModule(
                document.uri,
                document.version
            );
            return module
                ? resolveCurrentBlockRange(
                    module,
                    params.position,
                    params.currentRange
                ) || null
                : null;
        }
    );

    connection.onExecuteCommand(async (params: ExecuteCommandParams) => {
        const direction = params.command === GO_TO_BLOCK_START_COMMAND
            ? "start"
            : params.command === GO_TO_BLOCK_END_COMMAND
                ? "end"
                : undefined;
        if (!direction) {
            return null;
        }

        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const uri = typeof args[0] === "string" ? args[0] : "";
        const line = typeof args[1] === "number" ? args[1] : 0;
        const character = typeof args[2] === "number" ? args[2] : 0;
        const document = documents.get(uri);
        const version = document?.version;
        if (document) {
            await ensureDocumentParsed(document);

            /*
             * Переход по блоку в файле, который за время разбора успели
             * изменить, увёл бы курсор по устаревшим позициям.
             */
            if (document.version !== version) {
                return null;
            }
        }
        const module = version === undefined
            ? index.getModule(uri)
            : index.getCurrentModule(uri, version);
        const position = module
            ? resolveBlockNavigationPosition(
                module,
                { line, character },
                direction
            )
            : undefined;
        if (!position) {
            return null;
        }

        await connection.sendRequest("window/showDocument", {
            uri,
            takeFocus: true,
            selection: { start: position, end: position }
        });
        return null;
    });
}
