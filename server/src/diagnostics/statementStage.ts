/*
 * Этап плана для проверок одного оператора.
 *
 * Сами проверки — в statementChecks; здесь они встроены в порционный обход
 * файла.
 */

import { Diagnostic } from "vscode-languageserver";

import type { IRslDocumentUnit } from "../analysis/documentUnits";
import { IRslDiagnosticSettings } from "../interfaces";
import { IRslToken } from "../parsing/lexer";
import { IIndexedModule } from "../workspaceIndex";
import type { IRslDiagnosticStage } from "./stages";
import { createScanStage } from "./stages";
import {
    checkRslConditions,
    createRslStatementScanner,
    type IRslStatementScanner
} from "./statementChecks";
import { tokensOfRslUnits } from "./unitDiagnosticsCache";

/** Включена ли хоть одна проверка оператора. */
export function statementChecksEnabled(
    options: Required<IRslDiagnosticSettings>
): boolean {
    return options.selfAssignment ||
        options.selfComparison ||
        options.constantCondition ||
        options.duplicateBranchCondition ||
        options.unusedExpression ||
        options.overwrittenValue;
}

/**
 * Проверки оператора: возобновляемый обход потока и разбор условий.
 *
 * Условия берутся из дерева — там заголовок ветвления лежит целиком, —
 * а операторы из потока: их узлов в дереве нет. Обход один, и он
 * прерывается по бюджету, как и остальные.
 */
export function createStatementStage(
    module: IIndexedModule,
    options: Required<IRslDiagnosticSettings>,
    result: Diagnostic[],
    staleUnits: () => readonly IRslDocumentUnit[] | undefined,
    onComplete: () => void
): IRslDiagnosticStage {
    const checkOptions = {
        selfAssignment: options.selfAssignment,
        selfComparison: options.selfComparison,
        constantCondition: options.constantCondition,
        duplicateBranchCondition: options.duplicateBranchCondition,
        unusedExpression: options.unusedExpression,
        overwrittenValue: options.overwrittenValue,
        maxProblems: options.maxProblems
    };
    /*
     * Обход идёт по изменившимся единицам, а не по всему файлу.
     *
     * Оператор и условие целиком лежат в своей единице, поэтому
     * результат правил зависит ровно от её текста — и переносится на
     * новую версию сдвигом, как у остальных проверок этой ленты.
     */
    let scanned: readonly IRslToken[] | undefined;
    let scanner: IRslStatementScanner | undefined;
    const tokens = (): readonly IRslToken[] => {
        if (!scanned) {
            const stale = staleUnits();
            const gaps = new Set<number>();

            scanned = stale === undefined
                ? module.syntax.tokens
                : tokensOfRslUnits(module.syntax.tokens, stale, gaps);
            scanner = createRslStatementScanner(
                module,
                checkOptions,
                result,
                scanned,
                gaps
            );
        }

        return scanned;
    };

    return createScanStage(
        tokens,
        (token, index) => scanner?.accept(token, index),
        () => {
            const stale = staleUnits();

            checkRslConditions(
                module,
                checkOptions,
                result,
                stale === undefined
                    ? undefined
                    : stale.flatMap(unit => unit.ranges)
            );
            onComplete();
        }
    );
}
