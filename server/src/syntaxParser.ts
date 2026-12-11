import { rslModuleItemName } from "./core/language/moduleName";
import {
    IRslLexResult,
    IRslToken,
    lexRsl,
    normalizeIdentifier
} from "./lexer";
import {
    BLOCK_BOUNDARY_KEYWORDS,
    DECLARATION_MODIFIERS,
    FILE_RECORD_SPECIFIERS as FILE_RECORD_SPECIFIERS_LIST,
    RESERVED_WORDS,
    STATEMENT_KEYWORDS as STATEMENT_KEYWORDS_LIST,
    WORD_OPERATORS as WORD_OPERATORS_LIST
} from "./language/rslLanguageReference";

export type RslSyntaxKind =
    | "CompilationUnit" | "ImportDeclaration" | "ImportItem"
    | "VariableDeclaration" | "VariableDeclarator" | "ArrayDeclaration"
    | "FileDeclaration" | "RecordDeclaration"
    | "MacroDeclaration" | "ClassDeclaration" | "Parameter"
    | "IfStatement" | "ElseIfClause" | "ElseClause"
    | "WhileStatement" | "ForStatement" | "WithStatement"
    | "OnErrorClause" | "ReturnStatement" | "BreakStatement"
    | "ContinueStatement" | "ExpressionStatement" | "EmptyStatement"
    | "NameExpression" | "LiteralExpression" | "ParenthesizedExpression"
    | "UnaryExpression" | "BinaryExpression" | "AssignmentExpression"
    | "MemberAccessExpression" | "DefaultPropertyExpression"
    | "PostfixAccessExpression" | "IndexExpression"
    | "ImplicitStringConcatenationExpression" | "UnknownExpression"
    | "UnknownStatement";

export type RslDeclarationModifier = "local" | "private";
export type RslVariableRole = "variable" | "parameter" | "for" | "onerror";

export interface IRslSyntaxDiagnostic {
    code: string;
    message: string;
    start: number;
    end: number;
    severity?: "error" | "warning" | "hint";
    /** Код не выполняется: редактор гасит его подсветку. */
    unnecessary?: boolean;
}

export interface IRslSyntaxNode {
    kind: RslSyntaxKind;
    start: number;
    end: number;
    children: IRslSyntaxNode[];
    tokens: IRslToken[];
    name?: string;
    modifier?: RslDeclarationModifier;
    typeName?: string;
    /** Тип элемента типизированного ARRAY; typeName сохраняет тип объекта array. */
    elementTypeName?: string;
    baseClassName?: string;
    variableRole?: RslVariableRole;
    parameterListStart?: number;
    parameterListEnd?: number;
    valueStart?: number;
    valueEnd?: number;
    operator?: string;
    objectName?: string;
    dictionaryName?: string;
    specifiers?: string[];
    missingSemicolon?: boolean;
}

export interface IRslParseOptions {
    /**
     * Подробное дерево выражений нужно для анализа языка и тестов, но
     * текущие LSP-provider-ы используют lexer, структуру блоков и symbol tree.
     * Отключение дерева выражений уменьшает число объектов на горячем пути.
     */
    buildExpressionTree?: boolean;
    /**
     * Фоновые импортированные модули не требуют layout-токенов.
     * Комментарии всё равно сохраняются, чтобы не менять разбор квадратных блоков.
     */
    includeTrivia?: boolean;
}

/** Код сообщения о хвосте файла после END единицы. */
export const RSL_UNIT_TAIL_CODE = "unreachable-after-unit-end";

export interface IRslParseResult {
    root: IRslSyntaxNode;
    diagnostics: IRslSyntaxDiagnostic[];
    /** Токены, которые участвуют в синтаксическом разборе. */
    tokens: IRslToken[];
    /** Полный результат единственного общего lexer-прохода. */
    lex: IRslLexResult;
}

interface IParameterListResult {
    nodes: IRslSyntaxNode[];
    start?: number;
    end?: number;
}

/*
 * Состав ключевых слов, границ блоков и спецификаторов описан один раз в
 * language/rslLanguageReference. Раньше parser держал собственные копии, и они
 * расходились с остальными: например ELSE отсутствовал в списке
 * зарезервированных имён, а PUBLIC числился модификатором в compact-модели, но
 * не здесь — из-за чего один и тот же файл разбирался по-разному.
 */
const RESERVED = new Set(RESERVED_WORDS);
const BLOCK_BOUNDARIES = new Set(BLOCK_BOUNDARY_KEYWORDS);
const STATEMENT_KEYWORDS = new Set(STATEMENT_KEYWORDS_LIST);
const FILE_RECORD_SPECIFIERS = new Set(FILE_RECORD_SPECIFIERS_LIST);
const WORD_OPERATORS = new Set(WORD_OPERATORS_LIST);
const MODIFIERS = new Set(DECLARATION_MODIFIERS);
/**
 * Слова, на которых выражение обязано закончиться.
 *
 * Ни одно из них внутри выражения RSL стоять не может, поэтому встреченное
 * слово-оператор означает начало следующего предложения. Раньше выражение
 * останавливалось только на границах блока, и `Public Var x;` целиком уходило в
 * одно выражение: объявление x пропадало вместе с остальной строкой — при том
 * что компилятор ругается ровно на одно слово Public.
 */
const EXPRESSION_STOP_WORDS = new Set([
    ...BLOCK_BOUNDARY_KEYWORDS,
    ...STATEMENT_KEYWORDS_LIST
]);
const SYMBOL_OPERATORS = new Set([
    "=", "==", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/", "@",
    "%", "&", "|", "^", "~", "?", ":", ".", ",", "("
]);
const OPERATORS_REQUIRING_RIGHT_OPERAND = new Set([
    "=", "==", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/",
    "%", "&", "|", "^", "and", "or", "not", "@", "~", "."
]);

/**
 * Добавляет элементы в конец массива без spread.
 *
 * target.push(...source) передаёт каждый элемент отдельным аргументом, а
 * лимит аргументов вызова в V8 упирается в размер стека: на одном выражении
 * примерно от 150КБ (свыше ~100 тысяч токенов) разбор падал с
 * "RangeError: Maximum call stack size exceeded". Файл при этом полностью
 * корректный — просто один очень длинный оператор.
 */
function appendAll<T>(target: T[], source: readonly T[]): void {
    for (const item of source) {
        target.push(item);
    }
}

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
    const tokens = lex.tokens.filter(token =>
        token.kind !== "whitespace" &&
        token.kind !== "newline" &&
        token.kind !== "comment" &&
        token.kind !== "bom"
    );
    const parser = new Parser(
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

class Parser {
    private index = 0;
    private diagnostics: IRslSyntaxDiagnostic[] = [];
    /* Внутри класса `this` — сам объект: см. parseParameterList. */
    private classDepth = 0;

    constructor(
        private tokens: IRslToken[],
        private source: string,
        private lex: IRslLexResult,
        private buildExpressionTree: boolean
    ) {}

    parse(): IRslParseResult {
        /* END на верхнем уровне завершает процедуру инициализации модуля. */
        const children = this.parseStatementList(new Set(["end"]));
        const rootTokens: IRslToken[] = [];

        if (this.word() === "end") {
            rootTokens.push(this.take());
            if (this.isSymbol(";")) {
                rootTokens.push(this.take());
            }

            this.addUnitTail(rootTokens[rootTokens.length - 1].end);

            /* Всё после верхнеуровневого END интерпретатор игнорирует. */
            this.index = this.tokens.length;
        }

        const end = rootTokens.length > 0
            ? rootTokens[rootTokens.length - 1].end
            : children.length > 0
                ? children[children.length - 1].end
                : 0;

        return {
            root: this.node(
                "CompilationUnit",
                0,
                Math.max(end, this.source.length),
                children,
                rootTokens
            ),
            diagnostics: this.diagnostics,
            tokens: this.tokens,
            lex: this.lex
        };
    }

    private parseStatementList(stop: Set<string>): IRslSyntaxNode[] {
        const result: IRslSyntaxNode[] = [];

        while (!this.atEnd()) {
            const word = this.word();

            if (stop.has(word)) {
                break;
            }

            if (this.isSymbol(";")) {
                const token = this.take();

                /*
                 * Пустой statement допустим грамматикой RSL, поэтому это не
                 * синтаксическая ошибка. Но второй подряд разделитель почти
                 * всегда является опечаткой и должен быть заметен в Problems.
                 */
                const previous = this.tokens[this.index - 2];
                if (
                    previous?.kind === "symbol" &&
                    previous.raw === ";"
                ) {
                    this.warning(
                        "duplicate-semicolon",
                        "Повторная ';' выглядит как опечатка",
                        token
                    );
                }

                result.push(this.node(
                    "EmptyStatement",
                    token.start,
                    token.end,
                    [],
                    [token]
                ));
                continue;
            }

            const before = this.index;
            const statement = this.parseStatement();

            if (
                this.buildExpressionTree ||
                this.shouldRetainCompactStatement(statement)
            ) {
                result.push(statement);
            }

            if (this.index === before) {
                this.index++;
            }

            this.consumeStatementSeparator(statement, stop);
        }

        return result;
    }

    private shouldRetainCompactStatement(
        statement: IRslSyntaxNode
    ): boolean {
        switch (statement.kind) {
            case "ImportDeclaration":
            case "VariableDeclaration":
            case "ArrayDeclaration":
            case "FileDeclaration":
            case "RecordDeclaration":
            case "MacroDeclaration":
            case "ClassDeclaration":
            case "IfStatement":
            case "WhileStatement":
            case "ForStatement":
            case "WithStatement":
            case "OnErrorClause":
                return true;
            default:
                return false;
        }
    }

    private parseStatement(): IRslSyntaxNode {
        let modifier: IRslToken | undefined;

        if (MODIFIERS.has(this.word())) {
            modifier = this.take();
        }

        const word = this.word();

        switch (word) {
            case "import":
                return this.parseImport(modifier);
            case "var":
                return this.parseVariables(modifier, false);
            case "const":
                return this.parseVariables(modifier, true);
            case "array":
                return this.parseArray(modifier);
            case "file":
                return this.parseFileRecord(modifier, false);
            case "record":
                return this.parseFileRecord(modifier, true);
            case "macro":
                return this.parseMacro(modifier);
            case "class":
                this.classDepth++;

                try {
                    return this.parseClass(modifier);
                } finally {
                    this.classDepth--;
                }
            case "if":
                return this.parseIf();
            case "while":
                return this.parseWhile();
            case "for":
                return this.parseFor();
            case "with":
                return this.parseWith();
            case "return":
                return this.parseSimpleKeyword("ReturnStatement");
            case "break":
                return this.parseSimpleKeyword("BreakStatement");
            case "continue":
                return this.parseSimpleKeyword("ContinueStatement");
            case "onerror":
                return this.parseOnError();
            default:
                if (modifier) {
                    this.error(
                        "unexpected-modifier",
                        `После ${modifier.raw.toUpperCase()} ожидается VAR, CONST, ARRAY, FILE, RECORD, MACRO или CLASS`,
                        modifier
                    );
                }
                return this.parseExpressionStatement(modifier);
        }
    }

    private parseImport(modifier?: IRslToken): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const items: IRslSyntaxNode[] = [];
        const used: IRslToken[] = modifier ? [modifier] : [];
        let reportedItemError = false;
        used.push(this.take());

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const itemTokens = this.consumeImportItem();

            if (itemTokens.length === 0) {
                const token = this.current();
                this.error(
                    "expected-import-name",
                    "Ожидается имя импортируемого модуля",
                    token
                );
                reportedItemError = true;
                this.take();
                continue;
            }

            const name = this.importItemName(itemTokens);
            appendAll(used, itemTokens);
            items.push(this.node(
                "ImportItem",
                itemTokens[0].start,
                itemTokens[itemTokens.length - 1].end,
                [],
                itemTokens,
                name
            ));

            if (this.isSymbol(",")) {
                const comma = this.take();
                used.push(comma);
                if (
                    this.isSymbol(";") ||
                    BLOCK_BOUNDARIES.has(this.word()) ||
                    this.atEnd()
                ) {
                    this.error(
                        "trailing-comma",
                        "После ',' ожидается имя импортируемого модуля",
                        comma
                    );
                    break;
                }
                continue;
            }

            /*
             * IMPORT допускает относительные пути без кавычек:
             *
             *     Import lib\\common;
             *
             * Поэтому обратная косая черта, /, точка и прочие части пути
             * входят в один ImportItem. Два самостоятельных имени,
             * разделённых только пробелом, означают пропущенную запятую.
             */
            if (this.canStartImportItem(this.current())) {
                if (STATEMENT_KEYWORDS.has(this.word())) {
                    break;
                }

                this.missing(
                    "missing-comma",
                    "Между импортируемыми модулями пропущена \",\"",
                    this.current().start
                );
                continue;
            }

            break;
        }

        if (items.length === 0 && !reportedItemError) {
            this.error(
                "expected-import-name",
                "Ожидается имя импортируемого модуля",
                used[0]
            );
        }

        const node = this.node(
            "ImportDeclaration",
            start,
            used.length > 0 ? used[used.length - 1].end : start,
            items,
            used
        );
        node.modifier = this.modifierOf(modifier);
        return node;
    }

    /** Читает одно имя модуля, включая относительный путь и расширение. */
    private consumeImportItem(): IRslToken[] {
        const result: IRslToken[] = [];
        const first = this.current();

        if (first.kind === "string") {
            result.push(this.take());
            return result;
        }

        if (first.kind !== "identifier") {
            return result;
        }

        result.push(this.take());

        while (
            !this.atEnd() &&
            !this.isSymbol(",") &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const token = this.current();
            const previous = result[result.length - 1];

            if (
                this.canStartImportItem(token) &&
                this.hasWhitespaceBetween(previous, token) &&
                !this.isImportPathConnector(previous)
            ) {
                break;
            }

            result.push(this.take());
        }

        return result;
    }

    private importItemName(tokens: IRslToken[]): string {
        /* Разбор написания общий на всех: см. core/language/moduleName. */
        return rslModuleItemName(tokens);
    }

    private canStartImportItem(token: IRslToken): boolean {
        return token.kind === "identifier" || token.kind === "string";
    }

    private hasWhitespaceBetween(
        left: IRslToken,
        right: IRslToken
    ): boolean {
        return /\s/.test(this.source.substring(left.end, right.start));
    }

    private isImportPathConnector(token: IRslToken): boolean {
        return token.kind === "symbol" &&
            (token.raw === "\\" || token.raw === "/" ||
                token.raw === "." || token.raw === ":");
    }

    private parseVariables(
        modifier: IRslToken | undefined,
        isConst: boolean
    ): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used: IRslToken[] = modifier ? [modifier] : [];
        const declarationKeyword = this.take();
        used.push(declarationKeyword);
        const children: IRslSyntaxNode[] = [];
        let reportedNameError = false;

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const name = this.current();

            /*
             * Пустой элемент в списке VAR и CONST: `var , b;`, `var a,, b;`.
             * Интерпретатор такое принимает и работает (проверено для var и
             * для `const k1 = 1, k2 = 2, ;`), поэтому это предупреждение с
             * исправлением, а не ошибка разбора.
             */
            if (this.isSymbol(",")) {
                this.warning(
                    "empty-declarator",
                    "Пустой элемент в списке объявлений: лишняя ','",
                    name
                );
                used.push(this.take());
                continue;
            }

            if (
                name.kind !== "identifier" ||
                RESERVED.has(normalizeIdentifier(name.value))
            ) {
                this.error(
                    "expected-variable-name",
                    "Ожидается имя переменной",
                    name
                );
                reportedNameError = true;

                /*
                 * Пустой элемент списка: запятая съедается, разбор идёт
                 * дальше. Об опечатке уже сказано, а остальные имена в
                 * строке объявлены не хуже — обрывать на ней разбор
                 * значит потерять их объявления и сообщить о каждом
                 * втором использовании «идентификатор не определён».
                 */
                if (this.isSymbol(",")) {
                    used.push(this.take());
                    continue;
                }

                break;
            }

            this.take();
            used.push(name);
            const declTokens: IRslToken[] = [name];
            let typeName: string | undefined;
            let valueStart: number | undefined;
            let valueEnd: number | undefined;
            let initializer: IRslSyntaxNode | undefined;

            if (this.isSymbol(":")) {
                declTokens.push(this.take());

                if (this.isSymbol("@")) {
                    declTokens.push(this.take());
                }

                if (this.current().kind === "identifier") {
                    const typeToken = this.take();
                    declTokens.push(typeToken);
                    typeName = typeToken.value;
                } else {
                    this.error(
                        "expected-type",
                        "После ':' ожидается имя типа",
                        this.current()
                    );
                }
            }

            if (this.isSymbol("=")) {
                declTokens.push(this.take());
                const expression = this.consumeExpression(
                    new Set([",", ";"]),
                    BLOCK_BOUNDARIES
                );
                appendAll(declTokens, expression);

                if (expression.length > 0) {
                    valueStart = expression[0].start;
                    valueEnd = expression[expression.length - 1].end;
                    initializer = this.parseExpression(expression);
                } else {
                    this.error(
                        "expected-initializer-expression",
                        "После '=' ожидается выражение",
                        this.current()
                    );
                }
            } else if (isConst) {
                this.error(
                    "missing-const-initializer",
                    `Для константы ${name.raw} обязательно значение`,
                    name
                );
            }

            const declarator = this.node(
                "VariableDeclarator",
                name.start,
                declTokens[declTokens.length - 1].end,
                initializer ? [initializer] : [],
                declTokens,
                name.value
            );
            declarator.typeName = typeName;
            declarator.valueStart = valueStart;
            declarator.valueEnd = valueEnd;
            declarator.variableRole = "variable";
            children.push(declarator);
            appendAll(used, declTokens.slice(1));

            if (this.isSymbol(",")) {
                const comma = this.take();
                used.push(comma);
                if (
                    this.isSymbol(";") ||
                    BLOCK_BOUNDARIES.has(this.word()) ||
                    this.atEnd()
                ) {
                    /* `var a, b, ;` и `const k = 1, ;` работают: см. выше. */
                    this.warning(
                        "empty-declarator",
                        "Пустой элемент в списке объявлений: лишняя ','",
                        comma
                    );
                    break;
                }
                continue;
            }

            if (this.isVariableDeclaratorStart()) {
                this.missing(
                    "missing-comma",
                    "Между объявлениями переменных пропущена ','",
                    this.current().start
                );
                continue;
            }

            break;
        }

        if (children.length === 0 && !reportedNameError) {
            /*
             * `var;` интерпретатор принимает: объявление ничего не объявляет
             * (проверено, встречается в рабочем проекте). `const;` не
             * проверялся и остаётся ошибкой.
             */
            if (isConst) {
                this.error(
                    "expected-variable-name",
                    "Ожидается имя константы",
                    declarationKeyword
                );
            } else {
                /* Свой код: исправление «удалить ','» здесь неуместно. */
                this.warning(
                    "empty-declaration",
                    "Пустое объявление: VAR без имён ничего не объявляет",
                    declarationKeyword
                );
            }
        }

        const node = this.node(
            "VariableDeclaration",
            start,
            used[used.length - 1].end,
            children,
            used,
            isConst ? "const" : "var"
        );
        node.modifier = this.modifierOf(modifier);
        return node;
    }

    private parseArray(modifier?: IRslToken): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used: IRslToken[] = modifier ? [modifier] : [];
        const declarationKeyword = this.take();
        used.push(declarationKeyword);
        const children: IRslSyntaxNode[] = [];
        let reportedNameError = false;

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            !BLOCK_BOUNDARIES.has(this.word())
        ) {
            const name = this.current();

            /*
             * Пустой элемент в списке ARRAY: `ARRAY , a;`, `ARRAY a,, b;`.
             * Интерпретатор принимает (проверено), как и у VAR.
             */
            if (this.isSymbol(",")) {
                this.warning(
                    "empty-declarator",
                    "Пустой элемент в списке объявлений: лишняя ','",
                    name
                );
                used.push(this.take());
                continue;
            }

            if (
                name.kind !== "identifier" ||
                RESERVED.has(normalizeIdentifier(name.value))
            ) {
                this.error(
                    "expected-array-name",
                    "Ожидается имя массива",
                    name
                );
                reportedNameError = true;

                /*
                 * Пустой элемент списка: запятая съедается, разбор идёт
                 * дальше. Об опечатке уже сказано, а остальные имена в
                 * строке объявлены не хуже — обрывать на ней разбор
                 * значит потерять их объявления и сообщить о каждом
                 * втором использовании «идентификатор не определён».
                 */
                if (this.isSymbol(",")) {
                    used.push(this.take());
                    continue;
                }

                break;
            }

            this.take();
            used.push(name);
            const declTokens: IRslToken[] = [name];
            let elementTypeName: string | undefined;

            if (this.isSymbol(":")) {
                declTokens.push(this.take());

                /*
                 * :@Type уже встречается в реальных макросах и остаётся
                 * совместимым расширением поверх документированного tpdecl.
                 */
                if (this.isSymbol("@")) {
                    declTokens.push(this.take());
                }

                if (this.current().kind === "identifier") {
                    const typeToken = this.take();
                    declTokens.push(typeToken);
                    elementTypeName = typeToken.value;
                } else {
                    this.error(
                        "expected-type",
                        "После ':' ожидается имя типа",
                        this.current()
                    );
                }
            }

            const declarator = this.node(
                "VariableDeclarator",
                name.start,
                declTokens[declTokens.length - 1].end,
                [],
                declTokens,
                name.value
            );
            declarator.typeName = "array";
            declarator.elementTypeName = elementTypeName;
            declarator.variableRole = "variable";
            children.push(declarator);
            appendAll(used, declTokens.slice(1));

            if (this.isSymbol(",")) {
                const comma = this.take();
                used.push(comma);
                if (
                    this.isSymbol(";") ||
                    BLOCK_BOUNDARIES.has(this.word()) ||
                    this.atEnd()
                ) {
                    /* `ARRAY a, b, ;` работает: см. пустой элемент выше. */
                    this.warning(
                        "empty-declarator",
                        "Пустой элемент в списке объявлений: лишняя ','",
                        comma
                    );
                    break;
                }
                continue;
            }

            if (this.isVariableDeclaratorStart()) {
                this.missing(
                    "missing-comma",
                    "Между объявлениями массивов пропущена ','",
                    this.current().start
                );
                continue;
            }

            break;
        }

        if (children.length === 0 && !reportedNameError) {
            this.error(
                "expected-array-name",
                "Ожидается имя массива",
                declarationKeyword
            );
        }

        const node = this.node(
            "ArrayDeclaration",
            start,
            used[used.length - 1].end,
            children,
            used,
            "array"
        );
        node.modifier = this.modifierOf(modifier);
        return node;
    }

    private parseFileRecord(
        modifier: IRslToken | undefined,
        isRecord: boolean
    ): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used: IRslToken[] = modifier ? [modifier] : [];
        const keyword = this.take();
        used.push(keyword);
        const name = this.expectIdentifier(
            isRecord ? "Ожидается имя RECORD" : "Ожидается имя FILE"
        );

        if (name) {
            used.push(name);
        }

        let objectName: string | undefined;
        let dictionaryName: string | undefined;
        /*
         * Пустая строка вместо имени: допустимо ли, решают спецификаторы,
         * а они идут после скобок. См. ниже.
         */
        let emptyNameToken: IRslToken | undefined;

        if (this.isSymbol("(")) {
            const clause = this.consumeBalanced("(", ")", used);
            const inner = clause.slice(
                1,
                clause.length > 1 ? clause.length - 1 : 1
            );
            const parts = this.splitTopLevelList(inner);
            objectName = this.tokensText(parts[0]);
            dictionaryName = this.tokensText(parts[1]);

            /*
             * Пустые скобки — документированный вариант без имени объекта
             * (пример руководства: "file aa () txt 2048"), а не ошибка.
             * Вся проверка имени/словаря применима только когда внутри
             * скобок действительно что-то есть.
             */
            if (parts.length > 0) {
                if (
                    parts[0].length === 1 &&
                    parts[0][0].kind === "string" &&
                    !parts[0][0].value
                ) {
                    emptyNameToken = parts[0][0];
                } else if (!objectName) {
                    this.error(
                        "expected-file-name",
                        `В ${isRecord ? "RECORD" : "FILE"} ожидается имя файла`,
                        clause[0] || this.current()
                    );
                } else if (
                    !this.isFileName(parts[0]) &&
                    !this.hasWhitespaceSeparatedNames(parts[0])
                ) {
                    this.error(
                        "invalid-file-name",
                        "Имя файла должно быть идентификатором или строкой",
                        parts[0][0]
                    );
                }

                if (parts.length > 1 && !dictionaryName) {
                    this.error(
                        "expected-dictionary-name",
                        "После ',' ожидается имя файла словаря",
                        parts[1][0] || clause[clause.length - 1] || this.current()
                    );
                } else if (
                    dictionaryName &&
                    !this.isFileName(parts[1])
                ) {
                    this.error(
                        "invalid-dictionary-name",
                        "Имя файла словаря должно быть идентификатором или строкой",
                        parts[1][0]
                    );
                }

                if (parts.length > 2) {
                    this.error(
                        "too-many-object-arguments",
                        `${isRecord ? "RECORD" : "FILE"} допускает не более двух параметров объекта`,
                        parts[2][0]
                    );
                }

                if (
                    parts.length === 1 &&
                    this.hasWhitespaceSeparatedNames(parts[0])
                ) {
                    this.missing(
                        "missing-comma",
                        "Между именем объекта и именем словаря пропущена ','",
                        parts[0][1].start
                    );
                }
            }
        } else {
            this.missing(
                "missing-opening-parenthesis",
                `После имени ${isRecord ? "RECORD" : "FILE"} пропущена '('`,
                this.current().start
            );
        }

        const specifiers: string[] = [];

        while (
            !this.atEnd() &&
            !this.isSymbol(";") &&
            this.current().kind === "identifier" &&
            FILE_RECORD_SPECIFIERS.has(this.word())
        ) {
            const specifier = this.take();
            const specifierName = normalizeIdentifier(specifier.value);
            used.push(specifier);
            specifiers.push(specifierName);

            if (specifierName === "sort" || specifierName === "key") {
                if (this.isSymbol("+") || this.isSymbol("-")) {
                    used.push(this.take());
                }

                const number = this.current();

                if (number.kind === "number") {
                    used.push(this.take());
                } else {
                    this.error(
                        "expected-key-number",
                        `После ${specifierName.toUpperCase()} ожидается номер ключа`,
                        number
                    );
                }
            } else if (
                specifierName === "txt" &&
                this.current().kind === "number"
            ) {
                used.push(this.take());
            }
        }

        const typeName = this.fileRecordType(isRecord, specifiers);

        /*
         * `file F("") txt;` — по справке RSL у TXTFILE и DBFFILE физическое
         * имя можно не указывать, тогда файл открывают явным Open
         * (cb/bicdirin.mac). У файла словаря имя — таблица, без неё
         * объявление бессмысленно.
         */
        if (
            emptyNameToken &&
            typeName !== "txtfile" &&
            typeName !== "dbffile"
        ) {
            this.error(
                "expected-file-name",
                `В ${isRecord ? "RECORD" : "FILE"} ожидается имя файла`,
                emptyNameToken
            );
        }

        const node = this.node(
            isRecord ? "RecordDeclaration" : "FileDeclaration",
            start,
            used[used.length - 1].end,
            [],
            used,
            name && name.value
        );
        node.modifier = this.modifierOf(modifier);
        node.typeName = typeName;
        node.objectName = objectName;
        node.dictionaryName = dictionaryName;
        node.specifiers = specifiers;
        return node;
    }

    private fileRecordType(
        isRecord: boolean,
        specifiers: string[]
    ): string {
        if (specifiers.indexOf("txt") >= 0) {
            return "txtfile";
        }

        if (specifiers.indexOf("dbf") >= 0) {
            return "dbffile";
        }

        if (
            specifiers.indexOf("mem") >= 0 ||
            specifiers.indexOf("dialog") >= 0
        ) {
            return "record";
        }

        if (specifiers.indexOf("btr") >= 0) {
            return "file";
        }

        return isRecord ? "record" : "file";
    }

    private parseMacro(modifier?: IRslToken): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used = modifier ? [modifier, this.take()] : [this.take()];
        const name = this.expectIdentifier("Ожидается имя MACRO");

        if (name) {
            used.push(name);
        }

        const parameters = this.parseParameterList();
        let returnType: string | undefined;

        if (this.isSymbol(":")) {
            used.push(this.take());

            if (this.current().kind === "identifier") {
                const typeToken = this.take();
                used.push(typeToken);
                returnType = typeToken.value;
            } else {
                this.error(
                    "expected-return-type",
                    "После ':' ожидается возвращаемый тип",
                    this.current()
                );
            }
        }

        this.checkHeaderSemicolon("MACRO");
        const body = this.parseStatementList(new Set(["onerror", "end"]));
        const children = [...parameters.nodes, ...body];

        if (this.word() === "onerror") {
            children.push(this.parseOnError());
        }

        const endToken = this.expectWord("end", "Для MACRO не найден END");

        if (endToken) {
            used.push(endToken);
        }

        const node = this.node(
            "MacroDeclaration",
            start,
            endToken ? endToken.end : this.lastEnd(start),
            children,
            used,
            name && name.value
        );
        node.modifier = this.modifierOf(modifier);
        node.typeName = returnType;
        node.parameterListStart = parameters.start;
        node.parameterListEnd = parameters.end;
        return node;
    }

    private parseClass(modifier?: IRslToken): IRslSyntaxNode {
        const start = modifier ? modifier.start : this.current().start;
        const used = modifier ? [modifier, this.take()] : [this.take()];
        let baseClassName: string | undefined;

        if (this.isSymbol("(")) {
            const inherited = this.consumeBalanced("(", ")", used);
            const baseTokens = inherited.filter(token =>
                token.kind === "identifier"
            );
            baseClassName = baseTokens[0]?.value;

            if (!baseClassName) {
                this.error(
                    "expected-base-class",
                    "В скобках после CLASS ожидается имя базового класса",
                    inherited[0]
                );
            }

            if (
                baseTokens.length > 1 ||
                inherited.some(token =>
                    token.kind === "symbol" && token.raw === ","
                )
            ) {
                this.error(
                    "multiple-inheritance-not-supported",
                    "RSL поддерживает только один базовый класс",
                    baseTokens[1] || inherited[0]
                );
            }
        }

        const name = this.expectIdentifier("Ожидается имя CLASS");

        if (name) {
            used.push(name);
        }

        const parameters = this.parseParameterList();
        this.checkHeaderSemicolon("CLASS");

        const body = this.parseStatementList(new Set(["end"]));
        const endToken = this.expectWord("end", "Для CLASS не найден END");

        if (endToken) {
            used.push(endToken);
        }

        const node = this.node(
            "ClassDeclaration",
            start,
            endToken ? endToken.end : this.lastEnd(start),
            [...parameters.nodes, ...body],
            used,
            name && name.value
        );
        node.modifier = this.modifierOf(modifier);
        node.baseClassName = baseClassName;
        node.parameterListStart = parameters.start;
        node.parameterListEnd = parameters.end;
        return node;
    }

    private parseIf(): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];
        const condition = this.parseRequiredCondition(used, "IF");
        const children: IRslSyntaxNode[] = [];

        if (condition) {
            children.push(condition);
        }

        this.checkHeaderSemicolon("IF");
        appendAll(children, this.parseStatementList(
            new Set(["elif", "else", "end"])
        ));

        while (this.word() === "elif") {
            const start = this.current().start;
            const clauseTokens = [this.take()];
            const clauseCondition = this.parseRequiredCondition(
                clauseTokens,
                "ELIF"
            );
            const body = this.parseStatementList(
                new Set(["elif", "else", "end"])
            );
            children.push(this.node(
                "ElseIfClause",
                start,
                this.lastEnd(start),
                clauseCondition ? [clauseCondition, ...body] : body,
                clauseTokens
            ));
        }

        if (this.word() === "else") {
            const token = this.take();
            const body = this.parseStatementList(new Set(["end"]));
            children.push(this.node(
                "ElseClause",
                token.start,
                this.lastEnd(token.end),
                body,
                [token]
            ));
        }

        const endToken = this.expectWord("end", "Для IF не найден END");

        if (endToken) {
            used.push(endToken);
        }

        return this.node(
            "IfStatement",
            keyword.start,
            endToken ? endToken.end : this.lastEnd(keyword.end),
            children,
            used
        );
    }

    private parseWhile(): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];
        const condition = this.parseRequiredCondition(used, "WHILE");
        this.checkHeaderSemicolon("WHILE");
        const body = this.parseStatementList(new Set(["end"]));
        const endToken = this.expectWord("end", "Для WHILE не найден END");

        if (endToken) {
            used.push(endToken);
        }

        return this.node(
            "WhileStatement",
            keyword.start,
            endToken ? endToken.end : this.lastEnd(keyword.end),
            condition ? [condition, ...body] : body,
            used
        );
    }

    private parseFor(): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];
        const headerChildren: IRslSyntaxNode[] = [];

        /*
         * FOR без скобок и без параметров — документированный бесконечный
         * цикл ("не нужно задавать ни одного параметра цикла. Можно не
         * указывать и скобки."), а не ошибка.
         */
        if (this.isSymbol("(")) {
            const header = this.consumeBalanced("(", ")", used);
            this.validateForHeader(header);
            appendAll(headerChildren, this.parseForHeaderNodes(header));
        }

        this.checkHeaderSemicolon("FOR");
        const body = this.parseStatementList(new Set(["end"]));
        const endToken = this.expectWord("end", "Для FOR не найден END");

        if (endToken) {
            used.push(endToken);
        }

        return this.node(
            "ForStatement",
            keyword.start,
            endToken ? endToken.end : this.lastEnd(keyword.end),
            [...headerChildren, ...body],
            used
        );
    }

    private parseForHeaderNodes(header: IRslToken[]): IRslSyntaxNode[] {
        const inner = header.slice(
            1,
            header.length > 1 ? header.length - 1 : 1
        );
        const parts = this.splitTopLevelList(inner);
        const result: IRslSyntaxNode[] = [];
        const declared = this.findDeclaredForVariable(header);

        parts.forEach((part, index) => {
            if (index === 0 && declared) {
                result.push(declared);
                return;
            }

            const expression = this.parseExpression(part);

            if (expression) {
                result.push(expression);
            }
        });

        return result;
    }

    private findDeclaredForVariable(
        header: IRslToken[]
    ): IRslSyntaxNode | undefined {
        const openIndex = header.findIndex(token =>
            token.kind === "symbol" && token.raw === "("
        );

        if (openIndex < 0) {
            return undefined;
        }

        const varToken = header[openIndex + 1];
        const nameToken = header[openIndex + 2];

        if (
            !varToken ||
            varToken.kind !== "identifier" ||
            normalizeIdentifier(varToken.value) !== "var" ||
            !nameToken ||
            nameToken.kind !== "identifier" ||
            RESERVED.has(normalizeIdentifier(nameToken.value))
        ) {
            return undefined;
        }

        const variableTokens = [nameToken];
        let typeName: string | undefined;
        let index = openIndex + 3;

        if (
            header[index] &&
            header[index].kind === "symbol" &&
            header[index].raw === ":"
        ) {
            variableTokens.push(header[index]);
            index++;

            if (
                header[index] &&
                header[index].kind === "symbol" &&
                header[index].raw === "@"
            ) {
                variableTokens.push(header[index]);
                index++;
            }

            if (header[index] && header[index].kind === "identifier") {
                variableTokens.push(header[index]);
                typeName = header[index].value;
            }
        }

        const node = this.node(
            "VariableDeclarator",
            nameToken.start,
            variableTokens[variableTokens.length - 1].end,
            [],
            variableTokens,
            nameToken.value
        );
        node.typeName = typeName;
        node.variableRole = "for";
        return node;
    }

    private parseWith(): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];
        let target: IRslSyntaxNode | undefined;

        if (this.isSymbol("(")) {
            const clause = this.consumeBalanced("(", ")", used);
            const inner = clause.slice(
                1,
                clause.length > 1 ? clause.length - 1 : 1
            );
            target = this.parseExpression(inner);

            if (!target) {
                this.error(
                    "expected-with-target",
                    "В WITH ожидается объект",
                    clause[0]
                );
            }
        } else {
            this.missing(
                "missing-opening-parenthesis",
                "После WITH пропущена '('",
                this.current().start
            );
        }

        this.checkHeaderSemicolon("WITH");
        const body = this.parseStatementList(new Set(["end"]));
        const endToken = this.expectWord("end", "Для WITH не найден END");

        if (endToken) {
            used.push(endToken);
        }

        return this.node(
            "WithStatement",
            keyword.start,
            endToken ? endToken.end : this.lastEnd(keyword.end),
            target ? [target, ...body] : body,
            used
        );
    }

    private parseOnError(): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];
        const children: IRslSyntaxNode[] = [];

        if (this.isSymbol("(")) {
            used.push(this.take());
            const name = this.isSymbol(")")
                ? undefined
                : this.expectIdentifier(
                    "В ONERROR ожидается имя переменной ошибки"
                );

            if (name) {
                used.push(name);
                const variable = this.node(
                    "VariableDeclarator",
                    name.start,
                    name.end,
                    [],
                    [name],
                    name.value
                );
                variable.typeName = "TrslError";
                variable.variableRole = "onerror";
                children.push(variable);
            }

            if (this.isSymbol(")")) {
                used.push(this.take());
            } else {
                this.missing(
                    "missing-closing-parenthesis",
                    "В ONERROR пропущена ')'",
                    this.current().start
                );
            }
        }

        this.checkHeaderSemicolon("ONERROR");
        appendAll(children, this.parseStatementList(new Set(["end"])));
        return this.node(
            "OnErrorClause",
            keyword.start,
            this.lastEnd(keyword.end),
            children,
            used
        );
    }

    private parseSimpleKeyword(
        kind: "ReturnStatement" | "BreakStatement" | "ContinueStatement"
    ): IRslSyntaxNode {
        const keyword = this.take();
        const used = [keyword];

        /*
         * BREAK/CONTINUE вне цикла — не ошибка: по языку RSL это эквивалент
         * RETURN без параметров ("действие эквивалентно инструкции return
         * без параметров").
         */

        let expression: IRslSyntaxNode | undefined;

        if (kind === "ReturnStatement") {
            const expressionTokens = this.consumeExpression(
                new Set([";"]),
                BLOCK_BOUNDARIES
            );
            appendAll(used, expressionTokens);
            expression = this.parseExpression(expressionTokens);
        }

        return this.node(
            kind,
            keyword.start,
            used[used.length - 1].end,
            expression ? [expression] : [],
            used
        );
    }

    private parseExpressionStatement(prefix?: IRslToken): IRslSyntaxNode {
        const used = prefix ? [prefix] : [];
        const start = prefix ? prefix.start : this.current().start;
        const expressionTokens = this.consumeExpression(
            new Set([";"]),
            EXPRESSION_STOP_WORDS
        );
        appendAll(used, expressionTokens);

        if (used.length === 0) {
            used.push(this.take());
        }

        const expression = this.parseExpression(expressionTokens);
        return this.node(
            "ExpressionStatement",
            start,
            used[used.length - 1].end,
            expression ? [expression] : [],
            this.buildExpressionTree ? used : []
        );
    }

    private parseParameterList(): IParameterListResult {
        if (!this.isSymbol("(")) {
            return { nodes: [] };
        }

        const startToken = this.take();
        const result: IRslSyntaxNode[] = [];

        while (!this.atEnd() && !this.isSymbol(")")) {
            const name = this.current();
            const word = this.word();
            /*
             * `null` — глобальная переменная со специальным значением, а
             * `this` вне класса — обычное имя: интерпретатор принимает
             * параметры с такими именами (15 случаев в рабочем проекте).
             * Скрывать их некрасиво, но это не ошибка разбора.
             */
            const specialName = name.kind === "identifier" &&
                (word === "null" || word === "this");

            if (specialName && (word === "null" || this.classDepth > 0)) {
                this.warning(
                    "special-name-parameter",
                    word === "null"
                        ? "Параметр null скрывает глобальное значение null"
                        : "Параметр this скрывает сам объект класса",
                    name
                );
            }

            if (
                name.kind !== "identifier" ||
                (RESERVED.has(word) && !specialName)
            ) {
                this.error(
                    "expected-parameter",
                    "Ожидается имя параметра",
                    name
                );
                this.take();
                continue;
            }

            this.take();
            const used = [name];
            let typeName: string | undefined;

            if (this.isSymbol(":")) {
                used.push(this.take());

                if (this.isSymbol("@")) {
                    used.push(this.take());
                }

                if (this.current().kind === "identifier") {
                    const typeToken = this.take();
                    used.push(typeToken);
                    typeName = typeToken.value;
                } else {
                    this.error(
                        "expected-type",
                        "Ожидается тип параметра",
                        this.current()
                    );
                }
            }

            const parameter = this.node(
                "Parameter",
                name.start,
                used[used.length - 1].end,
                [],
                used,
                name.value
            );
            parameter.typeName = typeName;
            parameter.variableRole = "parameter";
            result.push(parameter);

            if (this.isSymbol(",")) {
                const comma = this.take();
                if (this.isSymbol(")") || this.atEnd()) {
                    this.error(
                        "trailing-comma",
                        "После ',' ожидается имя параметра",
                        comma
                    );
                    break;
                }
                continue;
            }

            if (this.isVariableDeclaratorStart()) {
                this.missing(
                    "missing-comma",
                    "Между параметрами пропущена ','",
                    this.current().start
                );
                continue;
            }

            break;
        }

        let end = this.current().start;

        if (this.isSymbol(")")) {
            end = this.take().end;
        } else {
            this.missing(
                "missing-closing-parenthesis",
                "В списке параметров пропущена ')'",
                this.current().start
            );
        }

        return {
            nodes: result,
            start: startToken.start,
            end
        };
    }

    private consumeStatementSeparator(
        statement: IRslSyntaxNode,
        stop: Set<string>
    ): void {
        if (this.isSymbol(";")) {
            this.take();
            return;
        }

        const word = this.word();

        /* По правилам RSL перед ELIF, ELSE и END ';' необязательна. */
        if (stop.has(word) || BLOCK_BOUNDARIES.has(word) || this.atEnd()) {
            return;
        }

        /*
         * Выражение, оборванное словом-оператором В ТОЙ ЖЕ СТРОКЕ, уже
         * разобрано в режиме восстановления — про пропущенную ';' здесь
         * молчим: `Public Var x;` иначе давало бы две жалобы на одно место,
         * хотя настоящая ошибка тут одна — неизвестное имя Public.
         *
         * А вот слово с НОВОЙ строки — это следующая инструкция, и точка с
         * запятой перед ней пропущена по-настоящему. Прежде молчали и здесь:
         * `sss = "ddfdf"` перед `if` и `MsgBox("1212")` перед `return`
         * проходили без замечаний, потому что дальше стояло ключевое слово.
         */
        if (
            statement.kind === "ExpressionStatement" &&
            STATEMENT_KEYWORDS.has(word) &&
            this.continuesPreviousLine()
        ) {
            return;
        }

        if (this.canStartStatement()) {
            statement.missingSemicolon = true;
            this.missing(
                "missing-semicolon",
                "После инструкции пропущена ';'",
                this.current().start
            );
        }
    }

    private consumeExpression(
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

    private addImplicitStringConcatenationDiagnostics(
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
    private isLikelyNewStatement(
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

    private canEndExpression(token: IRslToken): boolean {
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

    private isExpressionContinuation(token: IRslToken): boolean {
        if (token.kind === "identifier") {
            return WORD_OPERATORS.has(normalizeIdentifier(token.value));
        }

        return token.kind === "symbol" && SYMBOL_OPERATORS.has(token.raw);
    }

    private canStartExpression(token: IRslToken): boolean {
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

    private parseExpression(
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

    private parseRequiredCondition(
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

    private validateExpressionEnding(tokens: IRslToken[]): void {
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

    private consumeBalanced(
        open: string,
        close: string,
        used: IRslToken[]
    ): IRslToken[] {
        const consumed: IRslToken[] = [];
        let depth = 0;

        while (!this.atEnd()) {
            const token = this.take();
            used.push(token);
            consumed.push(token);

            if (token.kind !== "symbol") {
                continue;
            }

            if (token.raw === open) {
                depth++;
            } else if (token.raw === close) {
                depth--;

                if (depth === 0) {
                    return consumed;
                }
            }
        }

        this.missing(
            "missing-closing-parenthesis",
            `Для '${open}' не найдена '${close}'`,
            this.lastEnd(0)
        );
        return consumed;
    }

    private splitTopLevelList(tokens: IRslToken[]): IRslToken[][] {
        const result: IRslToken[][] = [];
        let current: IRslToken[] = [];
        let parenthesisDepth = 0;
        let bracketDepth = 0;

        for (const token of tokens || []) {
            if (token.kind === "symbol") {
                if (token.raw === "(") {
                    parenthesisDepth++;
                } else if (token.raw === ")" && parenthesisDepth > 0) {
                    parenthesisDepth--;
                } else if (token.raw === "[") {
                    bracketDepth++;
                } else if (token.raw === "]" && bracketDepth > 0) {
                    bracketDepth--;
                } else if (
                    token.raw === "," &&
                    parenthesisDepth === 0 &&
                    bracketDepth === 0
                ) {
                    result.push(current);
                    current = [];
                    continue;
                }
            }

            current.push(token);
        }

        if (current.length > 0 || result.length > 0) {
            result.push(current);
        }

        return result;
    }

    private hasWhitespaceSeparatedNames(tokens: IRslToken[]): boolean {
        for (let index = 1; index < tokens.length; index++) {
            const left = tokens[index - 1];
            const right = tokens[index];
            const leftIsName = left.kind === "identifier" || left.kind === "string";
            const rightIsName = right.kind === "identifier" || right.kind === "string";

            if (
                leftIsName &&
                rightIsName &&
                this.hasWhitespaceBetween(left, right)
            ) {
                return true;
            }
        }

        return false;
    }

    private isFileName(tokens?: IRslToken[]): boolean {
        return !!tokens &&
            tokens.length === 1 &&
            (
                tokens[0].kind === "identifier" ||
                tokens[0].kind === "string"
            );
    }

    private tokensText(tokens?: IRslToken[]): string | undefined {
        if (!tokens || tokens.length === 0) {
            return undefined;
        }

        if (tokens.length === 1 && tokens[0].kind === "string") {
            return tokens[0].value;
        }

        return tokens.map(token => token.raw).join("").trim() || undefined;
    }

    private validateForHeader(tokens: IRslToken[]): void {
        let depth = 0;
        let commas = 0;
        const inner = tokens.filter(token =>
            !(token.kind === "symbol" && (token.raw === "(" || token.raw === ")"))
        );

        /*
         * FOR () без параметров — документированный бесконечный цикл, не
         * ошибка (см. комментарий в parseFor).
         */
        if (inner.length === 0) {
            return;
        }

        for (const token of tokens) {
            if (token.kind !== "symbol") {
                continue;
            }

            if (token.raw === "(") {
                depth++;
            } else if (token.raw === ")") {
                depth--;
            } else if (token.raw === "," && depth === 1) {
                commas++;
            }
        }

        if (commas > 3) {
            const token = tokens.find(item =>
                item.kind === "symbol" && item.raw === ","
            ) || tokens[0];

            if (token) {
                this.error(
                    "invalid-for-header",
                    "В заголовке FOR слишком много параметров",
                    token
                );
            }
        }
    }

    private expectIdentifier(message: string): IRslToken | undefined {
        const token = this.current();

        if (
            token.kind === "identifier" &&
            !RESERVED.has(this.word())
        ) {
            return this.take();
        }

        this.error("expected-identifier", message, token);
        return undefined;
    }

    private expectWord(
        value: string,
        message: string
    ): IRslToken | undefined {
        if (this.word() === value) {
            return this.take();
        }

        this.missing("missing-end", message, this.current().start);
        return undefined;
    }

    private isVariableDeclaratorStart(): boolean {
        return this.current().kind === "identifier" &&
            !RESERVED.has(this.word());
    }

    /**
     * «;» сразу за заголовком блока.
     *
     * Синтаксически это пустая инструкция, и язык её допускает: `if (cond);
     * end;` — законная пустая ветка. Но когда за ней идёт код, запись почти
     * всегда означает не то, что хотели: тело выполняется независимо от
     * условия.
     *
     * Смотрим по токенам, а не по разобранному телу: в дереве остаются не все
     * инструкции, и «тело пустое» по нему определить нельзя.
     */
    private checkHeaderSemicolon(keyword: string): void {
        if (!this.isSymbol(";")) {
            return;
        }

        const semicolon = this.current();
        let at = this.index + 1;

        /* Несколько «;» подряд — всё та же пустая инструкция. */
        while (
            at < this.tokens.length &&
            this.tokens[at].kind === "symbol" &&
            this.tokens[at].raw === ";"
        ) {
            at++;
        }

        const next = this.tokens[at];
        const word = next && next.kind === "identifier"
            ? normalizeIdentifier(next.value)
            : "";

        if (!next || BLOCK_BOUNDARIES.has(word)) {
            /* Дальше END или ветвь: ветка действительно пустая. */
            return;
        }

        this.warning(
            "redundant-header-semicolon",
            "Лишняя \";\" после заголовка " + keyword +
                ": она задаёт пустую инструкцию, а тело блока идёт ниже",
            semicolon
        );
    }

    /** Текущий токен стоит в той же строке, что и предыдущий. */
    private continuesPreviousLine(): boolean {
        const previous = this.tokens[this.index - 1];

        return previous !== undefined &&
            previous.endLine === this.current().line;
    }

    private canStartStatement(): boolean {
        const token = this.current();

        if (
            token.kind === "square" ||
            token.kind === "string" ||
            token.kind === "number"
        ) {
            return true;
        }

        return token.kind === "identifier";
    }

    private modifierOf(
        token?: IRslToken
    ): RslDeclarationModifier | undefined {
        if (!token || token.kind !== "identifier") {
            return undefined;
        }

        const value = normalizeIdentifier(token.value);
        return MODIFIERS.has(value)
            ? value as RslDeclarationModifier
            : undefined;
    }

    private node(
        kind: RslSyntaxKind,
        start: number,
        end: number,
        children: IRslSyntaxNode[],
        tokens: IRslToken[],
        name?: string
    ): IRslSyntaxNode {
        return {
            kind,
            start,
            end,
            children,
            tokens,
            name
        };
    }

    /**
     * Хвост файла после END единицы — одно сообщение на весь хвост.
     *
     * END на верхнем уровне работает как return процедуры инициализации:
     * дальше интерпретатор текст не читает вовсе. Поэтому хвост гасится
     * целиком, а не одним первым токеном, и ошибки лексера внутри него
     * (незакрытые строки и комментарии) не выдаются — см.
     * dropDiagnosticsInUnitTail. Так было в custom/Pars_symbF3.mac:
     * незакрытый комментарий после END давал ошибку на рабочем файле.
     *
     * Код в хвосте — предупреждение: возможно, автор ошибся. Одни
     * комментарии — только серая подсветка.
     */
    private addUnitTail(unitEnd: number): void {
        let start = unitEnd;
        let end = this.source.length;

        while (start < end && /\s/.test(this.source[start])) {
            start++;
        }

        while (end > start && /\s/.test(this.source[end - 1])) {
            end--;
        }

        if (start >= end) {
            return;
        }

        const hasCode = !this.atEnd();

        this.diagnostics.push({
            code: RSL_UNIT_TAIL_CODE,
            message: hasCode
                ? "Код после завершающего END не выполняется"
                : "Текст после завершающего END интерпретатор не читает",
            start,
            end,
            severity: hasCode ? "warning" : "hint",
            unnecessary: true
        });
    }

    private warning(
        code: string,
        message: string,
        token: IRslToken
    ): void {
        this.diagnostics.push({
            code,
            message,
            start: token.start,
            end: Math.max(token.end, token.start + 1),
            severity: "warning"
        });
    }

    private error(
        code: string,
        message: string,
        token: IRslToken
    ): void {
        this.diagnostics.push({
            code,
            message,
            start: token.start,
            end: Math.max(token.end, token.start + 1)
        });
    }

    private missing(
        code: string,
        message: string,
        position: number
    ): void {
        this.diagnostics.push({
            code,
            message,
            start: position,
            end: position + 1
        });
    }

    private word(): string {
        const token = this.current();
        return token.kind === "identifier"
            ? normalizeIdentifier(token.value)
            : "";
    }

    private isSymbol(value: string): boolean {
        const token = this.current();
        return token.kind === "symbol" && token.raw === value;
    }

    private current(): IRslToken {
        return this.tokens[this.index] || {
            kind: "symbol",
            raw: "",
            value: "",
            start: this.source.length,
            end: this.source.length,
            line: this.lex.lineStarts.length - 1,
            character: 0,
            endLine: this.lex.lineStarts.length - 1,
            endCharacter: 0
        };
    }

    private take(): IRslToken {
        return this.tokens[this.index++] || this.current();
    }

    private atEnd(): boolean {
        return this.index >= this.tokens.length;
    }

    private lastEnd(fallback: number): number {
        return this.index > 0
            ? this.tokens[this.index - 1].end
            : fallback;
    }
}
