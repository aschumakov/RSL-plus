import type { IRslQualitySettings } from "../../../shared/protocol/quality";

/* Сам отчёт описан в shared/protocol: его читает и клиент. */
export type {
    IRslComplexityRow,
    IRslQualityDetail,
    IRslQualityFinding,
    IRslQualityReport,
    IRslQualitySettings,
    IRslQualityUnitRow,
    RslQualityLevel,
    RslQualityRule
} from "../../../shared/protocol/quality";

export const DEFAULT_QUALITY_SETTINGS: IRslQualitySettings = {
    maxComplexity: 25,
    maxNesting: 4,
    maxLines: 200,
    maxParameters: 7,
    repeatedValues: 3,
    sqlConcatenation: true,
    hideStrings: false
};

/** Настройки из редактора или rsl-plus.json; негодное значение — по умолчанию. */
export function readQualitySettings(
    input: Record<string, unknown>,
    defaults: IRslQualitySettings
): IRslQualitySettings {
    const limit = (value: unknown, fallback: number): number =>
        typeof value === "number" && value >= 0 ? Math.floor(value) : fallback;
    const flag = (value: unknown, fallback: boolean): boolean =>
        typeof value === "boolean" ? value : fallback;

    return {
        maxComplexity: limit(input.maxComplexity, defaults.maxComplexity),
        maxNesting: limit(input.maxNesting, defaults.maxNesting),
        maxLines: limit(input.maxLines, defaults.maxLines),
        maxParameters: limit(input.maxParameters, defaults.maxParameters),
        repeatedValues: limit(input.repeatedValues, defaults.repeatedValues),
        sqlConcatenation: flag(
            input.sqlConcatenation, defaults.sqlConcatenation
        ),
        hideStrings: flag(input.hideStrings, defaults.hideStrings)
    };
}
