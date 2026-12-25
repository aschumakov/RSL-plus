/*
 * Запросы поиска и замены по структуре.
 *
 * Команды — в client/src/commands/structuralSearch, поиск — в features/search.
 */

import type { IRslRange } from "./position";

export interface IRslStructuralSearchRequest {
    /** Образец: вызов с заполнителями. */
    pattern: string;
    /** Сколько совпадений показывать; остальное не ищется. */
    limit?: number;
}

export interface IRslStructuralSearchHit {
    uri: string;
    range: IRslRange;
    /** Текст совпавшего вызова: показывается в списке. */
    text: string;
    bindings: Record<string, string>;
}

export interface IRslStructuralSearchAnswer {
    hits: IRslStructuralSearchHit[];
    /** Сколько файлов действительно прочитано. */
    scannedFiles: number;
    /** Сколько отсеяно до чтения. */
    skippedFiles: number;
    problem?: string;
    cancelled?: boolean;
    /** Достигнут предел: показано не всё. */
    truncated?: boolean;
}

export interface IRslStructuralReplaceRequest {
    pattern: string;
    replacement: string;
    /** Сколько замен готовить; остальное не ищется. */
    limit?: number;
}

/** Одна замена: что было и что станет. */
export interface IRslStructuralReplacePreview {
    uri: string;
    range: IRslRange;
    before: string;
    after: string;
}

/** Подготовленная замена: что покажет предпросмотр. */
export interface IRslPreparedReplacement {
    previews: IRslStructuralReplacePreview[];
    files: number;
    replacements: number;
    scannedFiles: number;
    skippedFiles: number;
    problem?: string;
    cancelled?: boolean;
    truncated?: boolean;
    /** Совпадения, вложенные в другие: заменять их нельзя. */
    overlapping: number;
    /** Номер подготовленного: его называет применение. */
    replaceId?: string;
}

export interface IRslAppliedReplacement {
    /** WorkspaceEdit в виде LSP. */
    edit?: unknown;
    files: number;
    replacements: number;
    /** Файлы, изменившиеся после подготовки: их правки отброшены. */
    staleFiles: string[];
    problem?: string;
}
