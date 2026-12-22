import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { passwordTokens } from "../analysis/passwords";
import type { IIndexedModule } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";

/**
 * Пароль, записанный прямо в коде: поиск — в analysis/passwords.
 *
 * Само значение в сообщение не попадает: Problems и отчёты читают и
 * пересылают.
 */
export const RSL_HARDCODED_PASSWORD_CODE = "hardcoded-password";

export function buildRslPasswordDiagnostics(
    module: IIndexedModule
): Diagnostic[] {
    return passwordTokens(module.syntax.tokens).map(token =>
        createTokenDiagnostic(
            token,
            DiagnosticSeverity.Warning,
            "Пароль записан прямо в коде: его увидит каждый, у кого " +
                "есть исходники. Храните его в настройках",
            RSL_HARDCODED_PASSWORD_CODE
        ));
}
