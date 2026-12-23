import { CodeActionKind, type WorkspaceEdit } from "vscode-languageserver";

import { prepareExtractMacro } from "../../analysis/extractableBlock";
import { lineIndent, rslNamesInScope } from "../../analysis/procedureScope";
import { rangeInModule } from "../../core/documentPosition";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule } from "../../workspaceIndex";
import {
    freeRslName,
    keyword,
    singleFileEdit,
    type IRslRefactor,
    type IRslRefactorContext
} from "./refactorRegistry";

/**
 * Вынести выделенные операторы в отдельную процедуру: сама правка.
 *
 * Можно ли это сделать, решает analysis/extractableBlock: его же спрашивает
 * отчёт о качестве, когда советует, что вынести.
 */
export const extractMacroRefactor: IRslRefactor = {
    id: "extract.macro",
    kind: CodeActionKind.RefactorExtract,
    applies: context => prepareExtractMacro(context)
        ? [{ title: "RSL: вынести операторы в процедуру" }]
        : [],
    resolve: context => buildExtractMacro(context)
};

function buildExtractMacro(
    context: IRslRefactorContext
): WorkspaceEdit | undefined {
    const plan = prepareExtractMacro(context);

    if (!plan) {
        return undefined;
    }

    const { module } = context;
    const name = freeRslName(
        "Extracted",
        rslNamesInScope(module, plan.procedure)
    );
    const eol = module.lex.eol || "\n";
    const parameters = plan.parameters.join(", ");
    /*
     * Тело берётся с начала строки, а не с первого токена: иначе первая
     * строка приезжает без отступа, а остальные — со своим.
     */
    const body = module.source.slice(
        plan.start - plan.indent.length,
        plan.end
    );
    const outerIndent = lineIndent(module, plan.procedure.range.start);
    const inner = outerIndent + (context.options.indent || "    ");
    const after = tailOffset(module, plan.procedure);
    const lines = [
        "",
        outerIndent + keyword("Macro", context.options) + " " + name +
            "(" + parameters + ")",
        reindent(body, plan.indent, inner, eol)
    ];

    if (plan.returned) {
        lines.push(
            inner + keyword("return", context.options) + " " +
                plan.returned + ";"
        );
    }

    lines.push(outerIndent + keyword("End", context.options) + ";");

    const call = name + "(" + parameters + ");";

    return singleFileEdit(module, [
        {
            range: rangeInModule(module, plan.start, plan.end),
            newText: plan.returned ? plan.returned + " = " + call : call
        },
        {
            range: rangeInModule(module, after, after),
            newText: lines.join(eol) + eol
        }
    ]);
}

/** Смещение сразу за END процедуры, с начала следующей строки. */
function tailOffset(module: IIndexedModule, procedure: RslSymbol): number {
    const lineBreak = module.source.indexOf("\n", procedure.range.end);

    return lineBreak < 0 ? module.source.length : lineBreak + 1;
}

/** Тот же текст с другим отступом первого уровня. */
function reindent(
    body: string,
    from: string,
    to: string,
    eol: string
): string {
    return body
        .split(/\r?\n/u)
        .map(line => line.startsWith(from) ? to + line.slice(from.length) : line)
        .join(eol);
}
