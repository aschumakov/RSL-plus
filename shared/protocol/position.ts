/*
 * Место и диапазон в файле.
 *
 * Как в LSP: строки и столбцы с нуля. Люди и jsonl видят счёт с единицы.
 */

/** Место в файле: как в LSP, строки и столбцы с нуля. */
export interface IRslPosition {
    line: number;
    character: number;
}

export interface IRslRange {
    start: IRslPosition;
    end: IRslPosition;
}

/** Место в файле и что о нём сказать. */
export interface IRslSourceNote {
    range: IRslRange;
    text: string;
}
