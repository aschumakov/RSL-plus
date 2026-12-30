import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import { isRslNameTakenByBuiltin } from "../builtins/takenNames";
import type { IIndexedModule } from "../workspaceIndex";
import { createOffsetDiagnostic, findObjectNameRange } from "./diagnosticFactory";

/**
 * Публичное имя файла совпало со встроенной процедурой: `var log = "";`.
 *
 * Какие имена заняты — см. builtins/takenNames. Классы и константы на
 * интерпретаторе не проверены, поэтому о них проверка молчит.
 */
export const RSL_BUILTIN_REDEFINITION_CODE = "builtin-redefinition";

const DECLARED_KINDS = new Set<number>([
    CompletionItemKind.Variable,
    CompletionItemKind.Function
]);

export function buildRslBuiltinNameDiagnostics(
    module: IIndexedModule
): Diagnostic[] {
    return module.symbolTree.children.flatMap(symbol => {
        if (symbol.isPrivate || !DECLARED_KINDS.has(symbol.kind) ||
            !isRslNameTakenByBuiltin(symbol.name)) {
            return [];
        }

        const { start, end } = findObjectNameRange(module, symbol);

        return createOffsetDiagnostic(
            module, start, end, DiagnosticSeverity.Error,
            `Имя «${symbol.name}» занято встроенной процедурой: макрос не ` +
                "запустится, «переопределение идентификатора». Добавьте " +
                "Private или переименуйте",
            RSL_BUILTIN_REDEFINITION_CODE
        );
    });
}
