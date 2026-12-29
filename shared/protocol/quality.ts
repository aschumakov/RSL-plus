import type { IRslPosition, IRslRange, IRslSourceNote } from "./position";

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

/** Место, поясняющее замечание. */
export type IRslQualityDetail = IRslSourceNote;

export interface IRslQualityFinding {
    rule: RslQualityRule;
    /** Код сообщения Problems, если замечание пришло оттуда. */
    code?: string;
    level: RslQualityLevel;
    /** Код может работать неверно; нет — это о порядке и устройстве кода. */
    defect?: true;
    /** Номер строки таблицы units, к которой относится замечание. */
    unit?: number;
    range: IRslRange;
    message: string;
    /** Пусто, если всё сказано в сообщении. */
    advice: string;
    details?: IRslQualityDetail[];
    /** Готовый код вместо нынешнего: место и новый текст. */
    fix?: IRslQualityDetail[];
    /** Два одинаковых участка: их можно открыть в сравнении. */
    compare?: [IRslRange, IRslRange];
    /** Участок, который умеет вынести «Вынести операторы в процедуру». */
    extract?: IRslRange;
}

/** Макрос, метод или код вне макросов. */
export interface IRslQualityUnitRow {
    name: string;
    kind: "macro" | "body";
    range: IRslRange;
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
    range: IRslRange;
    depth: number;
    text: string;
    cost: number;
}

export interface IRslQualityReport {
    scope: "file" | "macro" | "class";
    uri: string;
    /** Имя файла либо полное имя макроса или класса: `Класс.Метод`. */
    title: string;
    range: IRslRange;
    limits: IRslQualitySettings;
    units: IRslQualityUnitRow[];
    findings: IRslQualityFinding[];
    /** Сколько чего: ошибки среди важных и прочих не считаются. */
    totals: Record<"defects" | RslQualityLevel, number>;
    /** Проверка файла ещё не закончена: сообщений Problems в отчёте нет. */
    problemsPending?: boolean;
    /** Только для одного макроса. */
    complexity?: IRslComplexityRow[];
}

export interface IRslQualityParams {
    textDocument: { uri: string };
    /** Нет — отчёт обо всём файле. */
    position?: IRslPosition;
}

/** Сам отчёт и он же текстом: для буфера обмена и для ИИ. */
export interface IRslQualityAnswer {
    report: IRslQualityReport;
    text: string;
}
