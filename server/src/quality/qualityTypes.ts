import type { Range } from "vscode-languageserver";

import type { ISourceNote } from "../analysis/codeUnits";

/**
 * Отчёт о качестве кода: что в файле стоит упростить.
 *
 * Это не диагностика. Ошибки живут в Problems и считаются сами, а здесь —
 * советы, и отдаются они только по команде: в старом файле их десятки, и
 * постоянно висящими они закрыли бы настоящие ошибки.
 */

/** Насколько замечание важно: сперва показываются старшие. */
export type RslQualityLevel = "high" | "medium" | "low";

export type RslQualityRule =
    | "complexity"
    | "nesting"
    | "length"
    | "parameters"
    | "condition"
    | "sql-value"
    | "sql-loop"
    | "transaction-wait"
    | "onerror"
    | "same-branches"
    | "commented-code"
    | "constant"
    | "repeat"
    | "problem";

/** Пороги; ноль выключает проверку. */
export interface IRslQualitySettings {
    maxComplexity: number;
    maxNesting: number;
    maxLines: number;
    maxParameters: number;
    /** Со скольких сравнений значение просится в константу. */
    repeatedValues: number;
    /** Искать значения, вклеенные в текст SQL. */
    sqlConcatenation: boolean;
    /** Не показывать значения строк и комментарии: см. hiddenStrings.ts. */
    hideStrings: boolean;
}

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

/** Место, поясняющее замечание. */
export type IRslQualityDetail = ISourceNote;

export interface IRslQualityFinding {
    rule: RslQualityRule;
    /** Код сообщения Problems, если замечание пришло оттуда. */
    code?: string;
    level: RslQualityLevel;
    /** Номер строки таблицы units, к которой относится замечание. */
    unit?: number;
    range: Range;
    message: string;
    /** Пусто, если всё сказано в сообщении. */
    advice: string;
    details?: IRslQualityDetail[];
    /** Готовый код вместо нынешнего: место и новый текст. */
    fix?: IRslQualityDetail[];
    /** Два одинаковых участка: их можно открыть в сравнении. */
    compare?: [Range, Range];
    /** Участок, который умеет вынести «Вынести операторы в процедуру». */
    extract?: Range;
}

/** Макрос, метод или код вне макросов. */
export interface IRslQualityUnitRow {
    name: string;
    kind: "macro" | "body";
    range: Range;
    /** Строки кода без пустых, комментариев и строк с одним текстом SQL. */
    codeLines: number;
    sqlLines: number;
    complexity: number;
    nesting: number;
    parameters: number;
    sqlCalls: number;
    findings: number;
    level?: RslQualityLevel;
}

/** Из чего сложилась сложность: дерево, развёрнутое в строки. */
export interface IRslComplexityRow {
    range: Range;
    depth: number;
    text: string;
    cost: number;
}

export interface IRslQualityReport {
    scope: "file" | "macro" | "class";
    uri: string;
    /** Имя файла либо полное имя макроса или класса: `Класс.Метод`. */
    title: string;
    range: Range;
    limits: IRslQualitySettings;
    units: IRslQualityUnitRow[];
    findings: IRslQualityFinding[];
    /** Проверка файла ещё не закончена: сообщений Problems в отчёте нет. */
    problemsPending?: boolean;
    /** Только для одного макроса. */
    complexity?: IRslComplexityRow[];
}
