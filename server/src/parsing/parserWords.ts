/*
 * Наборы слов, по которым парсер узнаёт предложения и блоки.
 *
 * Сами слова описаны в language/rslLanguageReference; своих перечней здесь
 * нет.
 */

import {
    BLOCK_BOUNDARY_KEYWORDS,
    DECLARATION_MODIFIERS,
    RESERVED_WORDS,
    STATEMENT_KEYWORDS as STATEMENT_KEYWORDS_LIST
} from "../language/rslLanguageReference";

/*
 * Состав ключевых слов, границ блоков и спецификаторов описан один раз в
 * language/rslLanguageReference. Раньше parser держал собственные копии, и они
 * расходились с остальными: например ELSE отсутствовал в списке
 * зарезервированных имён, а PUBLIC числился модификатором в compact-модели, но
 * не здесь — из-за чего один и тот же файл разбирался по-разному.
 */
export const RESERVED = new Set(RESERVED_WORDS);
export const BLOCK_BOUNDARIES = new Set(BLOCK_BOUNDARY_KEYWORDS);
export const STATEMENT_KEYWORDS = new Set(STATEMENT_KEYWORDS_LIST);
export const MODIFIERS = new Set(DECLARATION_MODIFIERS);

/**
 * Добавляет элементы в конец массива без spread.
 *
 * target.push(...source) передаёт каждый элемент отдельным аргументом, а
 * лимит аргументов вызова в V8 упирается в размер стека: на одном выражении
 * примерно от 150КБ (свыше ~100 тысяч токенов) разбор падал с
 * "RangeError: Maximum call stack size exceeded". Файл при этом полностью
 * корректный — просто один очень длинный оператор.
 */
export function appendAll<T>(target: T[], source: readonly T[]): void {
    for (const item of source) {
        target.push(item);
    }
}
