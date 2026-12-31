/**
 * Имена, которые файл не может объявить без Private: их заняла сама RSL.
 *
 * Проверено на интерпретаторе 30.12.2026 на `var log`, `var filename`,
 * `var Mod` и `macro GetTime()`: макрос не компилируется — «переопределение
 * идентификатора». С Private то же самое работает, а внутри макроса имя своё.
 * Замер это подтверждает: в rsmacro и базовой поставке десятки таких имён на
 * верхнем уровне, и почти все закрытые. Открытый Mod в form5354.mac и
 * clone_br.mac поставки — такая же ошибка.
 *
 * Один ответ для проверки, F2 и имён, которые придумывают рефакторинги.
 */

import { CompletionItemKind } from "vscode-languageserver";

import { getDefaults } from "../defaults";

export function isRslNameTakenByBuiltin(name: string): boolean {
    return getDefaults().find(name)?.kind === CompletionItemKind.Function;
}
