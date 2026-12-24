import { IRslToken, normalizeIdentifier } from "./lexer";
import { RslDeclarationParser } from "./declarationParser";
import { RESERVED, appendAll } from "./parserWords";
import { IRslSyntaxNode } from "./syntaxTree";

/**
 * Блоки с телом и END: процедуры, классы, условия, циклы, With, OnError.
 */
export abstract class RslBlockParser extends RslDeclarationParser {
    /** Тело блока — снова предложения: их разбирает наследник. */
    protected abstract parseStatementList(stop: Set<string>): IRslSyntaxNode[];

    protected parseMacro(modifier?: IRslToken): IRslSyntaxNode {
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

    protected parseClass(modifier?: IRslToken): IRslSyntaxNode {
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

    protected parseIf(): IRslSyntaxNode {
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

    protected parseWhile(): IRslSyntaxNode {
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

    protected parseFor(): IRslSyntaxNode {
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

    protected parseForHeaderNodes(header: IRslToken[]): IRslSyntaxNode[] {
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

    protected findDeclaredForVariable(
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

    protected validateForHeader(tokens: IRslToken[]): void {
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

    protected parseWith(): IRslSyntaxNode {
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

            /* Без дерева выражения (рабочий путь) судим по самим токенам. */
            if (this.buildExpressionTree ? !target : inner.length === 0) {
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

    protected parseOnError(): IRslSyntaxNode {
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
}
