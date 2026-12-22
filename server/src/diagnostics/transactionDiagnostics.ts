import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { isSymbolToken, type IRslToken } from "../lexer";
import {
    collectCodeUnits,
    wordOf,
    type ICodeUnit
} from "../quality/codeUnits";
import type { IIndexedModule } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";

/**
 * Выход из макроса с открытой транзакцией.
 *
 * Макрос проходится по порядку выполнения, и для каждой точки известно, какой
 * может быть транзакция. Сообщение — только там, где она открыта на любом
 * пути. Если макрос сам ничего не закрывает, это делает вызывающий, и
 * проверка молчит; молчит она и после вызова, который мог закрыть
 * транзакцию за него.
 */
export const RSL_TRANSACTION_NOT_CLOSED_CODE = "transaction-not-closed";

/* Какой может быть транзакция: набор битов, 0 — сюда не доходят. */
const CLOSED = 1;
const OPEN = 2;
const UNKNOWN = 4;

const BEGIN = "begintrans";
const FINISH = new Set(["committrans", "rollbacktrans"]);
/** Слово или текст SQL, из-за которого транзакция могла закончиться. */
const MAY_FINISH = /commit|rollback/iu;
/** Спросили, открыта ли транзакция: в ветке «нет» она уже закрыта. */
const ASKS = "isintrans";
/** Дальше выполнение не идёт: управление уходит в ONERROR. */
const THROWS = new Set(["runerror", "rsbthrow"]);
const BLOCK_ENDS = new Set(["end", "else", "elif", "onerror"]);

export function buildRslTransactionDiagnostics(
    module: IIndexedModule
): Diagnostic[] {
    const { tokens, root } = module.syntax;

    /* Транзакции открывают в четырёх файлах из ста. */
    if (!tokens.some(token => wordOf(token) === BEGIN)) {
        return [];
    }

    const units = collectCodeUnits(module, root)
        .filter(unit => unit.kind === "macro");
    const finishing = finishingMacros(units);

    return units
        .filter(({ tokens: own }) =>
            own.some(token => wordOf(token) === BEGIN) &&
            own.some(token => FINISH.has(wordOf(token))))
        .flatMap(unit => new TransactionFlow(unit.tokens, finishing).check());
}

/** Макросы файла, которые закрывают транзакцию сами или через другие. */
function finishingMacros(units: readonly ICodeUnit[]): Set<string> {
    const found = new Set<string>();
    let before = -1;

    while (found.size > before) {
        before = found.size;

        for (const { node, tokens } of units) {
            const name = (node.name || "").toLowerCase();

            if (!found.has(name) && tokens.some(token =>
                mayFinish(token) || found.has(wordOf(token)))) {
                found.add(name);
            }
        }
    }

    return found;
}

function mayFinish(token: IRslToken): boolean {
    return token.kind !== "symbol" && MAY_FINISH.test(token.raw);
}

class TransactionFlow {
    private readonly result = new Map<IRslToken, Diagnostic>();
    private at = 0;
    /** С чем в текущем цикле доходят до BREAK и до CONTINUE. */
    private broken = 0;
    private continued = 0;
    private began: IRslToken | undefined;

    constructor(
        private readonly tokens: readonly IRslToken[],
        private readonly finishing: ReadonlySet<string>
    ) {}

    check(): Diagnostic[] {
        const last = this.tokens[this.tokens.length - 1];

        /* `Macro Имя (…): Тип`. */
        this.at = this.tokens
            .findIndex(token => wordOf(token) === "macro") + 2;
        this.group(CLOSED);

        /* Что открыто до вызова, макросу неизвестно, но и не его забота. */
        const state = this.block(CLOSED);

        this.leave(state, last);

        /* В ONERROR попадают из любого места: там судить не о чем. */
        return [...this.result.values()];
    }

    private word(at = this.at): string {
        return wordOf(this.tokens[at]);
    }

    /** До END, ELSE, ELIF или ONERROR своего блока. */
    private block(start: number): number {
        let state = start;

        while (
            this.at < this.tokens.length && !BLOCK_ENDS.has(this.word())
        ) {
            state = this.statement(state);
        }

        return state;
    }

    private statement(state: number): number {
        const first = this.tokens[this.at];

        switch (this.word()) {
            case "if":
                return this.branches(state);
            case "while":
            case "for":
                return this.loop(state);
            case "with": {
                this.at++;

                const inside = this.block(this.group(state));

                this.at++;
                return inside;
            }
            case "return":
            case "exit":
                this.leave(this.simple(state), first);
                return 0;
            case "break":
                this.broken |= this.simple(state);
                return 0;
            case "continue":
                this.continued |= this.simple(state);
                return 0;
            default:
                return this.simple(state);
        }
    }

    private branches(start: number): number {
        let state = start;
        let result = 0;

        for (;;) {
            this.at++;
            state = this.group(state);
            result |= this.block(state);

            if (this.word() === "elif") {
                continue;
            }

            if (this.word() === "else") {
                this.at++;
                state = this.block(state);
            }

            this.at++;
            return result | state;
        }
    }

    private loop(start: number): number {
        const from = this.at + 1;
        const { broken, continued } = this;
        const known = new Map(this.result);
        /* Из `while (true)` выходят только через BREAK. */
        const endless = this.word(from + 1) === "true" &&
            isSymbolToken(this.tokens[from + 2], ")");

        this.broken = 0;
        this.continued = 0;
        this.at = from;

        /* Первый проход — узнать, с чем тело начнётся во второй раз. */
        const again = start | this.block(this.group(start)) | this.continued;

        if (again !== start) {
            this.result.clear();
            known.forEach((item, token) => this.result.set(token, item));
            this.at = from;
            this.block(this.group(again));
        }

        const after = (endless ? 0 : again) | this.broken;

        this.broken = broken;
        this.continued = continued;
        this.at++;
        return after;
    }

    /** Скобки условия или параметров. */
    private group(start: number): number {
        let state = start;
        let depth = 0;

        if (!isSymbolToken(this.tokens[this.at], "(")) {
            return state;
        }

        do {
            const token = this.tokens[this.at++];

            depth += isSymbolToken(token, "(")
                ? 1
                : isSymbolToken(token, ")") ? -1 : 0;
            state = this.after(token, state);
        } while (depth > 0 && this.at < this.tokens.length);

        return state;
    }

    /** Оператор без вложенных: до `;` или до слова следующего блока. */
    private simple(start: number): number {
        let state = start;
        let depth = 0;

        for (let first = true; this.at < this.tokens.length; first = false) {
            const token = this.tokens[this.at];

            if (!first && depth <= 0 && (
                BLOCK_ENDS.has(this.word()) ||
                ["if", "while", "for", "with", "return"].includes(this.word())
            )) {
                return state;
            }

            this.at++;

            if (isSymbolToken(token, "(")) {
                depth++;
            } else if (isSymbolToken(token, ")")) {
                depth--;
            } else if (isSymbolToken(token, ";") && depth <= 0) {
                return state;
            }

            state = this.after(token, state);
        }

        return state;
    }

    /** Что стало с транзакцией после этого слова. */
    private after(token: IRslToken, state: number): number {
        const word = wordOf(token);

        if (state === 0 || token.kind === "symbol") {
            return state;
        }

        if (word === BEGIN) {
            this.began = token;
            return OPEN;
        }

        if (THROWS.has(word)) {
            return 0;
        }

        return FINISH.has(word)
            ? CLOSED
            : word === ASKS || mayFinish(token) || this.finishing.has(word)
                ? UNKNOWN
                : state;
    }

    private leave(state: number, token: IRslToken): void {
        if (state === OPEN && this.began) {
            this.result.set(token, createTokenDiagnostic(
                token,
                DiagnosticSeverity.Warning,
                "Выход из макроса с открытой транзакцией: после BeginTrans " +
                    `(строка ${this.began.line + 1}) на этом пути нет ` +
                    "CommitTrans или RollbackTrans",
                RSL_TRANSACTION_NOT_CLOSED_CODE
            ));
        }
    }
}
