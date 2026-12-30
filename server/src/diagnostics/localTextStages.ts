import { createSignificantTokenFilter, IRslToken } from "../parsing/lexer";
import {
    buildRslConditionAssignmentDiagnostics
} from "./conditionAssignmentDiagnostics";
import { addDuplicateDeclarationDiagnostics } from "./declarationChecks";
import { buildRslEncodingDiagnostics } from "./encodingDiagnostics";
import { addBasicImportDiagnostics } from "./importChecks";
import { createImportReferenceStage } from "./importReferenceStage";
import type { IRslLocalPlanContext } from "./localPlanContext";
import { buildRslBuiltinNameDiagnostics } from "./builtinNameDiagnostics";
import { buildRslPasswordDiagnostics } from "./passwordDiagnostics";
import { createSqlParameterStage } from "./sqlParameterDiagnostics";
import {
    createScanStage,
    createScopeScanStage,
    type IRslDiagnosticStageEntry
} from "./stages";
import { createStatementStage, statementChecksEnabled } from "./statementStage";
import { buildRslStringQuoteDiagnostics } from "./stringQuoteDiagnostics";
import {
    addDebugBreakDiagnostic,
    addDeprecatedDeclarationDiagnostic,
    addDocumentedLimitDiagnostic,
    addFileNameLimitDiagnostic,
    addImportPlacementDiagnostics,
    addSyntaxParserDiagnostics,
    addUnterminatedTokenDiagnostic,
    createBracketScanner,
    createEndScanner
} from "./syntaxChecks";
import { buildRslTransactionDiagnostics } from "./transactionDiagnostics";
import { createExecutionFlowStage } from "./executionFlowDiagnostics";

/** Проверки по тексту файла: разбор, скобки, Import, запросы. */
export function rslTextStages({
    module,
    index,
    options,
    result,
    information,
    units
}: IRslLocalPlanContext): IRslDiagnosticStageEntry[] {
    const unitTokens = (): readonly IRslToken[] =>
        units.tokensOf(module.lex.tokens);

    return [
        ["parser", true, () => addSyntaxParserDiagnostics(module, result)],
        [
            "encoding",
            true,
            () => {
                result.push(...buildRslEncodingDiagnostics(module));
            }
        ],
        /*
         * Строки в апострофах: RSL их не принимает.
         *
         * Проверка текстовая и дешёвая — проход по готовым токенам, — и
         * стоит рядом с разбором: ошибка эта синтаксическая, и знать о
         * ней надо сразу, а не после чтения импортов.
         */
        [
            "stringQuotes",
            true,
            () => {
                result.push(...buildRslStringQuoteDiagnostics(
                    module,
                    Math.max(0, options.maxProblems - result.length)
                ));
            }
        ],
        /*
         * Присваивание в условии: `if (i = 0)` вместо `if (i == 0)`.
         *
         * Рядом с разбором и по тем же токенам: дерево выражения на
         * рабочем пути не строится, а лексер уже различает `=` и
         * `==` отдельными токенами.
         */
        [
            "conditionAssignment",
            true,
            () => {
                result.push(
                    ...buildRslConditionAssignmentDiagnostics(
                        module,
                        Math.max(0, options.maxProblems - result.length)
                    )
                );
            }
        ],
        /* Параметры SQL против мест в его тексте: только текст файла. */
        [
            "sqlParameters",
            true,
            createSqlParameterStage(module, index, result, information)
        ],
        /* Выход из макроса между BeginTrans и CommitTrans. */
        [
            "transactions",
            true,
            () => {
                result.push(...buildRslTransactionDiagnostics(module, index));
            }
        ],
        [
            "hardcodedPasswords",
            true,
            () => {
                result.push(...buildRslPasswordDiagnostics(module));
            }
        ],
        [
            "builtinNames",
            true,
            () => {
                result.push(...buildRslBuiltinNameDiagnostics(module));
            }
        ],
        /*
         * Проверки, идущие по всему потоку токенов, объявлены возобновляемыми:
         * их порция ограничена временем, а не числом токенов. Состояние живёт в
         * замыкании createScanStage, поэтому пауза ничего не теряет.
         */
        [
            "limits",
            true,
            createScanStage(
                unitTokens,
                token => addDocumentedLimitDiagnostic(module, token, units.result),
                () => {
                    addFileNameLimitDiagnostic(module, result);
                    units.countStage();
                }
            )
        ],
        [
            "unterminated",
            options.structure,
            createScanStage(
                unitTokens,
                token => addUnterminatedTokenDiagnostic(module, token, units.result),
                units.countStage
            )
        ],

        [
            "brackets",
            options.structure,
            (() => {
                const scanner = createBracketScanner(result);

                return createScanStage(
                    () => module.syntax.tokens,
                    token => scanner.step(token),
                    () => scanner.finish()
                );
            })()
        ],
        [
            "end",
            options.structure,
            (() => {
                const scanner = createEndScanner(module, result);

                return createScanStage(
                    () => module.syntax.tokens,
                    token => scanner.step(token),
                    () => scanner.finish()
                );
            })()
        ],
        /* Недостижимый код и незаданные переменные: порядок выполнения. */
        [
            "unreachable",
            true,
            createExecutionFlowStage(module, result, options.structure, index)
        ],
        [
            "duplicates",
            options.structure,
            createScopeScanStage(
                module.symbolTree,
                scope => addDuplicateDeclarationDiagnostics(
                    module,
                    scope,
                    result
                )
            )
        ],
        /*
         * Отбор значимых токенов — отдельный этап.
         *
         * Он линейный по файлу и нужен почти всем последующим проверкам, а
         * считался внутри первой из них: её собственное время складывалось с
         * этим отбором в один неделимый кусок. На файле 700 КБ отбор занимает
         * около пяти миллисекунд.
         */
        [
            "significantTokens",
            options.structure,
            (() => {
                const filter = createSignificantTokenFilter(module.lex.tokens);

                return createScanStage(
                    () => module.lex.tokens,
                    token => filter.step(token),
                    () => {
                        filter.finish();
                    }
                );
            })()
        ],
        /*
         * Поиск самих директив Import — тоже отдельный этап: обход потока
         * значимых токенов стоит столько же, сколько их отбор.
         */
        [
            "importReferences",
            options.structure,
            createImportReferenceStage(module)
        ],
        [
            "imports",
            options.structure,
            () => addBasicImportDiagnostics(module, result)
        ],
        [
            "importPlacement",
            options.structure,
            () => addImportPlacementDiagnostics(module, result)
        ]
    ];
}

/** Проверки операторов: одна единица документа — один ответ. */
export function rslStatementStages({
    module,
    options,
    units
}: IRslLocalPlanContext): IRslDiagnosticStageEntry[] {
    const unitTokens = (): readonly IRslToken[] =>
        units.tokensOf(module.lex.tokens);

    return [
        /*
         * Пять проверок одного оператора идут одним обходом.
         *
         * Каждая включается своей настройкой, но поток токенов у них
         * общий: пять отдельных обходов файла стоили бы впятеро дороже
         * ради работы, которая вся помещается в один.
         */
        [
            "statements",
            statementChecksEnabled(options),
            createStatementStage(
                module,
                options,
                units.result,
                units.stale,
                units.countStage
            )
        ],
        [
            "deprecated",
            options.deprecatedDeclarations,
            createScanStage(
                unitTokens,
                token => addDeprecatedDeclarationDiagnostic(module, token, units.result),
                units.countStage
            )
        ],
        [
            "debugBreak",
            options.debugBreak,
            createScanStage(
                unitTokens,
                token => addDebugBreakDiagnostic(module, token, units.result),
                units.countStage
            )
        ]
    ];
}
