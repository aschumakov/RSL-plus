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

/** Показывает ли процедура свой текст, а не выполняет его. */
export function showsText(
    /** В нижнем регистре. */
    name: string,
    /** Объявлена в этом же файле: встроенную с тем же именем она закрывает. */
    isOwn: boolean
): boolean {
    return SHOWS_TEXT.has(name) && !isOwn || SHOWS_BY_NAME.test(name);
}
