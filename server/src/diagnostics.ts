import { Diagnostic } from "vscode-languageserver";

import { createWorkSlice, type IRslWorkSlice } from "./core/timeSlice";
import { deduplicateDiagnostics } from "./diagnostics/diagnosticFactory";
import { normalizeDiagnosticSettings } from "./diagnostics/diagnosticSettings";
import { planLocalRslDiagnostics } from "./diagnostics/localPlan";
import {
    type RslDiagnosticStageObserver,
    runDiagnosticPlan,
    runDiagnosticPlanChunked
} from "./diagnostics/stages";
import {
    type RslUnitDiagnosticsCache
} from "./diagnostics/unitDiagnosticsCache";
import { planWorkspaceRslDiagnostics } from "./diagnostics/workspacePlan";
import { IRslDiagnosticSettings } from "./interfaces";
import { RslScopeResolver } from "./scopeResolver";
import { IIndexedModule, WorkspaceIndex } from "./workspaceIndex";

/*
 * Точка входа диагностик.
 *
 * Планы двух фаз — в diagnostics/localPlan и diagnostics/workspacePlan, проверки
 * в модулях рядом с ними, исполнение плана в stages, перевод находок в протокол
 * LSP в diagnosticFactory, описание самих проверок в ruleRegistry.
 * Тип наблюдателя за этапами переэкспортируется: он часть внешнего договора,
 * и переносить его вместе с исполнением плана значило бы менять все места, где
 * он назван.
 */
export type { RslDiagnosticStageObserver } from "./diagnostics/stages";
export {
    DEFAULT_DIAGNOSTIC_SETTINGS,
    normalizeDiagnosticSettings
} from "./diagnostics/diagnosticSettings";
export {
    compareRslDiagnostics,
    finishRslDiagnostics
} from "./diagnostics/diagnosticOrder";

/**
 * Единая точка построения диагностик RSL.
 * Проверки используют уже готовые lexer/AST/workspace index и не читают файлы.
 */
export function buildLocalRslDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    /*
     * Отмена проверяется между этапами: доводить расчёт до конца для файла,
     * который пользователь покинул, значит задержать тот, который он ждёт.
     */
    isCancelled?: () => boolean,
    /*
     * Общий resolver сервера, если он есть.
     *
     * Свой resolver на каждый пересчёт означал бы холодные кэши на каждую
     * правку: на файле 700 КБ первое разрешение имени строит внутренние
     * индексы модуля и стоит около пятнадцати миллисекунд, а всего разрешений
     * там больше сотни миллисекунд. Общий resolver сбрасывает кэши сам — по
     * ревизии индекса и версии модуля.
     */
    sharedResolver?: RslScopeResolver,
    /*
     * Кэш диагностик по единицам документа, если он есть.
     *
     * Кэш принадлежит движку и живёт вместе с открытыми документами. Без него
     * файл считается целиком: у одиночного вызова владельца нет, и общий кэш
     * на модуль делил бы состояние между несвязанными расчётами.
     */
    unitCache?: RslUnitDiagnosticsCache
): Diagnostic[] {
    return runDiagnosticPlan(
        planLocalRslDiagnostics(
            module,
            index,
            settings,
            sharedResolver,
            unitCache
        ),
        isCancelled
    );
}

/**
 * Тот же расчёт порциями.
 *
 * Между этапами управление возвращается event loop, и только поэтому проверка
 * отмены имеет смысл: без паузы уведомление о смене активной вкладки до сервера
 * ещё не дошло и проверять было бы нечего.
 */
export async function buildLocalRslDiagnosticsChunked(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    isCancelled?: () => boolean,
    slice: IRslWorkSlice = createWorkSlice(),
    /* Длительность порций: по ней видно, какая проверка держит поток. */
    onStage?: RslDiagnosticStageObserver,
    /* См. buildLocalRslDiagnostics. */
    sharedResolver?: RslScopeResolver,
    unitCache?: RslUnitDiagnosticsCache
): Promise<Diagnostic[]> {
    return runDiagnosticPlanChunked(
        planLocalRslDiagnostics(
            module,
            index,
            settings,
            sharedResolver,
            unitCache
        ),
        isCancelled,
        slice,
        onStage
    );
}

/** Workspace-фаза не запускает parser/local rules повторно. */
export function buildWorkspaceRslDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    isCancelled?: () => boolean,
    /**
     * Общий resolver сервера.
     *
     * Для правила о необъявленных переменных он обязателен по существу: только
     * общий resolver знает про каталог прикладных модулей, а без каталога любой
     * `Import CommonInter` делал бы контекст непрозрачным — то есть правило
     * молчало бы всегда.
     */
    sharedResolver?: RslScopeResolver
): Diagnostic[] {
    return runDiagnosticPlan(
        planWorkspaceRslDiagnostics(module, index, settings, sharedResolver),
        isCancelled
    );
}

/** Межфайловая фаза порциями: см. buildLocalRslDiagnosticsChunked. */
export async function buildWorkspaceRslDiagnosticsChunked(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings,
    isCancelled?: () => boolean,
    sharedResolver?: RslScopeResolver,
    slice: IRslWorkSlice = createWorkSlice(),
    onStage?: RslDiagnosticStageObserver,
    /**
     * Какие проверки фазы считать; без него — все.
     *
     * Нужен лентам: они считаются и запоминаются по отдельности,
     * потому что зависимости у проверок разные.
     */
    include?: (ruleId: string) => boolean
): Promise<Diagnostic[]> {
    return runDiagnosticPlanChunked(
        planWorkspaceRslDiagnostics(
            module,
            index,
            settings,
            sharedResolver,
            include
        ),
        isCancelled,
        slice,
        onStage
    );
}

/** Полный результат для unit-тестов и batch-клиентов. */
export function buildRslDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    settings?: IRslDiagnosticSettings
): Diagnostic[] {
    const options = normalizeDiagnosticSettings(settings);
    const local = buildLocalRslDiagnostics(module, index, settings);
    const remaining = Math.max(0, options.maxProblems - local.length);
    const workspace = remaining > 0
        ? buildWorkspaceRslDiagnostics(module, index, {
            ...(settings || {}),
            maxProblems: remaining
        })
        : [];
    return deduplicateDiagnostics([...local, ...workspace])
        .slice(0, options.maxProblems);
}
