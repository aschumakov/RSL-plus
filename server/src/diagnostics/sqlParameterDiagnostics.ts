import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import {
    compareSqlBinding,
    findSqlPlaces,
    findWholeTableChange,
    type SqlBindingProblem
} from "../analysis/sql/sqlBinding";
import type { ISqlCall, ISqlCallScan } from "../analysis/sql/sqlCalls";
import {
    findSqlMistake,
    type SqlMistake
} from "../analysis/sql/sqlMistakes";
import { createModuleSqlScan } from "../analysis/sql/sqlRunner";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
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
/** UPDATE или DELETE без WHERE: меняется вся таблица. */
export const RSL_SQL_WITHOUT_WHERE_CODE = "sql-without-where";
/** Ошибку запроса никто не увидит: throw = false, результат отброшен. */
export const RSL_SQL_ERROR_IGNORED_CODE = "sql-error-ignored";

/** Текст, который Oracle не примет: лишняя запятая, лишнее значение. */
export const RSL_SQL_SYNTAX_CODE = "sql-syntax";
/** Между строками запроса потерян пробел. */
export const RSL_SQL_GLUED_CODE = "sql-glued-words";

export function createSqlParameterStage(
    module: IIndexedModule,
    index: WorkspaceIndex | undefined,
    result: Diagnostic[],
    /** Сведения: их место после предупреждений остальных проверок. */
    information: Diagnostic[]
): IRslDiagnosticStage {
    let scan: ISqlCallScan | undefined;
    let started = false;
    let checked = 0;
    const mistaken = new Set<string>();
    /** Один запуск достижим разными путями, а сообщение о нём одно. */
    const told = new Set<string>();
    const isNew = (call: ISqlCall, code: string): boolean => {
        const key = `${call.token.start}:${code}`;

        return !told.has(key) && !!told.add(key);
    };

    return (_isCancelled, shouldYield) => {
        if (!started) {
            started = true;
            scan = createModuleSqlScan(module, index);
        }

        while (scan) {
            if (shouldYield?.() === true) {
                return true;
            }

            const more = scan.step();

            for (; checked < scan.calls.length; checked++) {
                const call = scan.calls[checked];
                const problem = problemOf(call);
                /* Набор создали и не читали: в базу запрос не уйдёт. */
                const table = call.isUnread ? undefined : wholeTableOf(call);

                if (problem && isNew(call, "parameters")) {
                    result.push(describe(call, problem));
                }

                const mistake = call.isUnread ? undefined : mistakeOf(call);
                const text = call.texts[0];

                /* Один запрос запускают в нескольких местах: ошибка одна. */
                if (mistake && !mistaken.has(text)) {
                    mistaken.add(text);
                    result.push(createTokenDiagnostic(
                        call.token,
                        DiagnosticSeverity.Error,
                        "Запрос завершится ошибкой: " + mistakeMessage(mistake),
                        RSL_SQL_SYNTAX_CODE
                    ));
                }

                if (table && isNew(call, RSL_SQL_WITHOUT_WHERE_CODE)) {
                    result.push(createTokenDiagnostic(
                        call.token,
                        DiagnosticSeverity.Warning,
                        `Запрос без WHERE изменит всю таблицу ${table}`,
                        RSL_SQL_WITHOUT_WHERE_CODE
                    ));
                }

                if (call.silent) {
                    information.push(createTokenDiagnostic(
                        call.token,
                        DiagnosticSeverity.Information,
                        "Ошибка запроса останется незамеченной: throw = " +
                            "false, а результат не проверяется",
                        RSL_SQL_ERROR_IGNORED_CODE
                    ));
                }
            }

            if (!more) {
                result.push(...scan.glued.map(({ token, word, isCertain }) =>
                    createTokenDiagnostic(
                        token,
                        isCertain
                            ? DiagnosticSeverity.Error
                            : DiagnosticSeverity.Warning,
                        (isCertain
                            ? "Между строками запроса нет пробела"
                            : "Похоже, между строками запроса нет пробела") +
                            ", получится «" + word + "»",
                        RSL_SQL_GLUED_CODE
                    )));
                result.push(...scan.overwritten.map(({ token, index }) =>
                    createTokenDiagnostic(
                        token,
                        DiagnosticSeverity.Warning,
                        `Параметр SQL с номером ${index} уже задан выше: ` +
                            "прежнее значение в запрос не попадёт",
                        "overwritten-value"
                    )));
                break;
            }
        }

        return false;
    };
}

/** Ошибка, только если она есть в любом из возможных текстов. */
function mistakeOf(call: ISqlCall): SqlMistake | undefined {
    let first: SqlMistake | undefined;

    for (const text of call.texts) {
        const mistake = findSqlMistake(text);

        if (!mistake || first && mistake.kind !== first.kind) {
            return undefined;
        }

        first ??= mistake;
    }

    return first;
}

function mistakeMessage(mistake: SqlMistake): string {
    switch (mistake.kind) {
        case "comma":
            return "лишняя запятая перед " + mistake.before;
        case "condition":
            return "нет условия в «" + mistake.words + "»";
        case "insert":
            return `в INSERT колонок ${mistake.columns}, а значений ` +
                mistake.values;
    }
}

/**
 * Временные таблицы чистят целиком намеренно: `tmp_doc`, `DTMP2SB_DBT`.
 *
 * Temp — отдельная часть имени: в `payment_templates`, `login_attempts` и
 * `systemparameters` эти буквы — случайность. `tmp` говорит сам за себя.
 */
const TEMPORARY = new RegExp(
    "tmp(?!l)|(?<!\\p{L})d?temp(?!l|er|t(?!able)|o(?!rar))|" +
    "(?<!at)temp(?!\\p{L})",
    "iu"
);

/** Таблица, если без WHERE остаётся любой из возможных текстов. */
function wholeTableOf(call: ISqlCall): string | undefined {
    let table: string | undefined;

    for (const text of call.texts) {
        table = findWholeTableChange(text);

        if (!table || TEMPORARY.test(table)) {
            return undefined;
        }
    }

    return table;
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
                DiagnosticSeverity.Error,
                missingMessage(problem.names) + (problem.taken
                    ? ". Повторные имена в тексте тоже занимают места: их " +
                        `${problem.taken}, параметров ${problem.given}`
                    : ""),
                RSL_SQL_PARAMETER_MISSING_CODE
            );
        case "duplicate":
            return createTokenDiagnostic(
                call.token,
                DiagnosticSeverity.Error,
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
