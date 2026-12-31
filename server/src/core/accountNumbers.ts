/*
 * Номера счетов, ИИН и БИН в тексте: как их узнать, скрыть и не разрезать.
 *
 * Разрезать важно не меньше, чем скрыть: от номера, попавшего на край
 * укороченной строки, остаётся половина, и узнать её уже нельзя.
 */

export const HIDDEN_NUMBER = "[номер скрыт]";

/** Счёт IBAN Казахстана, в том числе с пробелами, и 12 цифр ИИН или БИН. */
const NUMBERS = new RegExp(
    "(?<![\\p{L}\\p{N}_])(?:KZ\\d{2}(?: ?[0-9A-Z]{4}){4}|\\d{12})(?![\\p{L}\\p{N}_])",
    "giu"
);
/** Длиннее номер не бывает, вместе с пробелами и соседним знаком. */
const LONGEST = 32;

export const hideNumbers = (text: string): string =>
    text.replace(NUMBERS, HIDDEN_NUMBER);

/** Место не дальше `at`, где строку можно разрезать, не задев номер. */
export function cutBefore(text: string, at: number): number {
    const from = Math.max(0, at - LONGEST);

    for (const match of text.slice(from, at + LONGEST).matchAll(NUMBERS)) {
        const start = from + match.index;

        if (start < at && at < start + match[0].length) {
            return start;
        }
    }

    return at;
}

/**
 * Строка не длиннее `limit`; обрезанная кончается многоточием.
 *
 * shown — место, которое должно остаться видно: у длинной строки ради него
 * обрезается и начало.
 */
export function clip(text: string, limit: number, shown = 0): string {
    if (shown > limit * 3 / 4 && text.length > limit) {
        const from = Math.min(shown - (limit >> 1), text.length - limit + 1);

        return "…" + clip(text.slice(cutBefore(text, from)), limit - 1);
    }

    return text.length > limit
        ? text.slice(0, cutBefore(text, limit - 1)) + "…"
        : text;
}
