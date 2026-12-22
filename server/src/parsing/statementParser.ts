import {
    BLOCK_BOUNDARY_KEYWORDS,
    STATEMENT_KEYWORDS as STATEMENT_KEYWORDS_LIST
} from "../language/rslLanguageReference";
import { IRslToken } from "../lexer";
import { RslBlockParser } from "./blockParser";
import {
    BLOCK_BOUNDARIES,
    MODIFIERS,
    STATEMENT_KEYWORDS,
    appendAll
} from "./parserWords";
import {
    IRslParseResult,
    IRslSyntaxNode,
    RSL_UNIT_TAIL_CODE
} from "./syntaxTree";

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

/**
 * Предложения: выбор разбора по первому слову, разделители и конец единицы.
 */
export class RslStatementParser extends RslBlockParser {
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

    protected parseStatementList(stop: Set<string>): IRslSyntaxNode[] {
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

    protected shouldRetainCompactStatement(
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

    protected parseStatement(): IRslSyntaxNode {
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

    protected parseSimpleKeyword(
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

    protected parseExpressionStatement(prefix?: IRslToken): IRslSyntaxNode {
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

    protected consumeStatementSeparator(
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

    protected canStartStatement(): boolean {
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
    protected addUnitTail(unitEnd: number): void {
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
}
