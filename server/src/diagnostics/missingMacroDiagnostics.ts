/*
 * ExecMacroFile зовёт процедуру, которой в названном файле нет.
 *
 * Искать её умеет analysis/macroFileTargets; здесь только сообщение.
 */

import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { findMissingMacroTargets } from "../analysis/macroFileTargets";
import { uriFileName } from "../core/uriFileName";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";

export function buildMissingMacroDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver
): Diagnostic[] {
    return findMissingMacroTargets(module, resolver).map(({ macro, uri }) =>
        createTokenDiagnostic(
            macro.token,
            DiagnosticSeverity.Warning,
            `В файле ${uriFileName(uri)} нет процедуры ${macro.value}: ` +
                "вызов завершится ошибкой",
            "missing-macro"
        ));
}
