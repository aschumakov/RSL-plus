/**
 * Точки входа шага операции: процедуры, которые зовёт само ядро RS-Bank.
 *
 * Какой макрос стоит на шаге, записано в базе, поэтому в исходниках вызова
 * нет, а «не используется» было бы неправдой. Имена проверены по поставке:
 * каждое объявлено в десятках макросов шагов, а вызовов почти нет.
 */
const STEP_ENTRIES = new Set([
    "executestep",
    "executecasestep",
    "executeparamstep",
    "massexecutestep",
    "prepmassexecutestep",
    "postmassexecutestep",
    "poststep",
    "poststepaction",
    "checkstepaction",
    "printstepdocs"
]);

export const isRslStepEntry = (name: string): boolean =>
    STEP_ENTRIES.has(name.toLowerCase());

export const STEP_ENTRY_NOTE =
    "по имени это точка входа шага операции: её зовёт ядро RS-Bank, " +
    "а какой шаг — записано в базе";
