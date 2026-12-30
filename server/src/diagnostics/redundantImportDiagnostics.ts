/*
 * Import, который уже приходит через другой Import.
 *
 * Что Import лишний и его можно убрать, решает
 * analysis/imports/redundantImports; здесь только сообщение.
 */

import {
    Diagnostic,
    DiagnosticSeverity,
    DiagnosticTag
} from "vscode-languageserver";

import { findRedundantImports } from "../analysis/imports/redundantImports";
import { importTitle } from "../execMacroDefinition";
import { positionAtOffset } from "../core/documentPosition";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";

export function buildRedundantImportDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver
): Diagnostic[] {
    return findRedundantImports(module, resolver).map(item => ({
        severity: DiagnosticSeverity.Information,
        range: {
            start: positionAtOffset(
                module.lex.lineStarts,
                item.reference.start
            ),
            end: positionAtOffset(module.lex.lineStarts, item.reference.end)
        },
        message:
            `Модуль ${importTitle(item.reference)} уже импортирован через ` +
            `${importTitle(item.provider)}`,
        source: "RSL parser",
        code: "redundant-import",
        tags: [DiagnosticTag.Unnecessary],
        data: {
            start: item.reference.start,
            end: item.reference.end,
            moduleName: item.reference.moduleName
        }
    }));
}
