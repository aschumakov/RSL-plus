import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import {
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../lexer";
import {
    collectCodeUnits,
    declaredNames,
    openBracketBefore,
    wordOf,
    type ICodeUnit
} from "../analysis/codeUnits";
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
/** Вызов с таким именем мог закончить транзакцию. */
const FINISHING_NAME = /commit|rollback/iu;
/**
 * То же о строке: команда SQL, вызов процедуры базы либо имя макроса целиком.
 * Сообщение `"commit later"` транзакцию не закроет.
 * Строка, которую показывают или сравнивают, не выполняется вовсе: см.
 * isExecutedText.
 */
const FINISHING_TEXT = new RegExp(
    [
        "(?:^|;|\\b(?:begin|then|else|loop)\\b)\\s*(?:commit|rollback)" +
            "(?:\\s+(?:work|to)\\b[^;]*)?\\s*(?:;|$)",
        "^[\\w.:]*(?:commit|rollback)\\w*$",
        "(?:commit|rollback)\\w*\\s*\\("
    ].join("|"),
    "iu"
);
/** Эти вызовы только показывают свой текст. */
const SHOWS_TEXT = new Set([
    "msgbox", "msgboxex", "confwin", "errbox", "errprint", "message", "print",
    "println", "trace", "initprogress", "useprogress", "begaction",
    "changeaction", "runerror"
]);
/** Спросили, открыта ли транзакция: в ветке «нет» она уже закрыта. */
const ASKS = "isintrans";
/** Дальше выполнение не идёт: управление уходит в ONERROR. */
const THROWS = new Set(["runerror", "rsbthrow"]);
const BLOCK_ENDS = new Set(["end", "else", "elif", "onerror"]);
/** Показывают окно и ждут человека либо другую программу. */
const WAITS = new Set([
    "msgbox", "msgboxex", "confwin", "errbox", "showrscomerror",
    "getint", "getdouble", "getmoney", "getnumeric", "getstring",
    "getstringr", "gettime", "getdate", "gettrue",
    "rundialog", "runscroll", "runmenu", "menu", "selectfile", "selectfolder",
    "viewfile", "run"
]);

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
        .flatMap(unit => new TransactionFlow(
            unit.tokens, withoutVariables(finishing, unit)
        ).check());
}

/** Ожидание внутри открытой транзакции. */
export interface IRslTransactionWait {
    /** Вызов, который ждёт сам либо через другие макросы файла. */
    token: IRslToken;
    direct: boolean;
}

/**
 * Где макрос ждёт человека, не закрыв транзакцию.
 *
 * Пока окно открыто, изменённые строки заблокированы для остальных. Это
 * вопрос качества, а не ошибка, поэтому в Problems его нет.
 */
export function findTransactionWaits(
    module: IIndexedModule
): (unit: ICodeUnit) => IRslTransactionWait[] {
    let macros: {
        finishing: Set<string>;
        windows: Set<string>;
        waiting: Set<string>;
    } | undefined;

    return unit => {
        if (
            unit.kind !== "macro" ||
            !unit.tokens.some(token => wordOf(token) === BEGIN)
        ) {
            return [];
        }

        if (!macros) {
            const units = collectCodeUnits(module, module.syntax.root)
                .filter(({ kind }) => kind === "macro");

            /* Свой макрос Run или GetDate закрывает встроенный. */
            const windows = new Set(WAITS);

            units.forEach(({ node }) =>
                windows.delete(normalizeIdentifier(node.name || "")));
            macros = {
                finishing: finishingMacros(units),
                windows,
                waiting: callersOf(units, tokens =>
                    tokens.some((_, at) => isCallOf(windows, tokens, at)))
            };
        }

        const flow = new TransactionFlow(
            unit.tokens,
            withoutVariables(macros.finishing, unit),
            macros.windows,
            macros.waiting
        );

        flow.check();
        return [...flow.waits.values()];
    };
}

function isCallOf(
    names: ReadonlySet<string>,
    tokens: readonly IRslToken[],
    at: number
): boolean {
    return names.has(wordOf(tokens[at])) &&
        isSymbolToken(tokens[at + 1], "(") && !isAfterDot(tokens, at);
}

/** Макросы файла, которые закрывают транзакцию сами или через другие. */
function finishingMacros(units: readonly ICodeUnit[]): Set<string> {
    return callersOf(units, tokens =>
        tokens.some((_, at) => mayFinish(tokens, at)));
}

/**
 * Имена макросов с этим признаком и всех, кто их вызывает.
 *
 * Сначала строится «кого кто вызывает», затем признак расходится по этим
 * связям: каждая проходится один раз, в каком бы порядке ни стояли макросы.
 */
function callersOf(
    units: readonly ICodeUnit[],
    matches: (tokens: readonly IRslToken[]) => boolean
): Set<string> {
    const nameOf = ({ node }: ICodeUnit): string =>
        normalizeIdentifier(node.name || "");
    const callers = new Map<string, Set<string>>(
        units.map(unit => [nameOf(unit), new Set()])
    );
    const found = new Set<string>();

    for (const unit of units) {
        const name = nameOf(unit);

        if (matches(unit.tokens)) {
            found.add(name);
        }

        let variables: ReadonlySet<string> | undefined;

        for (const token of unit.tokens) {
            const word = wordOf(token);
            const known = callers.get(word);

            if (known && !known.has(name)) {
                variables = variables || declaredNames(unit.node);

                if (!variables.has(word)) {
                    known.add(name);
                }
            }
        }
    }

    /* Set обходит и то, что добавлено по ходу. */
    for (const name of found) {
        callers.get(name)?.forEach(caller => found.add(caller));
    }

    return found;
}

function mayFinish(tokens: readonly IRslToken[], at: number): boolean {
    const token = tokens[at];

    return token.kind === "string"
        ? FINISHING_TEXT.test(token.raw.slice(1, -1)) &&
            isExecutedText(tokens, at)
        : token.kind === "identifier" && FINISHING_NAME.test(token.raw) &&
            /* `commitDate` — просто переменная. */
            (isSymbolToken(tokens[at + 1], "(") || isAfterDot(tokens, at) ||
                isSymbolToken(tokens[at - 1], "@"));
}

/** Может ли эта строка попасть в базу, а не только на экран. */
function isExecutedText(tokens: readonly IRslToken[], at: number): boolean {
    if (isComparison(tokens[at - 1]) || isComparison(tokens[at + 1])) {
        return false;
    }

    for (
        let open = openBracketBefore(tokens, at);
        open >= 0;
        open = openBracketBefore(tokens, open)
    ) {
        if (SHOWS_TEXT.has(wordOf(tokens[open - 1])) &&
            !isAfterDot(tokens, open - 1)) {
            return false;
        }
    }

    return true;
}

function isComparison(token: IRslToken | undefined): boolean {
    return isSymbolToken(token, "==") || isSymbolToken(token, "!=");
}

/** Без переменных с такими же именами: `done = 1` ничего не вызывает. */
function withoutVariables(
    names: ReadonlySet<string>,
    { node, tokens }: ICodeUnit
): ReadonlySet<string> {
    if (!tokens.some(token => names.has(wordOf(token)))) {
        return names;
    }

    const variables = declaredNames(node);

    return new Set([...names].filter(name => !variables.has(name)));
}

class TransactionFlow {
    readonly waits = new Map<IRslToken, IRslTransactionWait>();
    private readonly result = new Map<IRslToken, Diagnostic>();
    private at = 0;
    /** С чем в текущем цикле доходят до BREAK и до CONTINUE. */
    private broken = 0;
    private continued = 0;
    private began: IRslToken | undefined;

    constructor(
        private readonly tokens: readonly IRslToken[],
        private readonly finishing: ReadonlySet<string>,
        private readonly windows: ReadonlySet<string> = new Set(),
        private readonly waiting: ReadonlySet<string> = new Set()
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
            const token = this.tokens[this.at];

            depth += isSymbolToken(token, "(")
                ? 1
                : isSymbolToken(token, ")") ? -1 : 0;
            state = this.after(state);
            this.at++;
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

            if (isSymbolToken(token, "(")) {
                depth++;
            } else if (isSymbolToken(token, ")")) {
                depth--;
            } else if (isSymbolToken(token, ";") && depth <= 0) {
                this.at++;
                return state;
            }

            state = this.after(state);
            this.at++;
        }

        return state;
    }

    /** Что стало с транзакцией после текущего слова. */
    private after(state: number): number {
        const token = this.tokens[this.at];
        const word = wordOf(token);

        if (state === 0 || token.kind === "symbol") {
            return state;
        }

        if (state === OPEN && this.windows.size > 0) {
            const direct = isCallOf(this.windows, this.tokens, this.at);

            if (direct || isCallOf(this.waiting, this.tokens, this.at)) {
                this.waits.set(token, { token, direct });
            }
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
            : word === ASKS || mayFinish(this.tokens, this.at) ||
                (this.finishing.has(word) &&
                    /* Необъявленная переменная с именем макроса. */
                    !isSymbolToken(this.tokens[this.at + 1], "="))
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
