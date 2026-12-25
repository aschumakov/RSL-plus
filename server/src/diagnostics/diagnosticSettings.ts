/*
 * Умолчания и приведение настроек проверок.
 *
 * Клиент может прислать не всё: недостающее берётся из умолчаний. Типы
 * настроек — в shared/protocol/settings, чтение в редакторе — в
 * client/src/clientSettings.
 */

import { IRslDiagnosticSettings } from "../interfaces";
import { normalizeSpecialVariablesMode } from "./specialVariableDiagnostics";
import { normalizeUnknownVariablesMode } from "./unknownVariableDiagnostics";

export const DEFAULT_DIAGNOSTIC_SETTINGS: Required<IRslDiagnosticSettings> = {
    enabled: true,
    deprecatedDeclarations: true,
    structure: true,
    unusedVariables: true,
    unusedImports: true,
    debugBreak: true,
    selfAssignment: true,
    selfComparison: true,
    constantCondition: true,
    duplicateBranchCondition: true,
    unusedExpression: true,
    useBeforeDeclaration: true,
    ambiguousReferences: true,
    /*
     * Необъявленные переменные проверяются в безопасном режиме: только имя
     * слева от знака присваивания — так в RSL появляется переменная без VAR, и
     * опечатка в её имени видна наверняка. Чтения имён не проверяются: имя
     * может прийти оттуда, куда сервер не видит. Подробнее —
     * unknownVariableDiagnostics.
     *
     * Лишний транзитивный Import — включено с severity Information: это
     * подсказка, а не ошибка, и убирать такой Import или оставлять его
     * страховкой решает автор кода.
     */
    redundantImports: true,
    unknownVariables: "safe",
    unknownMembers: true,
    unknownSpecialVariables: "all",
    unknownVariablesKnownGlobalsFile: "",
    unknownVariablesAuditFile: "",
    dialect: "rsBank",
    argumentCount: true,
    incompatibleOverride: true,
    overwrittenValue: true,
    /* Затенение — приём законный: по умолчанию молчим. */
    shadowedDeclaration: false,
    maxProblems: 200,
    /* Уровни правил по умолчанию не переопределяются. */
    rules: {}
};

export function normalizeDiagnosticSettings(
    settings?: IRslDiagnosticSettings
): Required<IRslDiagnosticSettings> {
    return {
        enabled: settings?.enabled !== false,
        deprecatedDeclarations:
            settings?.deprecatedDeclarations !== false,
        structure: settings?.structure !== false,
        unusedVariables: settings?.unusedVariables !== false,
        unusedImports: settings?.unusedImports !== false,
        debugBreak: settings?.debugBreak !== false,
        selfAssignment: settings?.selfAssignment !== false,
        selfComparison: settings?.selfComparison !== false,
        constantCondition: settings?.constantCondition !== false,
        duplicateBranchCondition:
            settings?.duplicateBranchCondition !== false,
        unusedExpression: settings?.unusedExpression !== false,
        useBeforeDeclaration:
            settings?.useBeforeDeclaration !== false,
        ambiguousReferences:
            settings?.ambiguousReferences !== false,
        redundantImports: settings?.redundantImports !== false,
        unknownVariables: normalizeUnknownVariablesMode(
            settings?.unknownVariables
        ),
        unknownMembers: settings?.unknownMembers !== false,
        unknownSpecialVariables: normalizeSpecialVariablesMode(
            settings?.unknownSpecialVariables
        ),
        unknownVariablesKnownGlobalsFile:
            settings?.unknownVariablesKnownGlobalsFile || "",
        unknownVariablesAuditFile:
            settings?.unknownVariablesAuditFile || "",
        dialect: settings?.dialect === "coreRsl" ? "coreRsl" : "rsBank",
        maxProblems:
            typeof settings?.maxProblems === "number"
                ? Math.max(0, Math.floor(settings.maxProblems))
                : DEFAULT_DIAGNOSTIC_SETTINGS.maxProblems,
        argumentCount: settings?.argumentCount !== false,
        incompatibleOverride: settings?.incompatibleOverride !== false,
        overwrittenValue: settings?.overwrittenValue !== false,
        shadowedDeclaration: settings?.shadowedDeclaration === true,
        rules: settings?.rules || {}
    };
}
