import {
    DiagnosticSeverity,
    DiagnosticTag,
    type Diagnostic
} from "vscode-languageserver";

import { collectCodeUnits, type ICodeUnit } from "../analysis/codeUnits";
import type { RslFlowStop } from "../analysis/flow/executionFlow";
import { analyzeLocalFlow } from "../analysis/flow/localFlow";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    createOffsetDiagnostic,
    createTokenDiagnostic
} from "./diagnosticFactory";
import type { IRslDiagnosticStage } from "./stages";

export const RSL_UNREACHABLE_CODE = "unreachable-code";
export const RSL_UNSET_VARIABLE_CODE = "unset-variable";

const STOPS: { readonly [why in RslFlowStop]: string } = {
    return: "RETURN",
    exit: "EXIT",
    break: "BREAK",
    continue: "CONTINUE",
    throw: "RunError",
    branches: "RETURN во всех ветках IF",
    "branches-throw": "RETURN, EXIT или RunError во всех ветках IF",
    endless: "WHILE (TRUE) без BREAK"
};

/**
 * Проверки по порядку выполнения: недостижимый код и незаданные переменные.
 *
 * Обход блока — в analysis/flow. Пауза между блоками: один блок считается за
 * доли миллисекунды, самый большой в проекте — за несколько.
 */
export function createExecutionFlowStage(
    module: IIndexedModule,
    result: Diagnostic[],
    /** Сообщать ли о недостижимом коде. */
    structure: boolean,
    /** `RunError` из подключённого модуля — не встроенная процедура. */
    index?: WorkspaceIndex
): IRslDiagnosticStage {
    let units: readonly ICodeUnit[] | undefined;
    let next = 0;

    return (_isCancelled, shouldYield) => {
        if (shouldYield?.() === true) {
            return true;
        }

        units = units || collectCodeUnits(module, module.syntax.root);

        while (next < units.length) {
            const flow = analyzeLocalFlow(module, units[next++], index);

            for (const { first, last, why } of structure
                ? flow.unreachable
                : []
            ) {
                result.push({
                    ...createOffsetDiagnostic(
                        module,
                        first.start,
                        last.end,
                        DiagnosticSeverity.Warning,
                        "Код недостижим: исполнение уже покинуло блок " +
                            `по ${STOPS[why]}`,
                        RSL_UNREACHABLE_CODE
                    ),
                    /* Тег гасит подсветку кода в редакторе. */
                    tags: [DiagnosticTag.Unnecessary],
                    data: { start: first.start, end: last.end }
                });
            }

            for (const token of flow.unset) {
                result.push(createTokenDiagnostic(
                    token,
                    DiagnosticSeverity.Warning,
                    `Переменная ${token.value} здесь ещё не задана: ни на ` +
                        "одном пути до этого места ей ничего не присвоили",
                    RSL_UNSET_VARIABLE_CODE
                ));
            }

            if (next < units.length && shouldYield?.() === true) {
                return true;
            }
        }

        return false;
    };
}
