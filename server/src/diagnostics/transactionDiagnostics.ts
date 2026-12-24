import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { findTransactionLeaks } from "../analysis/transactions";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";

/** Выход из макроса с открытой транзакцией: разбор — в analysis/transactions. */
export const RSL_TRANSACTION_NOT_CLOSED_CODE = "transaction-not-closed";

export function buildRslTransactionDiagnostics(
    module: IIndexedModule,
    index?: WorkspaceIndex
): Diagnostic[] {
    return findTransactionLeaks(module, index).map(({ token, began }) =>
        createTokenDiagnostic(
            token,
            DiagnosticSeverity.Warning,
            "Выход из макроса с открытой транзакцией: после BeginTrans " +
                `(строка ${began.line + 1}) на этом пути нет ` +
                "CommitTrans или RollbackTrans",
            RSL_TRANSACTION_NOT_CLOSED_CODE
        ));
}
