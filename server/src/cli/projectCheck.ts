import * as path from "path";

import { RslProjectAnalysis } from "../application/projectAnalysis";
import {
    readRslProjectSettings,
    RSL_PROJECT_SETTINGS_FILE,
    type IRslProjectSettings
} from "../config/projectSettingsFile";
import type { IRslDiagnosticSettings } from "../interfaces";
import { importSourceOf, type RslCliCatalog } from "../indexing/projectCatalog";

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
    /**
     * Состав проекта: из него берутся список файлов и их Import.
     * Открыт или сверен в этом же запросе.
     */
    catalog: RslCliCatalog,
    /**
     * Искать и неизвестные имена, если проект сам не решил, искать ли их:
     * вызывающий отберёт из них новые. Вышло ли так — в namesForced.
     */
    withNames = false
): {
    analysis: RslProjectAnalysis;
    settings?: IRslProjectSettings;
    namesForced: boolean;
} {
    const settings = readRslProjectSettings(
        path.join(contextRoot, RSL_PROJECT_SETTINGS_FILE),
        contextRoot
    );
    const chosen = withoutLimit(settings?.problems.length === 0
        ? settings.diagnostics
        : undefined);
    const namesForced = withNames && !chosen?.unknownVariables;
    const analysis = new RslProjectAnalysis({
        contextRoot,
        settings: namesForced
            ? { ...chosen, unknownVariables: "strict" }
            : chosen,
        libraryPaths,
        scannedLibraries: catalog.libraries,
        /* Порядок тот же, что у собственного обхода. */
        files: [...catalog.files].sort(),
        importSource: importSourceOf(() => catalog, undefined, true),
        recordOf: file => catalog.loadedRecord(file),
        log: () => undefined
    });

    analysis.prepare();

    return { analysis, settings, namesForced };
}
