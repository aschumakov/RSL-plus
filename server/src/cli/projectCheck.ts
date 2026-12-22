import * as path from "path";

import { RslProjectAnalysis } from "../analysis/projectAnalysis";
import {
    readRslProjectSettings,
    RSL_PROJECT_SETTINGS_FILE,
    type IRslProjectSettings
} from "../core/projectSettingsFile";
import type { IRslDiagnosticSettings } from "../interfaces";

/** Ноль — не предел, а «проверки выключены». */
function withoutLimit(
    settings: IRslDiagnosticSettings | undefined
): IRslDiagnosticSettings | undefined {
    return settings?.maxProblems
        ? { ...settings, maxProblems: undefined }
        : settings;
}

/**
 * Проверка файлов с настройками проекта для команд запросов.
 *
 * Негодный rsl-plus.json их не останавливает, в отличие от check: правила
 * берутся по умолчанию, а ошибки файла называет вызывающий. Сообщения
 * отдаются все: отчёт считает их, а changes сравнивает две версии файла.
 */
export function openProjectCheck(
    contextRoot: string,
    libraryPaths: readonly string[],
    /** Файлы проекта, если их список уже составлен. */
    files?: readonly string[]
): { analysis: RslProjectAnalysis; settings?: IRslProjectSettings } {
    const settings = readRslProjectSettings(
        path.join(contextRoot, RSL_PROJECT_SETTINGS_FILE),
        contextRoot
    );
    const analysis = new RslProjectAnalysis({
        contextRoot,
        settings: withoutLimit(settings?.problems.length === 0
            ? settings.diagnostics
            : undefined),
        libraryPaths,
        /* Порядок тот же, что у собственного обхода. */
        files: files && [...files].sort(),
        log: () => undefined
    });

    analysis.prepare();

    return { analysis, settings };
}
