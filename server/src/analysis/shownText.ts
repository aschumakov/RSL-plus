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
