import type {
    Connection,
    Diagnostic,
    TextDocuments
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";

import type { ReferenceIndex } from "../analysis/referenceIndex";
import type { RslReferenceShardStore } from "../analysis/referenceShards";
import type { IRslSettings } from "../interfaces";
import type { PerformanceLogger } from "../performanceLogger";
import type { RslScopeResolver } from "../scopeResolver";
import type { ParseWaitMode } from "../services/documentAnalysisService";
import type { IFastDocumentSnapshot } from "../services/fastDocumentSnapshot";
import type { RslSymbol } from "../symbols/rslSymbol";
import type {
    IIndexedModule,
    ModuleResolution,
    WorkspaceIndex
} from "../workspaceIndex";
import type { RslDefinitionProvider } from "./navigation/definitionProvider";

/** Что сервер даёт обработчикам LSP. */
export interface IRslLanguageFeatureEnvironment {
    connection: Connection;
    documents: TextDocuments<TextDocument>;
    index: WorkspaceIndex;
    resolver: RslScopeResolver;
    definitionProvider: RslDefinitionProvider;
    referenceIndex?: ReferenceIndex;
    /** Постоянные записи о ссылках, если сервер их ведёт. */
    referenceShards?: RslReferenceShardStore;
    getFastDocumentSnapshot(document: TextDocument): IFastDocumentSnapshot;
    ensureDocumentParsed(
        document: TextDocument,
        mode?: ParseWaitMode
    ): Promise<RslSymbol | undefined>;
    /** Разбор нужен, но debounce набора текста не снимается. */
    requestDocumentParse?(document: TextDocument): void;
    ensureImportedSymbol?(
        fromUri: string,
        symbolName: string
    ): Promise<boolean>;
    findAutoImportModules?(
        symbolName: string,
        options: {
            scanWorkspace: boolean;
            isCancelled(): boolean;
        }
    ): Promise<IIndexedModule[]>;
    getSettings(uri: string): IRslSettings;
    /** Готовые сообщения Problems; undefined — ещё считаются. */
    getProblems?(uri: string): Diagnostic[] | undefined;
    /** Клиент умеет перезапрашивать semantic tokens по просьбе сервера. */
    supportsRefresh?(): boolean;
    /** Единственный путь от имени модуля к файлу: см. WorkspaceModuleResolver. */
    resolveModuleFile?(
        moduleName: string
    ): Promise<ModuleResolution<string>>;
    /** Умеет ли редактор открыть страницу справки `rsl-library:`. */
    canOpenLibraryPages?(): boolean;
    noteInteractiveActivity?(): void;
    log(message: string): void;
    performance?: PerformanceLogger;
}
