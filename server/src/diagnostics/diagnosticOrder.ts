import { Diagnostic } from "vscode-languageserver";

import { type RslRuleSeverityMap } from "../core/diagnosticRules";
import { applyRslRuleSeverity } from "./ruleSeverity";

/*
 * Сколько сообщений расчёт вправе найти, прежде чем остановиться.
 *
 * Это страховка, а не рабочий предел: у самого шумного файла проверенного
 * проекта 2409 сообщений. Остановка по этому порогу означает, что результат
 * неполон, и запоминать его нельзя — как и всякий оборванный расчёт.
 */
export const MAX_COMPUTED_PROBLEMS = 20_000;

/**
 * Порядок ответа перед обрезкой по пределу публикации.
 *
 * Сначала важность: предел не имеет права спрятать ошибку ради
 * предупреждения. Потом положение в файле, потом код — чтобы порядок был один
 * и тот же при любом составе ответа.
 *
 * Без этого состав опубликованных Problems зависел от того, какие единицы
 * пришли из кэша: находки пересчитанной единицы шли впереди переиспользованных
 * независимо от того, где они в файле, и у файла с избытком сообщений список
 * менялся от правки к правке, ничего не меняющей по существу.
 */
export function compareRslDiagnostics(
    left: Diagnostic,
    right: Diagnostic
): number {
    const bySeverity = (left.severity ?? 1) - (right.severity ?? 1);

    if (bySeverity !== 0) {
        return bySeverity;
    }

    const byLine = left.range.start.line - right.range.start.line;

    if (byLine !== 0) {
        return byLine;
    }

    const byCharacter = left.range.start.character -
        right.range.start.character;

    if (byCharacter !== 0) {
        return byCharacter;
    }

    return String(left.code ?? "").localeCompare(String(right.code ?? ""));
}

/** Готовый ответ: тот же порядок и тот же предел, откуда бы он ни собрался. */
export function finishRslDiagnostics(
    diagnostics: readonly Diagnostic[],
    maxProblems: number,
    /* Настроенные уровни правил, если они заданы. */
    rules?: RslRuleSeverityMap
): Diagnostic[] {
    return applyRslRuleSeverity(diagnostics, rules)
        .sort(compareRslDiagnostics)
        .slice(0, maxProblems);
}
