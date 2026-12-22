import { IRslToken, normalizeIdentifier } from "../lexer";
import {
    IRslSyntaxDiagnostic,
    IRslSyntaxNode,
    RslSyntaxKind
} from "./syntaxTree";

const BINARY_PRECEDENCE: { [operator: string]: number } = {
    "=": 1,
    "==": 2,
    "!=": 2,
    "<": 2,
    ">": 2,
    "<=": 2,
    ">=": 2,
    ":": 2,
    "+": 3,
    "-": 3,
    "or": 3,
    "|": 3,
    "^": 3,
    "*": 4,
    "/": 4,
    "%": 4,
    "and": 4,
    "&": 4
};

/*
 * Операторы, у которых обязателен левый операнд. `+`, `-`, `@`, `~` и NOT в
 * список не входят: они бывают унарными, и `x = -y` — обычная запись.
 */
const REQUIRES_LEFT_OPERAND = new Set([
    "*", "/", "%", "<", ">", "<=", ">=", "==", "!=", "=", "&", "|", "^"
]);

/* Перед таким токеном операнда нет: там начало выражения или другой оператор. */
const OPERAND_ABSENT_BEFORE = new Set([
    "(", ",", "*", "/", "%", "<", ">", "<=", ">=", "==", "!=", "=", "&", "|",
    "^", "+", "-", "@", "~", ":"
]);

/** Что может стоять сразу после точки: имя члена или свойство по умолчанию. */
function isMemberNameToken(token?: IRslToken): boolean {
    if (!token) {
        return false;
    }

    return token.kind === "identifier" ||
        (token.kind === "symbol" && token.raw === "(");
}

/**
 * Дешёвые проверки выражения по его токенам.
 *
 * Разбор оператора уже собрал этот список токенов, поэтому отдельного прохода
 * по документу и повторного лексирования здесь нет: один линейный просмотр
 * того, что и так в руках.
 *
 * Проверяется только то, что подтверждено рабочим кодом: пропущенное имя после
 * точки, оператор без левого операнда и присваивание не туда. Пустой аргумент
 * не проверяется — в рабочих файлах встречается `var a, , b`, и правило RSL на
 * этот счёт не подтверждено.
 */
export function checkExpressionTokens(
    tokens: readonly IRslToken[],
    problems: IRslSyntaxDiagnostic[]
): void {
    /*
     * Круглые скобки считаются по ходу: чтобы отличить `f(x) = y` от
     * `(a + b) = y`, нужна парная открывающая скобка, и искать её обходом
     * назад для каждого `=` значит платить за длину выражения дважды.
     */
    const openParens: number[] = [];
    let lastCloseOpensAt = -1;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            openParens.push(index);
        } else if (token.raw === ")") {
            const opened = openParens.pop();
            lastCloseOpensAt = opened === undefined ? -1 : opened;
        }

        const next = tokens[index + 1];
        const previous = tokens[index - 1];

        /*
         * Точка без имени: `obj..field`, `Call(obj.)`, `Call(obj., value)`.
         * Точка в самом конце выражения не считается ошибкой: там ещё печатают,
         * и подсказка членов как раз для этого и вызывается.
         */
        if (token.raw === "." && next && !isMemberNameToken(next)) {
            problems.push({
                code: "missing-member-name",
                message: "После точки пропущено имя члена",
                start: token.start,
                end: token.end,
                severity: "error"
            });
            continue;
        }

        /*
         * Оператор без левого операнда: `value = * rate`, `a + / b`.
         * Исключение — звёздочка формата: `String(Value:*:*, 0, Point)` и
         * `string(Value:o:12:*:0)` в RSL законны, `*` там значит «по месту».
         */
        if (REQUIRES_LEFT_OPERAND.has(token.raw)) {
            const formatPlaceholder = token.raw === "*" &&
                previous?.kind === "symbol" && previous.raw === ":";
            const absent = !previous ||
                (previous.kind === "symbol" &&
                    OPERAND_ABSENT_BEFORE.has(previous.raw));

            if (absent && !formatPlaceholder) {
                problems.push({
                    code: "missing-operand",
                    message: `Перед оператором '${token.raw}' пропущен операнд`,
                    start: token.start,
                    end: token.end,
                    severity: "error"
                });
                continue;
            }
        }

        if (token.raw === "=") {
            checkAssignmentTarget(tokens, index, lastCloseOpensAt, problems);
        }
    }
}

/**
 * Куда присваивают.
 *
 * Слева от `=` может стоять имя, поле, элемент массива и параметризованное
 * свойство: `cmd.value("t_ref") = AddRef` — обычная запись RSL, таких в
 * проверенном репозитории 43945. Литерал и скобочное выражение — нет.
 */
function checkAssignmentTarget(
    tokens: readonly IRslToken[],
    index: number,
    /* Позиция скобки, открывающей последнюю закрытую группу; -1, если её нет. */
    lastCloseOpensAt: number,
    problems: IRslSyntaxDiagnostic[]
): void {
    const target = tokens[index - 1];

    if (!target) {
        return;
    }

    const invalid = (start: number, end: number): void => {
        problems.push({
            code: "invalid-assignment-target",
            message: "Присвоить можно переменной, полю, элементу или свойству",
            start,
            end,
            severity: "error"
        });
    };

    if (target.kind === "number" || target.kind === "string") {
        invalid(target.start, target.end);
        return;
    }

    if (target.kind !== "symbol" || target.raw !== ")") {
        return;
    }

    /*
     * Закрывающая скобка бывает и концом вызова, и концом скобочного
     * выражения. Различает их то, что стоит перед открывающей: имя, точка,
     * `)` или `]` — значит вызов, индекс или свойство по умолчанию. Последнее
     * в RSL пишут постоянно: `dlg.("KNP") = ""`, `this.(id) = value`.
     */
    if (lastCloseOpensAt < 0) {
        return;
    }

    const opening = tokens[lastCloseOpensAt];
    const before = tokens[lastCloseOpensAt - 1];
    const isCall = before &&
        (before.kind === "identifier" ||
            (before.kind === "symbol" &&
                (before.raw === ")" ||
                    before.raw === "]" ||
                    before.raw === ".")));

    if (!isCall) {
        invalid(opening.start, target.end);
    }
}

/**
 * Строит best-effort дерево выражения. Круглые скобки после выражения
 * намеренно называются PostfixAccessExpression: в RSL одна форма обозначает
 * вызов процедуры, конструктор класса, индекс массива или параметризованное
 * свойство, и точный смысл определяется только семантической моделью.
 */
export function parseRslExpressionTokens(
    tokens: IRslToken[]
): IRslSyntaxNode | undefined {
    if (tokens.length === 0) {
        return undefined;
    }

    const parser = new ExpressionParser(tokens);
    const expression = parser.parseExpression();

    if (!expression) {
        return undefined;
    }

    if (!parser.atEnd()) {
        return createExpressionNode(
            "UnknownExpression",
            tokens[0].start,
            tokens[tokens.length - 1].end,
            [expression],
            tokens
        );
    }

    return expression;
}

class ExpressionParser {
    private index = 0;

    constructor(private tokens: IRslToken[]) {}

    atEnd(): boolean {
        return this.index >= this.tokens.length;
    }

    parseExpression(minPrecedence: number = 1): IRslSyntaxNode | undefined {
        let left = this.parseUnary();

        if (!left) {
            return undefined;
        }

        while (!this.atEnd()) {
            if (this.isImplicitStringConcatenation(left, minPrecedence)) {
                const right = this.parseExpression(
                    BINARY_PRECEDENCE["+"] + 1
                );

                if (!right) {
                    break;
                }

                left = createExpressionNode(
                    "ImplicitStringConcatenationExpression",
                    left.start,
                    right.end,
                    [left, right],
                    [],
                    undefined,
                    "implicit+"
                );
                continue;
            }

            const operatorToken = this.current();
            const operator = this.operatorOf(operatorToken);
            const precedence = BINARY_PRECEDENCE[operator];

            if (!precedence || precedence < minPrecedence) {
                break;
            }

            this.index++;
            const rightAssociative = operator === "=";
            const right = this.parseExpression(
                rightAssociative ? precedence : precedence + 1
            );

            if (!right) {
                break;
            }

            left = createExpressionNode(
                operator === "="
                    ? "AssignmentExpression"
                    : "BinaryExpression",
                left.start,
                right.end,
                [left, right],
                [operatorToken],
                undefined,
                operator
            );
        }

        return left;
    }

    private isImplicitStringConcatenation(
        left: IRslSyntaxNode,
        minPrecedence: number
    ): boolean {
        return minPrecedence <= BINARY_PRECEDENCE["+"] &&
            this.current()?.kind === "string" &&
            this.isStringExpression(left);
    }

    private isStringExpression(node: IRslSyntaxNode): boolean {
        if (node.kind === "ImplicitStringConcatenationExpression") {
            return true;
        }

        return node.kind === "LiteralExpression" &&
            node.tokens.length === 1 &&
            node.tokens[0].kind === "string";
    }

    private parseUnary(): IRslSyntaxNode | undefined {
        const token = this.current();
        const operator = this.operatorOf(token);

        if (
            operator === "+" ||
            operator === "-" ||
            operator === "not" ||
            operator === "@" ||
            operator === "~"
        ) {
            this.index++;
            const operand = this.parseUnary();
            return operand
                ? createExpressionNode(
                    "UnaryExpression",
                    token.start,
                    operand.end,
                    [operand],
                    [token],
                    undefined,
                    operator
                )
                : createExpressionNode(
                    "UnknownExpression",
                    token.start,
                    token.end,
                    [],
                    [token],
                    undefined,
                    operator
                );
        }

        return this.parsePostfix();
    }

    private parsePostfix(): IRslSyntaxNode | undefined {
        let expression = this.parsePrimary();

        if (!expression) {
            return undefined;
        }

        while (!this.atEnd()) {
            if (this.isSymbol(".")) {
                const dot = this.take();

                if (this.isSymbol("(")) {
                    const list = this.parseDelimitedList(")");
                    expression = createExpressionNode(
                        "DefaultPropertyExpression",
                        expression.start,
                        list.end,
                        [expression, ...list.items],
                        [dot, ...list.tokens],
                        undefined,
                        "."
                    );
                    continue;
                }

                const member = this.current();

                if (member && member.kind === "identifier") {
                    this.index++;
                    expression = createExpressionNode(
                        "MemberAccessExpression",
                        expression.start,
                        member.end,
                        [expression],
                        [dot, member],
                        member.value,
                        "."
                    );
                    continue;
                }

                expression = createExpressionNode(
                    "UnknownExpression",
                    expression.start,
                    dot.end,
                    [expression],
                    [dot]
                );
                continue;
            }

            if (this.isSymbol("(")) {
                const list = this.parseDelimitedList(")");
                expression = createExpressionNode(
                    "PostfixAccessExpression",
                    expression.start,
                    list.end,
                    [expression, ...list.items],
                    list.tokens,
                    undefined,
                    "()"
                );
                continue;
            }

            if (this.isSymbol("[")) {
                const list = this.parseDelimitedList("]");
                expression = createExpressionNode(
                    "IndexExpression",
                    expression.start,
                    list.end,
                    [expression, ...list.items],
                    list.tokens,
                    undefined,
                    "[]"
                );
                continue;
            }

            break;
        }

        return expression;
    }

    private parsePrimary(): IRslSyntaxNode | undefined {
        if (this.atEnd()) {
            return undefined;
        }

        const token = this.take();

        if (token.kind === "identifier") {
            return createExpressionNode(
                "NameExpression",
                token.start,
                token.end,
                [],
                [token],
                token.value
            );
        }

        if (
            token.kind === "number" ||
            token.kind === "string" ||
            token.kind === "square"
        ) {
            return createExpressionNode(
                "LiteralExpression",
                token.start,
                token.end,
                [],
                [token],
                token.value
            );
        }

        if (token.kind === "symbol" && token.raw === "(") {
            const innerStart = this.index;
            const inner = this.parseExpression();
            let close: IRslToken | undefined;

            if (this.isSymbol(")")) {
                close = this.take();
            }

            const consumed = this.tokens.slice(innerStart - 1, this.index);
            return createExpressionNode(
                "ParenthesizedExpression",
                token.start,
                close ? close.end : inner ? inner.end : token.end,
                inner ? [inner] : [],
                consumed
            );
        }

        return createExpressionNode(
            "UnknownExpression",
            token.start,
            token.end,
            [],
            [token]
        );
    }

    private parseDelimitedList(
        close: string
    ): { items: IRslSyntaxNode[]; tokens: IRslToken[]; end: number } {
        const tokens: IRslToken[] = [];
        const items: IRslSyntaxNode[] = [];
        const openToken = this.take();
        tokens.push(openToken);

        while (!this.atEnd() && !this.isSymbol(close)) {
            const before = this.index;
            const item = this.parseExpression();

            if (item) {
                items.push(item);
            }

            if (this.index === before) {
                tokens.push(this.take());
            }

            if (this.isSymbol(",")) {
                tokens.push(this.take());
                continue;
            }

            break;
        }

        let end = items.length > 0
            ? items[items.length - 1].end
            : openToken.end;

        if (this.isSymbol(close)) {
            const closeToken = this.take();
            tokens.push(closeToken);
            end = closeToken.end;
        }

        return { items, tokens, end };
    }

    private operatorOf(token?: IRslToken): string {
        if (!token) {
            return "";
        }

        if (token.kind === "identifier") {
            const value = normalizeIdentifier(token.value);
            return value === "and" || value === "or" || value === "not"
                ? value
                : "";
        }

        return token.kind === "symbol" ? token.raw : "";
    }

    private current(): IRslToken | undefined {
        return this.tokens[this.index];
    }

    private take(): IRslToken {
        return this.tokens[this.index++];
    }

    private isSymbol(value: string): boolean {
        const token = this.current();
        return !!token && token.kind === "symbol" && token.raw === value;
    }
}

function createExpressionNode(
    kind: RslSyntaxKind,
    start: number,
    end: number,
    children: IRslSyntaxNode[],
    tokens: IRslToken[],
    name?: string,
    operator?: string
): IRslSyntaxNode {
    return {
        kind,
        start,
        end,
        children,
        tokens,
        name,
        operator
    };
}
