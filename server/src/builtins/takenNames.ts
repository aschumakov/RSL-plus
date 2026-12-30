/**
 * Имена, которые файл не может объявить без Private: их заняла сама RSL.
 *
 * Проверено на интерпретаторе 30.12.2026 на `var log`, `var filename` и
 * `macro GetTime()`: макрос не компилируется — «переопределение
 * идентификатора». С Private то же самое работает, а внутри макроса имя своё.
 * Замер это подтверждает: в rsmacro и базовой поставке десятки таких имён на
 * верхнем уровне, и все, кроме UNSURE, закрытые.
 *
 * Один ответ для проверки, F2 и имён, которые придумывают рефакторинги.
 */

import { CompletionItemKind } from "vscode-languageserver";

import { getDefaults } from "../defaults";
import { normalizeIdentifier } from "../parsing/lexer";

/**
 * Эти имена поставка объявляет открыто: `Mod` — в form5354.mac и
 * clone_br.mac, `ActiveX` — в заглушках rslx.mac. Заняты ли они так же, как
 * остальные, не проверено.
 */
const UNSURE = new Set(["mod", "activex"]);

export function isRslNameTakenByBuiltin(name: string): boolean {
    return !UNSURE.has(normalizeIdentifier(name)) &&
        getDefaults().find(name)?.kind === CompletionItemKind.Function;
}
