import { IRslLexResult, IRslToken, normalizeIdentifier } from "../lexer";
import { BLOCK_BOUNDARIES, MODIFIERS, RESERVED } from "./parserWords";
import {
    IRslSyntaxDiagnostic,
    IRslSyntaxNode,
    RslDeclarationModifier,
    RslSyntaxKind
} from "./syntaxTree";

/**
 * Поток токенов парсера: положение, чтение, сообщения и узлы дерева.
 *
 * Парсер собран цепочкой классов: поток → выражения → объявления → блоки →
 * предложения. Работает при этом один объект, и чтение токена остаётся прямым
 * обращением к своему полю: разбор идёт на каждое нажатие клавиши, и лишний
 * посредник между частями стоил бы времени на каждом токене.
 */
export abstract class RslTokenStream {
    protected index = 0;
    protected diagnostics: IRslSyntaxDiagnostic[] = [];

    constructor(
        protected tokens: IRslToken[],
        protected source: string,
        protected lex: IRslLexResult,
        protected buildExpressionTree: boolean
    ) {}

    protected current(): IRslToken {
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

    protected take(): IRslToken {
        return this.tokens[this.index++] || this.current();
    }

    protected atEnd(): boolean {
        return this.index >= this.tokens.length;
    }

    protected word(): string {
        const token = this.current();
        return token.kind === "identifier"
            ? normalizeIdentifier(token.value)
            : "";
    }

    protected isSymbol(value: string): boolean {
        const token = this.current();
        return token.kind === "symbol" && token.raw === value;
    }

    protected lastEnd(fallback: number): number {
        return this.index > 0
            ? this.tokens[this.index - 1].end
            : fallback;
    }

    protected node(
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

    protected error(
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

    protected warning(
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

    protected missing(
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

    protected modifierOf(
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

    protected expectIdentifier(message: string): IRslToken | undefined {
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

    protected expectWord(
        value: string,
        message: string
    ): IRslToken | undefined {
        if (this.word() === value) {
            return this.take();
        }

        this.missing("missing-end", message, this.current().start);
        return undefined;
    }

    protected consumeBalanced(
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

    protected splitTopLevelList(tokens: IRslToken[]): IRslToken[][] {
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

    protected hasWhitespaceBetween(
        left: IRslToken,
        right: IRslToken
    ): boolean {
        return /\s/.test(this.source.substring(left.end, right.start));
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
    protected checkHeaderSemicolon(keyword: string): void {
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
    protected continuesPreviousLine(): boolean {
        const previous = this.tokens[this.index - 1];

        return previous !== undefined &&
            previous.endLine === this.current().line;
    }
}
