import { isAfterDot, isSymbolToken, type IRslToken } from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { isCallAt } from "./wordUse";

/** Эти вызовы бросают ошибку: дальше выполнение уходит в ONERROR. */
const THROWS = new Set(["runerror", "rsbthrow"]);
const BLOCK_ENDS = new Set(["end", "else", "elif", "onerror"]);
const STATEMENT_STARTS = new Set(["if", "while", "for", "with", "return"]);

/** Почему выполнение дальше не идёт. */
export type RslFlowStop = "return" | "exit" | "break" | "continue" |
    /** RunError или RsbThrow. */
    "throw" |
    /** Во всех ветках IF вышли; throw — в какой-то из них ошибкой или EXIT. */
    "branches" | "branches-throw" |
    /** WHILE (TRUE), из которого нет BREAK. */
    "endless";

/**
 * Обход макроса по порядку выполнения: ветки, циклы, выходы.
 *
 * Один на все проверки, которым важно, что было раньше: недостижимый код,
 * незаданные переменные, транзакции. Каждая несла свой обход, и RunError
 * одна считала выходом, а другая — нет.
 *
 * Состояние S у каждой своё; undefined — сюда выполнение не доходит.
 * Условия не вычисляются: ветка возможна, если на неё нет запрета.
 *
 * Обход идёт по токенам блока (см. collectCodeUnits), а не по дереву: узлы
 * операторов стоили бы памяти на каждом файле, а живёт обход один вопрос.
 */
export abstract class RslExecutionFlow<S> {
    protected at = 0;
    private wordAt = -1;
    private lastWord = "";
    private stopped: RslFlowStop = "return";
    /** С чем в текущем цикле доходят до BREAK и до CONTINUE. */
    private broken: S | undefined;
    private continued: S | undefined;

    constructor(
        protected readonly tokens: readonly IRslToken[],
        /** Своё ли это имя в файле: свой RunError ошибки может не бросать. */
        private readonly isOwnName: (word: string) => boolean
    ) {}

    /** Что стало с состоянием после одного слова. */
    protected abstract word(state: S, token: IRslToken): S;
    /** Состояние там, где сошлись два пути. */
    protected abstract join(left: S, right: S): S;
    protected abstract same(left: S, right: S): boolean;

    /** Выход из макроса: RETURN, EXIT или его END. */
    protected leave(_state: S, _token: IRslToken): void {
        /* Нужен не всем. */
    }

    /**
     * Операторы, до которых выполнение не доходит: от первого до последнего.
     * single — оператор там один.
     */
    protected unreachable(
        _first: number, _last: number, _why: RslFlowStop, _single: boolean
    ): void {
        /* Нужен не всем. */
    }

    /**
     * Тело цикла проходится дважды, если на второй круг приходят с другим
     * состоянием: найденное за первый проход обязано забыться.
     */
    protected attempt(): () => void {
        return () => undefined;
    }

    /** С чем начинается ONERROR: туда попадают из любого места. */
    protected onError(): S | undefined {
        return undefined;
    }

    /** Пройти блок целиком: макрос, тело класса или код файла. */
    protected run(start: S): void {
        this.header();

        const state = this.block(this.group(start));

        if (state !== undefined && this.tokens.length > 0) {
            this.leave(state, this.tokens[this.tokens.length - 1]);
        }

        if (this.wordHere() === "onerror") {
            this.at++;
            this.block(this.group(this.onError()));
        }
    }

    /** Слово под обходом: о нём спрашивают несколько раз подряд. */
    protected wordHere(): string {
        if (this.wordAt !== this.at) {
            this.wordAt = this.at;
            this.lastWord = wordOf(this.tokens[this.at]);
        }

        return this.lastWord;
    }

    /** `Macro Имя (…): Тип` или `Class (База) Имя (…)`: до параметров. */
    private header(): void {
        const from = this.tokens.findIndex((token, at) => at < 3 &&
            ["macro", "class"].includes(wordOf(token)));

        if (from < 0) {
            return;
        }

        this.at = from + 1;

        if (isSymbolToken(this.tokens[this.at], "(")) {
            this.skipGroup();
        }

        this.at++;
    }

    private skipGroup(): void {
        let depth = 0;

        do {
            depth += bracket(this.tokens[this.at]);
            this.at++;
        } while (depth > 0 && this.at < this.tokens.length);
    }

    /** До END, ELSE, ELIF или ONERROR своего блока. */
    private block(start: S | undefined): S | undefined {
        let state = start;
        let first = -1;
        let why = this.stopped;
        let count = 0;
        let last = 0;

        while (
            this.at < this.tokens.length && !BLOCK_ENDS.has(this.wordHere())
        ) {
            const from = this.at;
            /* Import действует с начала файла, где бы ни стоял. */
            const dead = state === undefined && this.wordHere() !== "import";

            state = this.statement(state);

            if (!dead) {
                continue;
            }

            /* `;` после END — отдельный пустой оператор. */
            if (!isSymbolToken(this.tokens[from], ";")) {
                if (first < 0) {
                    first = from;
                    why = this.stopped;
                }

                count++;
            }

            /* У недописанного блока нет END, и обход уходит за конец. */
            last = Math.min(this.at, this.tokens.length) - 1;
        }

        /* Весь блок недостижим — о нём скажет внешний. */
        if (start !== undefined && first >= 0) {
            this.unreachable(first, last, why, count === 1);
        }

        return state;
    }

    private statement(state: S | undefined): S | undefined {
        const first = this.tokens[this.at];
        const word = this.wordHere();

        switch (word) {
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
            case "exit":
            case "return":
            case "break":
            case "continue": {
                if (word === "exit" && !this.isBuiltinCall()) {
                    return this.simple(state);
                }

                const after = this.simple(state);

                if (after === undefined) {
                    return undefined;
                }

                if (word === "break") {
                    this.broken = this.merge(this.broken, after);
                } else if (word === "continue") {
                    this.continued = this.merge(this.continued, after);
                } else {
                    this.leave(after, first);
                }

                this.stopped = word;
                return undefined;
            }
            default:
                return this.simple(state);
        }
    }

    private branches(start: S | undefined): S | undefined {
        let state = start;
        let result: S | undefined;
        let throws = false;

        for (;;) {
            this.at++;
            state = this.group(state);

            const branch = this.block(state);

            throws ||= state !== undefined && this.endedByThrow(branch);
            result = this.merge(result, branch);

            if (this.wordHere() === "elif") {
                continue;
            }

            if (this.wordHere() === "else") {
                this.at++;

                const reached = state !== undefined;

                state = this.block(state);
                throws ||= reached && this.endedByThrow(state);
            }

            this.at++;
            result = this.merge(result, state);

            if (start !== undefined && result === undefined) {
                this.stopped = throws ? "branches-throw" : "branches";
            }

            return result;
        }
    }

    private endedByThrow(state: S | undefined): boolean {
        return state === undefined &&
            ["throw", "exit", "branches-throw"].includes(this.stopped);
    }

    private loop(start: S | undefined): S | undefined {
        const from = this.at + 1;
        const { broken, continued } = this;
        const forget = this.attempt();
        /* Из `while (true)` выходят только через BREAK. */
        const endless = wordOf(this.tokens[from + 1]) === "true" &&
            isSymbolToken(this.tokens[from + 2], ")");

        this.broken = undefined;
        this.continued = undefined;
        this.at = from;

        /* Первый проход — узнать, с чем тело начнётся во второй раз. */
        let entered = this.group(start);
        const again = this.merge(
            this.merge(start, this.block(entered)), this.continued
        );

        if (
            start !== undefined && again !== undefined &&
            !this.same(start, again)
        ) {
            forget();
            this.at = from;
            entered = this.group(again);
            this.block(entered);
        }

        /* Условие вычисляют и перед выходом: выходят с тем, что после него. */
        const after = this.merge(endless ? undefined : entered, this.broken);

        this.broken = broken;
        this.continued = continued;
        this.at++;

        if (endless && start !== undefined && after === undefined) {
            this.stopped = "endless";
        }

        return after;
    }

    /** Скобки условия или параметров. */
    private group(start: S | undefined): S | undefined {
        let state = start;
        let depth = 0;

        if (!isSymbolToken(this.tokens[this.at], "(")) {
            return state;
        }

        do {
            depth += bracket(this.tokens[this.at]);
            state = this.step(state);
            this.at++;
        } while (depth > 0 && this.at < this.tokens.length);

        return state;
    }

    /** Оператор без вложенных: до `;` или до слова следующего блока. */
    private simple(start: S | undefined): S | undefined {
        let state = start;
        let depth = 0;

        for (let first = true; this.at < this.tokens.length; first = false) {
            const token = this.tokens[this.at];

            if (!first && depth <= 0 && (
                BLOCK_ENDS.has(this.wordHere()) ||
                STATEMENT_STARTS.has(this.wordHere())
            )) {
                return state;
            }

            depth += bracket(token);

            if (isSymbolToken(token, ";") && depth <= 0) {
                this.at++;
                return state;
            }

            state = this.step(state);
            this.at++;
        }

        return state;
    }

    private step(state: S | undefined): S | undefined {
        const token = this.tokens[this.at];

        if (state === undefined || token.kind === "symbol") {
            return state;
        }

        if (
            token.kind === "identifier" && THROWS.has(this.wordHere()) &&
            this.isBuiltinCall()
        ) {
            this.stopped = "throw";
            return undefined;
        }

        return this.word(state, token);
    }

    /** Вызвана ли здесь встроенная процедура, а не названо похожее имя. */
    private isBuiltinCall(): boolean {
        return !isAfterDot(this.tokens, this.at) &&
            isCallAt(this.tokens, this.at) && !this.isOwnName(this.wordHere());
    }

    private merge(left: S | undefined, right: S | undefined): S | undefined {
        return left === undefined
            ? right
            : right === undefined ? left : this.join(left, right);
    }
}

function bracket(token: IRslToken | undefined): number {
    return isSymbolToken(token, "(") ? 1 : isSymbolToken(token, ")") ? -1 : 0;
}
