import { IRslLexResult, lexRsl, syntaxTokens } from "./lexer";
import { RslStatementParser } from "./parsing/statementParser";
import {
    IRslParseOptions,
    IRslParseResult,
    IRslSyntaxNode
} from "./parsing/syntaxTree";

export { parseRslExpressionTokens } from "./parsing/expressionParser";
export * from "./parsing/syntaxTree";

/**
 * Строит tolerant syntax tree RSL на единственном общем потоке токенов.
 * Parser сохраняет дерево даже при ошибках и добавляет missing-token
 * diagnostics в точках, где правило языка однозначно.
 */
export function parseRslSyntax(
    source: string,
    lexResult?: IRslLexResult,
    options?: IRslParseOptions
): IRslParseResult {
    const text = source || "";
    const lex = lexResult || lexRsl(text, {
        includeTrivia: options?.includeTrivia !== false
    });
    const tokens = syntaxTokens(lex.tokens);
    const parser = new RslStatementParser(
        tokens,
        text,
        lex,
        options?.buildExpressionTree !== false
    );
    return parser.parse();
}

/** Возвращает Import из уже построенного syntax tree. */
export function getImportNamesFromSyntax(root: IRslSyntaxNode): string[] {
    return root.children
        .filter(node => node.kind === "ImportDeclaration")
        .reduce((result, declaration) => {
            declaration.children
                .filter(item => item.kind === "ImportItem" && !!item.name)
                .forEach(item => result.push(item.name!));
            return result;
        }, [] as string[]);
}
