import { normalizeRslRuleSeverity } from "../core/diagnosticRules";
import { IRslDiagnosticSettings } from "../interfaces";
import { RslScopeResolver } from "../scopeResolver";
import { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { deduplicateDiagnostics } from "./diagnosticFactory";
import { finishRslDiagnostics, MAX_COMPUTED_PROBLEMS } from "./diagnosticOrder";
import { normalizeDiagnosticSettings } from "./diagnosticSettings";
import { rslClosingStages, rslNameStages } from "./localNameStages";
import { createRslLocalPlanContext } from "./localPlanContext";
import { rslStatementStages, rslTextStages } from "./localTextStages";
import { emptyPlan, enabledStages, type IRslDiagnosticPlan } from "./stages";
import { type RslUnitDiagnosticsCache } from "./unitDiagnosticsCache";

/** План локальной фазы: проверки, которым хватает своего файла. */
export function planLocalRslDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    sharedResolver?: RslScopeResolver,
    unitCache?: RslUnitDiagnosticsCache
): IRslDiagnosticPlan {
    const options = normalizeDiagnosticSettings(settings);

    if (!options.enabled || options.maxProblems === 0) {
        return emptyPlan();
    }

    const context = createRslLocalPlanContext(
        module,
        index,
        options,
        sharedResolver,
        unitCache
    );
    const { result, units, imports } = context;
    /*
     * Расчёт идёт дальше предела публикации.
     *
     * Прежде расчёт обрывался на двухсотом сообщении, и это отменяло запись в
     * кэш: неполный результат запоминать нельзя. Файл, набравший предел, из-за
     * этого пересчитывался целиком на каждую правку — и обрыв обходился
     * дороже полного расчёта. На printdog.mac полный расчёт стоит 71 мс против
     * 92 мс с обрывом, на taxoutmesBody.mac 49 против 73: с обрывом каждый
     * расчёт холодный, без обрыва второй берёт единицы из кэша.
     *
     * Предел публикации остался на месте — он применяется к готовому ответу.
     * Предел расчёта нужен только как страховка от файла, который найдёт
     * сообщений на порядки больше: у самого шумного файла проверенного проекта
     * их 2409.
     */
    const computeLimit = Math.max(options.maxProblems, MAX_COMPUTED_PROBLEMS);
    const hasCapacity = (): boolean => result.length < computeLimit;

    /*
     * Этапы перечислены таблицей, а не цепочкой if.
     *
     * Так между ними есть одна общая точка, где проверяется и лимит
     * maxProblems, и отмена: расчёт для файла, который пользователь уже
     * покинул или успел изменить, прекращается на ближайшей границе, а не
     * доводится до конца. Порядок значим — ошибки идут раньше предупреждений,
     * чтобы maxProblems не скрывал более важные сообщения.
     */
    const enabled = enabledStages([
        ...rslTextStages(context),
        ...rslNameStages(context),
        ...rslStatementStages(context),
        ...rslClosingStages(context)
    ]);

    return {
        stages: enabled,
        hasCapacity,
        finish: (complete: boolean) => {
            const found = units.finish(complete, enabled);

            return finishRslDiagnostics(
                deduplicateDiagnostics([
                    ...result,
                    ...found,
                    ...imports.finish(complete, enabled)
                ]),
                options.maxProblems,
                normalizeRslRuleSeverity(options.rules)
            );
        }
    };
}
