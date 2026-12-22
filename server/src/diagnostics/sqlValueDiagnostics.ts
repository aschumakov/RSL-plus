import {
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import { isSymbolToken, type IRslToken } from "../lexer";
import { collectCodeUnits, type ICodeUnit } from "../analysis/codeUnits";
import {
    createSqlNames,
    scanSqlText
} from "../analysis/sql/sqlText";
import { describeQuotedSql } from "../analysis/sql/sqlSummary";
import type { IIndexedModule } from "../workspaceIndex";
import type { IRslDiagnosticStage } from "./stages";

/**
 * Значения, вклеенные в кавычки SQL: одно сообщение на макрос.
 *
 * Сама проверка — из отчёта о качестве: два разных ответа на один вопрос
 * путали бы. Уровень «Информация»: такого кода в рабочем проекте 2,9 тысячи
 * макросов, он работает и ломается только на апострофе внутри значения.
 */
export const RSL_SQL_VALUE_CODE = "sql-value";

export function createSqlValueStage(
    module: IIndexedModule,
    result: Diagnostic[],
    maxProblems: number,
    /** Сведения, которые другие проверки отложили до конца. */
    postponed: readonly Diagnostic[] = []
): IRslDiagnosticStage {
    let units: ICodeUnit[] | undefined;
    let names: ReturnType<typeof createSqlNames> | undefined;
    let next = 0;

    return (_isCancelled, shouldYield) => {
        if (!units) {
            result.push(...postponed);
            /* Без апострофа в строках вклеивать не во что: таких файлов много. */
            units = module.syntax.tokens.some(hasApostrophe)
                ? collectCodeUnits(module, module.syntax.root)
                    .filter(canQuoteValue)
                : [];
            names = units.length > 0
                ? createSqlNames(module)
                : undefined;
        }

        while (names && next < units.length && result.length < maxProblems) {
            if (shouldYield?.() === true) {
                return true;
            }

            const unit = units[next++];
            const { uses } = scanSqlText(unit.tokens, names(unit));

            for (const finding of describeQuotedSql(module, uses)) {
                result.push({
                    range: finding.range,
                    severity: DiagnosticSeverity.Information,
                    source: "RSL parser",
                    code: RSL_SQL_VALUE_CODE,
                    message: `${finding.message}. ${finding.advice}`
                });
            }
        }

        return false;
    };
}

function hasApostrophe(token: IRslToken): boolean {
    return token.kind === "string" && token.raw.includes("'");
}

/** Значение в кавычках — это апостроф в строке и «+»: их почти нигде нет. */
function canQuoteValue({ tokens }: ICodeUnit): boolean {
    return tokens.some(hasApostrophe) &&
        tokens.some(token => isSymbolToken(token, "+"));
}
