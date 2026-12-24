import { CodeActionKind, type WorkspaceEdit } from "vscode-languageserver";

import { prepareExtractMacro } from "../../analysis/extractableBlock";
import { lineIndent, rslNamesInUse } from "../../analysis/procedureScope";
import { rangeInModule } from "../../core/documentPosition";
import { lowerBoundTokenIndex } from "../../parsing/lexer";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule } from "../../workspaceIndex";
import {
    freeRslName,
    keyword,
    replaceRslCode,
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
    const name = freeRslName("Extracted", rslNamesInUse(module));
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
    /*
     * Процедура файла — Private: иначе её имя увидят и те, кто файл
     * подключает, и `Extracted` соседнего модуля станет неоднозначным.
     * Метод класса и вложенная процедура остаются как есть: их снаружи и так
     * не видно.
     */
    const atFileLevel = module.symbolTree.children.includes(plan.procedure);
    const lines = [
        "",
        outerIndent +
            (atFileLevel ? keyword("Private", context.options) + " " : "") +
            keyword("Macro", context.options) + " " + name +
            "(" + parameters + ")",
        reindent(module, plan.start - plan.indent.length, body,
            plan.indent, inner, eol)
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
        replaceRslCode(
            module,
            plan.start,
            plan.end,
            plan.returned ? plan.returned + " = " + call : call
        ),
        {
            range: rangeInModule(module, after, after),
            newText: lines.join(eol) + eol
        }
    ]);
}

/**
 * Смещение сразу за END процедуры, с начала следующей строки — если на ней
 * после END ничего нет. `End; End;` закрывает и класс: тогда сразу за END
 * процедуры, на её же строке, чтобы новая процедура осталась в классе.
 */
export function tailOffset(
    module: IIndexedModule,
    procedure: RslSymbol
): number {
    const { source } = module;
    const lineBreak = source.indexOf("\n", procedure.range.end);
    const lineEnd = lineBreak < 0 ? source.length : lineBreak;
    const rest = source.slice(procedure.range.end, lineEnd);
    const tail = /^\s*;?/u.exec(rest)?.[0].length ?? 0;

    if (rest.slice(tail).trim() === "" || /^\s*\/\//u.test(rest.slice(tail))) {
        return lineBreak < 0 ? source.length : lineBreak + 1;
    }

    return procedure.range.end + tail;
}

/**
 * Тот же текст с другим отступом первого уровня.
 *
 * Строка, начатая внутри строкового литерала или комментария, — часть его
 * текста: `"before\` / `    after"`. Её пробелы не трогаются.
 */
function reindent(
    module: IIndexedModule,
    offset: number,
    body: string,
    from: string,
    to: string,
    eol: string
): string {
    const lines = body.split(/\r?\n/u);
    let lineStart = offset;

    return lines
        .map((line, at) => {
            const start = lineStart;

            lineStart += line.length +
                (module.source.startsWith("\r\n", start + line.length) ? 2 : 1);

            return at > 0 && insideLiteral(module, start) ||
                !line.startsWith(from)
                ? line
                : to + line.slice(from.length);
        })
        .join(eol);
}

function insideLiteral(module: IIndexedModule, offset: number): boolean {
    const token = module.lex.tokens[
        lowerBoundTokenIndex(module.lex.tokens, offset) - 1
    ];

    return token !== undefined && token.end > offset &&
        (token.kind === "string" || token.kind === "comment" ||
            token.kind === "square");
}
