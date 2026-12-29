import {
    addToIdentifierIndex,
    addUnusedDeclarationDiagnostics,
    createConstantAssignmentStage,
    createDeclarationFactsStage,
    createLocalVisibilityStage,
    createUndeclaredAssignmentStage,
    createUseBeforeDeclarationStage
} from "./declarationChecks";
import type { IRslLocalPlanContext } from "./localPlanContext";
import { addOverrideDiagnostics } from "./overrideChecks";
import {
    addScalarMemberDiagnostic,
    isScalarMemberCandidate
} from "./scalarMemberDiagnostics";
import { createShadowingStage } from "./shadowingChecks";
import { createSqlValueStage } from "./sqlValueDiagnostics";
import {
    createResolverScanStage,
    createScanStage,
    type IRslDiagnosticStageEntry
} from "./stages";
import {
    addArgumentCountDiagnostics,
    addCoreDialectDiagnostics,
    addReferenceArgumentDiagnostics
} from "./syntaxChecks";

/** Проверки имён: видимость, аргументы, наследование, объявления. */
export function rslNameStages({
    module,
    index,
    options,
    result,
    getResolver,
    getLocalFacts,
    identifierIndex,
    setDeclarations
}: IRslLocalPlanContext): IRslDiagnosticStageEntry[] {
    return [
        /*
         * Первое обращение к резолверу — отдельный этап.
         *
         * Оно строит его внутренние кэши и на файле 700 КБ стоит около шести
         * миллисекунд неделимо. Складываясь с обходом следующей проверки, эти
         * шесть превращали её первую порцию в пятнадцать миллисекунд занятого
         * потока. Результат разрешения не нужен: важно, что кэши построены.
         */
        [
            "resolverWarmup",
            options.structure,
            () => {
                const first = module.syntax.tokens[0];

                if (first) {
                    getResolver().resolveAt(
                        module.uri,
                        module.symbolTree,
                        first.start
                    );
                }
            }
        ],
        [
            "constantAssignment",
            options.structure,
            createConstantAssignmentStage(module, getResolver, result)
        ],
        [
            "localVisibility",
            options.structure,
            createLocalVisibilityStage(module, getResolver, result)
        ],
        [
            "scalarMembers",
            options.structure,
            createResolverScanStage(
                () => module.syntax.tokens,
                (tokens, index) => isScalarMemberCandidate(tokens, index),
                (tokens, index) => addScalarMemberDiagnostic(
                    module,
                    getResolver(),
                    tokens,
                    index,
                    result
                )
            )
        ],
        [
            /*
             * Число аргументов от диалекта не зависит: лишний аргумент никуда
             * не попадёт ни в базовом RSL, ни в диалекте RS-Bank.
             */
            "argumentCount",
            options.argumentCount,
            () => addArgumentCountDiagnostics(module, getResolver(), result)
        ],
        [
            /*
             * Сигнатура базового класса может лежать в другом файле, поэтому
             * проверка зависит от импортов и не кэшируется по единицам.
             */
            "incompatibleOverride",
            options.incompatibleOverride,
            () => addOverrideDiagnostics(module, index, result)
        ],
        [
            /*
             * Закрытое имя может прийти из подключённого модуля, поэтому
             * проверка зависит от импортов.
             */
            "shadowedDeclaration",
            options.shadowedDeclaration,
            createShadowingStage(module, index, result)
        ],
        [
            "coreDialect",
            options.structure && options.dialect === "coreRsl",
            () => {
                addCoreDialectDiagnostics(module, getResolver(), result);
                addReferenceArgumentDiagnostics(module, getResolver(), result);
            }
        ],
        /*
         * Справочник объявлений строится отдельными этапами.
         *
         * Он нужен двум последним проверкам, а строился ленивым вызовом внутри
         * первой из них — и его время складывалось с её собственным в один
         * неделимый кусок.
         */
        [
            "identifierIndex",
            options.useBeforeDeclaration || options.unusedVariables,
            createScanStage(
                () => module.syntax.tokens,
                token => addToIdentifierIndex(identifierIndex, token)
            )
        ],
        [
            "declarationFacts",
            options.useBeforeDeclaration || options.unusedVariables,
            createDeclarationFactsStage(module, items => {
                setDeclarations(items);
            })
        ],
        [
            "useBeforeDeclaration",
            options.useBeforeDeclaration,
            createUseBeforeDeclarationStage(
                module,
                getResolver,
                getLocalFacts,
                result,
                options.maxProblems
            )
        ]
    ];
}

/** Последние по порядку: важность ниже, чем у прочих. */
export function rslClosingStages({
    module,
    index,
    options,
    result,
    information,
    imports,
    getResolver,
    getLocalFacts
}: IRslLocalPlanContext): IRslDiagnosticStageEntry[] {
    return [
        [
            "unused",
            options.unusedVariables,
            () => addUnusedDeclarationDiagnostics(
                module,
                getResolver(),
                getLocalFacts(),
                result,
                options.maxProblems
            )
        ],
        /*
         * Необъявленная переменная слева от «=».
         *
         * Локальная фаза, а не межфайловая: вопрос о том, объявлена ли
         * переменная В ЭТОЙ области, решается по самому файлу. Раньше
         * эта проверка была режимом проверки неразрешённых имён и
         * выключалась целиком, стоило файлу сослаться на неизвестный
         * RSM- или DLM-модуль.
         *
         * Работает в обоих режимах: strict обязан находить всё, что
         * находит safe. Иначе строгий режим ТЕРЯЛ находки — `Target =
         * value` он разрешал как процедуру и молчал, тогда как safe
         * сообщал о необъявленной переменной.
         */
        [
            "undeclaredAssignments",
            options.unknownVariables !== "off" &&
                !options.unknownVariablesAuditFile,
            createUndeclaredAssignmentStage(
                module,
                getResolver,
                options,
                imports.result,
                () => imports.tokensOf(module.syntax.tokens),
                imports.countStage
            )
        ],
        /* Последней: сведения не вытесняют из Problems предупреждения. */
        [
            "sqlValues",
            true,
            createSqlValueStage(
                module,
                result,
                options.maxProblems,
                index,
                information
            )
        ]
    ];
}
