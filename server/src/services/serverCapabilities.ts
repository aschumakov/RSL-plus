import {
    CodeActionKind,
    type ServerCapabilities,
    TextDocumentSyncKind
} from "vscode-languageserver/node";

import {
    GO_TO_BLOCK_END_COMMAND,
    GO_TO_BLOCK_START_COMMAND
} from "../features/navigation/blockNavigation";
import { RSL_IMPORT_ACTION_KINDS } from "../features/codeActions/importSourceActions";
import { RSL_SEMANTIC_TOKENS_LEGEND } from "../semanticTokens";
import type { RslFilesGlob } from "../../../shared/protocol/rslFiles";

/** Что сервер умеет: ответ на initialize. */
export const RSL_SERVER_CAPABILITIES: ServerCapabilities = {
    textDocumentSync: TextDocumentSyncKind.Incremental,
    completionProvider: {
        resolveProvider: true,
        /*
         * `{` открывает список спецпеременных: имя целиком, вместе со
         * скобками, — это `{curdate}`, а не `curdate`, поэтому по
         * первой букве внутри скобок редактор список сам не покажет.
         */
        triggerCharacters: [".", "\"", "'", "/", "\\", "{"]
    },
    signatureHelpProvider: {
        triggerCharacters: ["(", ","],
        retriggerCharacters: [","]
    },
    hoverProvider: true,
    documentHighlightProvider: true,
    selectionRangeProvider: true,
    definitionProvider: true,
    typeDefinitionProvider: true,
    implementationProvider: true,
    typeHierarchyProvider: true,
    referencesProvider: true,
    renameProvider: { prepareProvider: true },
    workspaceSymbolProvider: true,
    callHierarchyProvider: true,
    executeCommandProvider: {
        commands: [
            GO_TO_BLOCK_START_COMMAND,
            GO_TO_BLOCK_END_COMMAND
        ]
    },
    codeLensProvider: { resolveProvider: false },
    codeActionProvider: {
        codeActionKinds: [
            CodeActionKind.QuickFix,
            CodeActionKind.Refactor,
            CodeActionKind.RefactorExtract,
            CodeActionKind.RefactorInline,
            CodeActionKind.RefactorRewrite,
            CodeActionKind.SourceOrganizeImports,
            RSL_IMPORT_ACTION_KINDS.sort,
            RSL_IMPORT_ACTION_KINDS.removeUnused,
            RSL_IMPORT_ACTION_KINDS.removeRedundant,
            RSL_IMPORT_ACTION_KINDS.addMissing,
            CodeActionKind.SourceFixAll,
            `${CodeActionKind.SourceFixAll}.rsl`
        ],
        /*
         * Правка рефакторинга считается по требованию.
         *
         * Редактор спрашивает действия на каждое движение курсора, а
         * Extract Macro обходит область видимости и собирает текст.
         */
        resolveProvider: true
    },
    semanticTokensProvider: {
        legend: RSL_SEMANTIC_TOKENS_LEGEND,
        full: { delta: true },
        range: true
    },
    documentSymbolProvider: true,
    /*
     * Переименование macro-файла правит ссылки на него.
     *
     * Фильтр по .mac и .inc: остальные файлы проекта к RSL отношения не
     * имеют, и спрашивать про них сервер незачем.
     */
    workspace: {
        fileOperations: {
            willRename: {
                filters: [{
                    scheme: "file",
                    pattern: {
                        glob: "**/*.{[mM][aA][cC],[iI][nN][cC]}" satisfies RslFilesGlob
                    }
                }]
            }
        }
    },
    inlayHintProvider: true,
    documentFormattingProvider: true,
    documentRangeFormattingProvider: true,
    foldingRangeProvider: true
};
