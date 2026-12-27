/*
 * Файл в UTF-8 без BOM или с двумя BOM подряд.
 *
 * RSL читает файл без BOM как CP866, и русские имена и строки портятся.
 * Разбор такого файла даёт непонятные ошибки в случайных местах, а причина
 * одна и называется здесь.
 */

import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { utf8ReadAsCp866 } from "../core/textDecoding";
import type { IIndexedModule } from "../workspaceIndex";
import { createOffsetDiagnostic } from "./diagnosticFactory";

const BYTE_ORDER_MARK = "\uFEFF";

export function buildRslEncodingDiagnostics(module: IIndexedModule): Diagnostic[] {
    const { source } = module;

    /* Первый BOM снят при чтении: здесь виден только лишний. */
    if (source.startsWith(BYTE_ORDER_MARK)) {
        return [createOffsetDiagnostic(
            module, 0, 1, DiagnosticSeverity.Warning,
            "В начале файла лишняя отметка BOM: сохраните файл заново " +
                "в UTF-8 с одним BOM",
            "extra-byte-order-mark"
        )];
    }

    const places = utf8ReadAsCp866(source);

    if (!places) {
        return [];
    }

    const comments = module.lex.tokens.filter(token => token.kind === "comment");
    const inCode = places.find(at => !comments.some(token =>
        token.start <= at && at < token.end));

    return [createOffsetDiagnostic(
        module,
        inCode ?? places[0],
        (inCode ?? places[0]) + 2,
        inCode === undefined
            ? DiagnosticSeverity.Information : DiagnosticSeverity.Warning,
        "Файл в UTF-8 без BOM: RS-Bank прочитает его как CP866, и русские " +
            (inCode === undefined ? "комментарии" : "строки и имена") +
            " испортятся. Сохраните файл в UTF-8 с BOM или в CP866",
        "missing-byte-order-mark"
    )];
}
