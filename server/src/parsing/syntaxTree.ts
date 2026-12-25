/*
 * Типы синтаксического дерева.
 *
 * Строит дерево syntaxParser со своими частями: blockParser,
 * declarationParser, statementParser.
 */

import { IRslLexResult, IRslToken } from "./lexer";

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
