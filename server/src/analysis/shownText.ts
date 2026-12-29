/**
 * Встроенные процедуры, которые только показывают свой текст.
 *
 * Текст в них не выполняется, на что бы ни был похож: `MsgBox("select …")`
 * запросом не станет, а `"commit"` транзакцию не закроет.
 */
export const SHOWS_TEXT: ReadonlySet<string> = new Set([
    "msgbox", "msgboxex", "confwin", "errbox", "errprint", "message", "print",
    "println", "trace", "initprogress", "useprogress", "begaction",
    "changeaction", "runerror"
]);
/** Так называют свои процедуры, которые пишут в протокол или на экран. */
const SHOWS_BY_NAME = /^error$|(?<!dia|cata)log(?!in|ic)|msg|ошиб|сообщ/iu;

/**
 * Похоже ли по имени, что процедура только показывает текст.
 *
 * Это догадка: `ReadMsgQueue` и `RunLogSql` текст выполняют. Отвечает тело
 * процедуры, см. sql/sqlRunner.
 */
export const soundsLikeShowing = (name: string): boolean =>
    SHOWS_BY_NAME.test(name);
