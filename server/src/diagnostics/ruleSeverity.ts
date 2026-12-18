import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import {
    RSL_DEFAULT_RULE_SEVERITY,
    type RslRuleSeverity,
    type RslRuleSeverityMap
} from "../core/diagnosticRules";

/**
 * Уровень каждого правила задаётся настройкой.
 *
 * Прежде уровень был вшит в саму проверку: сомнительное присваивание всегда
 * предупреждение, а неиспользуемый параметр всегда предупреждение же. В
 * проекте с полутора сотнями находок на файл это лишает список смысла — там
 * важно поднять одно и приглушить другое, а не спорить с автором проверки.
 *
 * Уровень применяется после расчёта и до сортировки: чем считать диагностику,
 * от него не зависит, а порядок вывода и предел публикации зависят.
 */

const BY_NAME = new Map<RslRuleSeverity, DiagnosticSeverity | undefined>([
    ["none", undefined],
    ["hint", DiagnosticSeverity.Hint],
    ["information", DiagnosticSeverity.Information],
    ["warning", DiagnosticSeverity.Warning],
    ["error", DiagnosticSeverity.Error]
]);

/**
 * Применяет настроенные уровни поверх уровней по умолчанию.
 *
 * Правило со значением `none` не публикуется вовсе — и не попадает в
 * счётчики: «выключено» должно означать «нет», а не «есть, но тихо».
 */
export function applyRslRuleSeverity(
    diagnostics: readonly Diagnostic[],
    configuredRules: RslRuleSeverityMap | undefined
): Diagnostic[] {
    const rules: RslRuleSeverityMap = configuredRules
        ? { ...RSL_DEFAULT_RULE_SEVERITY, ...configuredRules }
        : RSL_DEFAULT_RULE_SEVERITY;
    const result: Diagnostic[] = [];

    for (const diagnostic of diagnostics) {
        const configured = rules[String(diagnostic.code ?? "")];

        if (configured === undefined) {
            result.push(diagnostic);

            continue;
        }

        const severity = BY_NAME.get(configured);

        if (severity === undefined) {
            /* none: правило выключено. */
            continue;
        }

        result.push(
            diagnostic.severity === severity
                ? diagnostic
                : { ...diagnostic, severity }
        );
    }

    return result;
}
