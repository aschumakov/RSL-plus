import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import { getDefaults } from "../defaults";
import { normalizeIdentifier } from "../parsing/lexer";
import type { IIndexedModule } from "../workspaceIndex";
import { createOffsetDiagnostic, findObjectNameRange } from "./diagnosticFactory";

/**
 * Публичное имя файла совпало со встроенной процедурой: `var log = "";`.
 *
 * Проверено на интерпретаторе 30.12.2026 на `var log`, `var filename` и
 * `macro GetTime()`: макрос не компилируется — «переопределение
 * идентификатора». С Private то же самое работает, а внутри макроса имя своё.
 * Замер это подтверждает: в rsmacro и базовой поставке десятки таких имён на
 * верхнем уровне, и все, кроме UNSURE, закрытые.
 *
 * Классы и константы не проверены, поэтому о них проверка молчит.
 */
export const RSL_BUILTIN_REDEFINITION_CODE = "builtin-redefinition";

const DECLARED_KINDS = new Set<number>([
    CompletionItemKind.Variable,
    CompletionItemKind.Function
]);

/**
 * Эти имена поставка объявляет открыто: `Mod` — в form5354.mac и
 * clone_br.mac, `ActiveX` — в заглушках rslx.mac. Заняты ли они так же, как
 * остальные, не проверено.
 */
const UNSURE = new Set(["mod", "activex"]);

export function buildRslBuiltinNameDiagnostics(
    module: IIndexedModule
): Diagnostic[] {
    const builtins = getDefaults();

    return module.symbolTree.children.flatMap(symbol => {
        const builtin = !symbol.isPrivate && DECLARED_KINDS.has(symbol.kind) &&
            !UNSURE.has(normalizeIdentifier(symbol.name))
            ? builtins.find(symbol.name) : undefined;

        if (builtin?.kind !== CompletionItemKind.Function) {
            return [];
        }

        const { start, end } = findObjectNameRange(module, symbol);

        return createOffsetDiagnostic(
            module, start, end, DiagnosticSeverity.Error,
            `Имя «${symbol.name}» занято встроенной процедурой: макрос не ` +
                "запустится, «переопределение идентификатора». Добавьте " +
                "Private или переименуйте",
            RSL_BUILTIN_REDEFINITION_CODE
        );
    });
}
