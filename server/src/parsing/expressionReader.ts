import {
    WORD_OPERATORS as WORD_OPERATORS_LIST
} from "../language/rslLanguageReference";
import { IRslToken, normalizeIdentifier } from "../lexer";
import {
    checkExpressionTokens,
    parseRslExpressionTokens
} from "./expressionParser";
import { STATEMENT_KEYWORDS } from "./parserWords";
import { IRslSyntaxNode } from "./syntaxTree";
import { RslTokenStream } from "./tokenStream";

const WORD_OPERATORS = new Set(WORD_OPERATORS_LIST);
const SYMBOL_OPERATORS = new Set([
    "=", "==", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/", "@",
    "%", "&", "|", "^", "~", "?", ":", ".", ",", "("
]);
const OPERATORS_REQUIRING_RIGHT_OPERAND = new Set([
    "=", "==", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/",
    "%", "&", "|", "^", "and", "or", "not", "@", "~", "."
]);

/**
 * Выражение внутри предложения: где оно кончается и что в нём не так.
 *
 * Дерево самого выражения строит expressionParser: здесь решается, какие
 * токены к нему относятся, в том числе когда «;» потеряна.
 */
export abstract class RslExpressionReader extends RslTokenStream {
    protected consumeExpression(
        symbolStops: Set<string>,
        wordStops: Set<string>
    ): IRslToken[] {
        const result: IRslToken[] = [];
        let parenthesisDepth = 0;
        let bracketDepth = 0;

        while (!this.atEnd()) {
            const token = this.current();

            if (token.kind === "symbol") {
                if (token.raw === "(") {
                    parenthesisDepth++;
                } else if (token.raw === ")") {
                    if (parenthesisDepth === 0) {
                        break;
                    }
                    parenthesisDepth--;
                } else if (token.raw === "[") {
                    bracketDepth++;
                } else if (token.raw === "]") {
                    if (bracketDepth === 0) {
                        break;
                    }
                    bracketDepth--;
                }

                if (
                    parenthesisDepth === 0 &&
                    bracketDepth === 0 &&
                    symbolStops.has(token.raw)
                ) {
                    break;
                }
            }

            if (
                parenthesisDepth === 0 &&
                bracketDepth === 0 &&
                token.kind === "identifier" &&
                wordStops.has(this.word())
            ) {
                break;
            }

            if (
                parenthesisDepth === 0 &&
                bracketDepth === 0 &&
                result.length > 0 &&
                this.isLikelyNewStatement(token, result[result.length - 1])
            ) {
                break;
            }

            result.push(this.take());
        }

        this.addImplicitStringConcatenationDiagnostics(result);
        this.validateExpressionEnding(result);
        return result;
    }

    protected addImplicitStringConcatenationDiagnostics(
        tokens: IRslToken[]
    ): void {
        for (let index = 1; index < tokens.length; index++) {
            const previous = tokens[index - 1];
            const current = tokens[index];

            if (
                previous.kind === "string" &&
                current.kind === "string"
            ) {
                this.warning(
                    "implicit-string-concatenation",
                    "Строковые литералы объединяются неявно; " +
                        "рекомендуется добавить '+' для явной конкатенации",
                    previous
                );
            }
        }
    }

    /**
     * Перевод строки не является разделителем RSL. Новую инструкцию можно
     * предположить только когда предыдущий токен действительно завершает
     * выражение. После '+', '=', AND, OR, NOT, точки, запятой и открывающей
     * скобки выражение обязано продолжаться на следующей строке.
     */
    protected isLikelyNewStatement(
        token: IRslToken,
        previous: IRslToken
    ): boolean {
        if (
            previous.kind === "string" &&
            token.kind === "string"
        ) {
            return false;
        }

        if (token.line === previous.endLine) {
            return false;
        }

        if (!this.canEndExpression(previous)) {
            return false;
        }

        if (this.isExpressionContinuation(token)) {
            return false;
        }

        return this.canStartExpression(token);
    }

    protected canEndExpression(token: IRslToken): boolean {
        if (
            token.kind === "number" ||
            token.kind === "string" ||
            token.kind === "square"
        ) {
            return true;
        }

        if (token.kind === "identifier") {
            return !WORD_OPERATORS.has(normalizeIdentifier(token.value));
        }

        return token.kind === "symbol" &&
            (token.raw === ")" || token.raw === "]" || token.raw === "}");
    }

    protected isExpressionContinuation(token: IRslToken): boolean {
        if (token.kind === "identifier") {
            return WORD_OPERATORS.has(normalizeIdentifier(token.value));
        }

        return token.kind === "symbol" && SYMBOL_OPERATORS.has(token.raw);
    }

    protected canStartExpression(token: IRslToken): boolean {
        if (
            token.kind === "number" ||
            token.kind === "string" ||
            token.kind === "square"
        ) {
            return true;
        }

        if (token.kind !== "identifier") {
            return false;
        }

        const word = normalizeIdentifier(token.value);
        return !WORD_OPERATORS.has(word) || STATEMENT_KEYWORDS.has(word);
    }

    protected parseExpression(
        tokens: IRslToken[]
    ): IRslSyntaxNode | undefined {
        /*
         * Проверки выражения идут по тем же токенам, что разбор уже собрал для
         * этого оператора, и не зависят от того, строится ли дерево: на рабочем
         * пути оно выключено ради скорости.
         */
        checkExpressionTokens(tokens, this.diagnostics);

        return this.buildExpressionTree
            ? parseRslExpressionTokens(tokens)
            : undefined;
    }

    protected parseRequiredCondition(
        used: IRslToken[],
        owner: string
    ): IRslSyntaxNode | undefined {
        if (!this.isSymbol("(")) {
            this.missing(
                "missing-opening-parenthesis",
                `После ${owner} пропущена '('`,
                this.current().start
            );
            return undefined;
        }

        const clause = this.consumeBalanced("(", ")", used);
        const closingParenthesis = clause[clause.length - 1];
        const hasClosingParenthesis = closingParenthesis?.kind === "symbol" &&
            closingParenthesis.raw === ")";
        const inner = clause.slice(1, hasClosingParenthesis ? -1 : undefined);

        if (inner.length === 0) {
            this.error(
                "expected-condition",
                `В ${owner} ожидается условие`,
                clause[clause.length - 1] || clause[0]
            );
        } else {
            this.validateExpressionEnding(inner);
        }
        return this.parseExpression(inner);
    }

    protected validateExpressionEnding(tokens: IRslToken[]): void {
        if (tokens.length === 0) {
            return;
        }

        const last = tokens[tokens.length - 1];
        const operator = last.kind === "identifier"
            ? normalizeIdentifier(last.value)
            : last.kind === "symbol"
                ? last.raw
                : "";

        if (!OPERATORS_REQUIRING_RIGHT_OPERAND.has(operator)) {
            return;
        }

        this.error(
            "expected-expression-operand",
            `После оператора '${last.raw}' ожидается операнд`,
            last
        );
    }
}
