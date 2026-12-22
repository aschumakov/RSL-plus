import {
    Diagnostic,
    DiagnosticSeverity
} from "vscode-languageserver";

import { isStandardHandler } from "../features/standardHandlers";
import { GetPositionalHandlerNamesFromTokens } from "../execMacroDefinition";
import type { IRslSyntaxNode } from "../syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";

interface IDiagnosticData {
    start?: number;
    end?: number;
    name?: string;
    parameter?: boolean;
}

/**
 * Правила, зависящие от особенностей RS-Bank, но не от общей грамматики RSL.
 */
export function applyProjectDiagnosticRules(
    module: IIndexedModule,
    diagnostics: Diagnostic[]
): Diagnostic[] {
    const requiredParameters =
        collectRequiredParameters(
            module,
            collectUnusedParameters(diagnostics)
        );

    return diagnostics
        .filter(diagnostic =>
            !requiredParameters.has(diagnostic)
        )
        .map(diagnostic => {
            if (String(diagnostic.code || "") !== "duplicate-import") {
                return diagnostic;
            }

            /* Повторный Import — предупреждение, а не информационная подсказка. */
            const { tags: _tags, ...warning } = diagnostic;

            return {
                ...warning,
                severity: DiagnosticSeverity.Warning
            };
        });
}

/** Неиспользуемые параметры по началу объявления. */
function collectUnusedParameters(
    diagnostics: Diagnostic[]
): Map<number, Diagnostic> {
    const result = new Map<number, Diagnostic>();

    for (const diagnostic of diagnostics) {
        if (String(diagnostic.code || "") !== "unused-declaration") {
            continue;
        }

        const data = diagnostic.data as IDiagnosticData | undefined;

        if (data?.parameter && typeof data.start === "number") {
            result.set(data.start, diagnostic);
        }
    }

    return result;
}

/**
 * Неиспользуемые параметры, которые нельзя убрать, — о них молчим.
 *
 * У обработчика подпись задаёт тот, кто его зовёт: ядро RS-Bank или
 * RunDialog. У остальных Macro не убрать параметр перед используемым —
 * сдвинутся следующие:
 *
 *     Macro Test(a, b, c, d, e)
 *
 * Если c используется, а d и e нет — предупреждаем только о d и e.
 */
function collectRequiredParameters(
    module: IIndexedModule,
    unusedByStart: Map<number, Diagnostic>
): Set<Diagnostic> {
    const result = new Set<Diagnostic>();

    if (unusedByStart.size === 0) {
        return result;
    }

    const callbackHandlers = GetPositionalHandlerNamesFromTokens(
        module.lex.tokens
    );

    walkSyntax(module.syntax.root, node => {
        if (node.kind !== "MacroDeclaration") {
            return;
        }

        const unused = node.children
            .filter(child => child.kind === "Parameter")
            .map(parameter => unusedByStart.get(parameter.start));
        const required = isStandardHandler(node.name) ||
            callbackHandlers.has(normalizeName(node.name))
            ? unused
            : unused.slice(0, unused.lastIndexOf(undefined) + 1);

        for (const diagnostic of required) {
            if (diagnostic) {
                result.add(diagnostic);
            }
        }
    });

    return result;
}

function normalizeName(value: string | undefined): string {
    return (value || "").trim().toLowerCase();
}

function walkSyntax(
    node: IRslSyntaxNode,
    action: (node: IRslSyntaxNode) => void
): void {
    action(node);
    node.children.forEach(child => walkSyntax(child, action));
}
