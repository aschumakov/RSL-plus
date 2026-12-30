/*
 * Как имя модуля пишут в Import: с кавычками или без.
 *
 * Отдельно от moduleName: тому хватает строк, а здесь нужен список слов языка.
 */

import { isRslFileName } from "./moduleName";
import { isReservedWord } from "./rslLanguageReference";

/** Имя, которое в Import пишется без кавычек. */
const PLAIN_NAME = /^[A-Za-zА-Яа-яЁё_][A-Za-zА-Яа-яЁё0-9_]{0,79}$/u;

/**
 * Прочтётся ли имя в Import без кавычек: не только буквы, но и не слово
 * языка — `Import end;` закончил бы файл — и не длиннее предела имени.
 */
export function isPlainModuleName(name: string): boolean {
    return PLAIN_NAME.test(name) && !isReservedWord(name);
}

/** Расширение, которое RSL понимает сам: `.mac` к нему не приписывают. */
const COMPILED = /\.(?:d32|dlm|rsm)$/iu;

/** Имя модуля, каким его вписывают в Import: `lib` или `"gtconst.inc"`. */
export function rslImportText(name: string): string {
    return name.split(/[\\/]/u).every(isPlainModuleName)
        ? name
        : "\"" + (isRslFileName(name) || COMPILED.test(name)
            ? name : name + ".mac")
            .replace(/\\/gu, "\\\\") + "\"";
}
