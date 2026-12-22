import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import {
    compareSqlBinding,
    findSqlPlaces,
    type SqlBindingProblem
} from "../analysis/sqlBinding";
import {
    createSqlCallScan,
    type ISqlCall,
    type ISqlCallScan
} from "../analysis/sqlCalls";
import type { IIndexedModule } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";
import type { IRslDiagnosticStage } from "./stages";

/**
 * Параметры, не совпадающие с текстом SQL.
 *
 * У каждого случая свой код, чтобы уровень был свой: нехватка и повтор имени
 * роняют запрос (а при throw = false — молча), сдвиг подставляет чужое значение без
 * всякой ошибки, лишний параметр в конце безвреден.
 */
export const RSL_SQL_PARAMETER_MISSING_CODE = "sql-parameter-missing";
export const RSL_SQL_PARAMETER_DUPLICATE_CODE = "sql-parameter-duplicate";
export const RSL_SQL_PARAMETER_ORDER_CODE = "sql-parameter-order";
export const RSL_SQL_PARAMETER_EXTRA_CODE = "sql-parameter-extra";

export function createSqlParameterStage(
    module: IIndexedModule,
    result: Diagnostic[]
): IRslDiagnosticStage {
    let scan: ISqlCallScan | undefined;
    let started = false;
    let checked = 0;

    return (_isCancelled, shouldYield) => {
        if (!started) {
            started = true;
            scan = createSqlCallScan(module.syntax.tokens);
        }

        while (scan) {
            if (shouldYield?.() === true) {
                return true;
            }

            const more = scan.step();

            for (; checked < scan.calls.length; checked++) {
                const problem = problemOf(scan.calls[checked]);

                if (problem) {
                    result.push(describe(scan.calls[checked], problem));
                }
            }

            if (!more) {
                break;
            }
        }

        return false;
    };
}

/** От безобидного к опасному. */
const RANKS: Record<SqlBindingProblem["kind"], number> = {
    extra: 0,
    shifted: 1,
    missing: 2,
    duplicate: 2
};

/**
 * Ошибка, только если не сходится ни один возможный случай.
 *
 * Два IF с одним условием друг о друге не знают, поэтому один подошедший
 * случай — уже повод промолчать. Из нескольких проблем называется самая
 * безобидная.
 */
function problemOf(call: ISqlCall): SqlBindingProblem | undefined {
    let mildest: SqlBindingProblem | undefined;
    /* Один текст встречается в разных случаях: разбирается он один раз. */
    const parsed = new Map<string, ReturnType<typeof findSqlPlaces>>();

    for (const item of call.cases) {
        const places = parsed.get(item.text) || findSqlPlaces(item.text);

        parsed.set(item.text, places);

        const problem = compareSqlBinding(places, item.list);

        if (!problem) {
            return undefined;
        }

        if (!mildest || RANKS[problem.kind] < RANKS[mildest.kind]) {
            mildest = problem;
        }
    }

    return mildest;
}

function describe(call: ISqlCall, problem: SqlBindingProblem): Diagnostic {
    switch (problem.kind) {
        case "missing":
            return createTokenDiagnostic(
                call.token,
                DiagnosticSeverity.Warning,
                missingMessage(problem.names) + (problem.taken
                    ? ". Повторные имена в тексте тоже занимают места: их " +
                        `${problem.taken}, параметров ${problem.given}`
                    : ""),
                RSL_SQL_PARAMETER_MISSING_CODE
            );
        case "duplicate":
            return createTokenDiagnostic(
                call.token,
                DiagnosticSeverity.Warning,
                "Запрос завершится ошибкой: параметр " +
                    `"${problem.parameter}" передан дважды, имена в SqlParam ` +
                    "должны различаться",
                RSL_SQL_PARAMETER_DUPLICATE_CODE
            );
        case "shifted":
            return createTokenDiagnostic(
                call.token,
                DiagnosticSeverity.Warning,
                `:${problem.place} получит значение параметра ` +
                    `"${problem.parameter}": параметры SQL связываются по ` +
                    "порядку, а не по имени",
                RSL_SQL_PARAMETER_ORDER_CODE
            );
        case "extra":
            return createTokenDiagnostic(
                call.token,
                DiagnosticSeverity.Hint,
                "Параметров передано больше, чем есть в тексте SQL: лишних " +
                    problem.count,
                RSL_SQL_PARAMETER_EXTRA_CODE
            );
    }
}

/** Сколько имён называть: длинный список читать не станут. */
const NAMED = 5;

function missingMessage(names: readonly string[]): string {
    if (names.includes("?")) {
        return "Запрос завершится ошибкой: параметров меньше, чем мест " +
            `в тексте SQL, не хватает ${names.length}`;
    }

    return "Запрос завершится ошибкой: нет параметра для " +
        names.slice(0, NAMED).map(name => ":" + name).join(", ") +
        (names.length > NAMED ? ` и ещё ${names.length - NAMED}` : "");
}
