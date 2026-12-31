import { Diagnostic } from "vscode-languageserver";

import { normalizeRslRuleSeverity } from "../core/diagnosticRules";
import { IRslDiagnosticSettings } from "../interfaces";
import { RslScopeResolver } from "../scopeResolver";
import { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    buildConflictingImportDiagnostics
} from "./conflictingImportDiagnostics";
import { addAmbiguousReferenceDiagnostics } from "./declarationChecks";
import { deduplicateDiagnostics } from "./diagnosticFactory";
import { finishRslDiagnostics, MAX_COMPUTED_PROBLEMS } from "./diagnosticOrder";
import { normalizeDiagnosticSettings } from "./diagnosticSettings";
import {
    addLibraryImportDiagnostics,
    addSelfImportDiagnostics,
    createUnusedImportStage
} from "./importChecks";
import { createImportReferenceStage } from "./importReferenceStage";
import { buildMissingMacroDiagnostics } from "./missingMacroDiagnostics";
import { buildRslPlatformModuleDiagnostics } from "./platformModuleDiagnostics";
import { buildRedundantImportDiagnostics } from "./redundantImportDiagnostics";
import { buildSpecialVariableDiagnostics } from "./specialVariableDiagnostics";
import {
    emptyPlan,
    enabledStages,
    type IRslDiagnosticPlan,
    type IRslDiagnosticStageEntry
} from "./stages";
import { hasPendingRslImports } from "./undeclaredAssignmentDiagnostics";
import { buildUnknownVariableDiagnostics } from "./unknownVariableDiagnostics";

/** План межфайловой фазы: проверки, которым нужны другие файлы. */
export function planWorkspaceRslDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    sharedResolver?: RslScopeResolver,
    include?: (ruleId: string) => boolean
): IRslDiagnosticPlan {
    const options = normalizeDiagnosticSettings(settings);
    if (!options.enabled || options.maxProblems === 0) {
        return emptyPlan();
    }
    const result: Diagnostic[] = [];
    const resolver = sharedResolver || new RslScopeResolver(index);
    const stages: readonly IRslDiagnosticStageEntry[] = [
        /*
         * Ссылки Import собираются отдельным этапом — как и в локальной фазе.
         *
         * Их спрашивают почти все проверки этой фазы, а сам сбор — проход по
         * всему потоку токенов: на модуле 700 КБ он занимал поток на семнадцать
         * миллисекунд внутри первой же проверки. Результат запоминается на
         * версию потока токенов, поэтому дальше он бесплатен.
         */
        [
            "importReferences",
            options.structure || options.unusedImports,
            createImportReferenceStage(module)
        ],
        [
            "selfImport",
            options.structure,
            () => addSelfImportDiagnostics(module, index, result)
        ],
        [
            "libraryImports",
            options.structure,
            () => addLibraryImportDiagnostics(
                module, index, resolver.platformModuleCatalog, result
            )
        ],
        [
            "ambiguousReferences",
            options.ambiguousReferences,
            () => addAmbiguousReferenceDiagnostics(module, index, result)
        ],
        [
            "conflictingImports",
            options.ambiguousReferences,
            () => {
                result.push(...buildConflictingImportDiagnostics(
                    module,
                    resolver
                ));
            }
        ],
        [
            "unusedImports",
            options.unusedImports,
            createUnusedImportStage(module, index, resolver, result)
        ],
        [
            "redundantImports",
            options.redundantImports,
            () => {
                result.push(...buildRedundantImportDiagnostics(
                    module,
                    resolver
                ));
            }
        ],
        [
            "macroFileTargets",
            true,
            () => {
                result.push(...buildMissingMacroDiagnostics(module, resolver));
            }
        ],
        /*
         * Имя из справки платформы, чей модуль не подключён.
         *
         * Отвечает про доступность имени, то есть про то же, что и
         * прочие проверки этой фазы. Цена ограничена обратным
         * указателем каталога: разрешаются только те имена, которые
         * справка знает, а в обычном файле их нет вовсе.
         */
        [
            "platformModules",
            options.unknownVariables !== "off",
            () => {
                /* Имена ещё дочитываются: см. isRslImportContextPending. */
                if (hasPendingRslImports(resolver, module.uri)) {
                    return;
                }

                result.push(...buildRslPlatformModuleDiagnostics(
                    module,
                    resolver,
                    {
                        platformModules: resolver.platformModuleCatalog,
                        visibleModules: resolver.visiblePlatformModules(
                            module.uri
                        ),
                        limit: Math.max(
                            0,
                            options.maxProblems - result.length
                        )
                    }
                ));
            }
        ],
        [
            "specialVariables",
            options.unknownSpecialVariables !== "off",
            () => {
                /* Имена ещё дочитываются: см. isRslImportContextPending. */
                if (hasPendingRslImports(resolver, module.uri)) {
                    return;
                }

                result.push(...buildSpecialVariableDiagnostics(
                    module,
                    resolver,
                    {
                        mode: options.unknownSpecialVariables,
                        knownGlobalsFile:
                            options.unknownVariablesKnownGlobalsFile,
                        limit: Math.max(
                            0,
                            options.maxProblems - result.length
                        )
                    }
                ));
            }
        ],
        [
            "unknownVariables",
            (options.unknownVariables !== "off" ||
                options.unknownMembers) &&
                !options.unknownVariablesAuditFile,
            isCancelled => {
                /* Имена ещё дочитываются: см. isRslImportContextPending. */
                if (hasPendingRslImports(resolver, module.uri)) {
                    return;
                }

                result.push(...buildUnknownVariableDiagnostics(
                    module,
                    resolver,
                    {
                        mode: options.unknownVariables,
                        checkMembers: options.unknownMembers,
                        checkBases: options.unknownVariables !== "off",
                        knownGlobalsFile:
                            options.unknownVariablesKnownGlobalsFile,
                        /*
                         * Больше остатка лимита Problems искать незачем: лишнее
                         * всё равно отбросится, а на большом файле поиск
                         * лишнего — это сотни миллисекунд.
                         */
                        limit: Math.max(
                            0,
                            options.maxProblems - result.length
                        ),
                        isCancelled
                    }
                ));
            }
        ]
    ];

    return {
        stages: enabledStages(
            include
                ? stages.filter(([name]) => include(name))
                : stages
        ),
        hasCapacity: () => result.length <
            Math.max(options.maxProblems, MAX_COMPUTED_PROBLEMS),
        finish: () =>
            finishRslDiagnostics(
                deduplicateDiagnostics(result),
                options.maxProblems,
                normalizeRslRuleSeverity(options.rules)
            )
    };
}
