/**
 * Отдать ход очереди событий.
 *
 * Длинная работа сервера режется на части этим вызовом: между частями
 * успевают пройти запросы редактора — подсказка, переход, Hover.
 */
export function yieldToEventLoop(): Promise<void> {
    return new Promise(resolve => setImmediate(resolve));
}
