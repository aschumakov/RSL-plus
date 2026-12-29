/**
 * Встроенные функции без последствий: ответ зависит только от аргументов.
 *
 * Имя говорит о вызове только тогда, когда объявления с этим именем не видно:
 * своя процедура Trim, хотя бы и из подключённого файла, вправе делать что
 * угодно.
 */
export const PURE_CALLS: ReadonlySet<string> = new Set([
    /* Строки, числа, даты. */
    "string", "mkstr", "strlen", "substr", "strset", "strupr", "strlwr",
    "strsubst", "strbrk", "strisnumber", "index", "trim", "ltrim", "rtrim",
    "codefor", "numtostr", "monname", "int", "double", "money", "numeric",
    "decimal", "floor", "abs", "round", "pow", "min", "max", "mod",
    "makedouble", "makemoney", "checkbits", "date", "time", "dttm",
    "dateshift", "valtype", "zerovalue", "ifthenelse", "asize"
]);
