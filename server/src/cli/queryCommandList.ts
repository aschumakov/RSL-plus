/**
 * Команды запросов: def, symbols, outline, imports, hierarchy, refs, quality,
 * index.
 *
 * Отвечают агенту и человеку по индексу, который строит сервер: одна
 * строка на результат, `путь:строка  сигнатура`, или JSON Lines. Ответ на
 * вопрос «где объявлен X» — несколько строк вместо вывода grep по всему
 * проекту.
 *
 * Индекс ищется там же, где его пишет сервер (core/indexDirectory). Нет
 * индекса — состав читается из файлов, и в stderr об этом предупреждение:
 * ответ тот же, но дольше. `rsl-plus index build` строит его заранее.
 */

export const RSL_QUERY_COMMANDS = [
    "def",
    "symbols",
    "outline",
    "imports",
    "hierarchy",
    "refs",
    "changes",
    "text",
    "quality",
    "index"
] as const;
