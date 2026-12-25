/*
 * Недостижимый код и незаданные переменные макроса.
 *
 * Состояние переменных для обхода из executionFlow. Сообщения по результату
 * пишет diagnostics/executionFlowDiagnostics.
 */

import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import type { IRslSyntaxNode } from "../../parsing/syntaxTree";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    isUnitNode,
    openBracketBefore,
    wordOf,
    type ICodeUnit
} from "../codeUnits";
import { RslCallEffects } from "../callEffects";
import { RslExecutionFlow, type RslFlowStop } from "./executionFlow";
import { ownNamesOf } from "./ownNames";
import { variableUseAt } from "./wordUse";

/** Операторы, до которых выполнение не доходит. */
export interface IRslUnreachableCode {
    first: IRslToken;
    last: IRslToken;
    why: RslFlowStop;
}

export interface IRslLocalFlow {
    unreachable: readonly IRslUnreachableCode[];
    /**
     * Обращения к члену переменной, которую к этому месту нигде не задали:
     * `u.id`, а `u` создаётся только в соседней ветке.
     */
    unset: readonly IRslToken[];
}

/**
 * Объявления без значения и без типа: в них ничего нет, пока не присвоят.
 * Номер переменной — её место в состоянии.
 */
type Candidates = ReadonlyMap<string, { declared: number; index: number }>;

/**
 * Какие переменные к этому месту МОГЛИ получить значение: по биту на каждую.
 *
 * Состояние не меняется, а заменяется новым: веткам нужны свои. Множество имён
 * копировалось бы целиком на каждое присваивание.
 */
type Assigned = Uint32Array;

/** После них одинокий RETURN никого не обманывает. */
const ABRUPT: ReadonlySet<RslFlowStop> = new Set<RslFlowStop>(
    ["throw", "exit", "branches-throw", "endless"]
);
/** Выполняет текст: какие переменные он меняет, не видно. */
const EXECUTES_TEXT = "execexp";
/** Переменная такого типа — любое значение, объект сам не создаётся. */
const EMPTY_TYPES = new Set(["", "object", "variant"]);

/** Недостижимый код и незаданные переменные блока: за один обход. */
export function analyzeLocalFlow(
    module: IIndexedModule,
    unit: ICodeUnit,
    /** Без него имена подключённых модулей неизвестны. */
    index?: WorkspaceIndex
): IRslLocalFlow {
    return new LocalFlow(
        module, unit, candidatesOf(module, unit), index
    ).analyze();
}

/**
 * Сообщается только о переменной, не заданной ни на одном пути. «На части
 * путей» в рабочем коде почти всегда верно: ветки связаны общим условием, а
 * его значение обходу неизвестно.
 *
 * Аргумент вызова считается заданным: его меняют и без `@` — через SetParm.
 * Исключение — макрос этого файла, про который видно, что он так не делает.
 */
class LocalFlow extends RslExecutionFlow<Assigned> {
    private readonly dead: IRslUnreachableCode[] = [];
    private readonly unset = new Map<string, IRslToken>();
    /** Что вызов делает с аргументом: тот же ответ, что у рефакторингов. */
    private readonly effects: RslCallEffects;
    /** Всё, что задали где-либо: с этим попадают в ONERROR. */
    private readonly ever: Assigned;
    /** Весь файл: по нему видно, где стоит вложенный макрос. */
    private readonly all: readonly IRslToken[];

    constructor(
        module: IIndexedModule,
        unit: ICodeUnit,
        private readonly candidates: Candidates,
        index?: WorkspaceIndex
    ) {
        super(unit.tokens, ownNamesOf(module, unit, index));
        this.effects = new RslCallEffects(module, index);
        this.all = module.syntax.tokens;
        this.ever = new Uint32Array(Math.ceil(candidates.size / 32));
    }

    analyze(): IRslLocalFlow {
        this.run(new Uint32Array(this.ever.length));

        return { unreachable: this.dead, unset: [...this.unset.values()] };
    }

    protected word(state: Assigned, token: IRslToken): Assigned {
        if (this.candidates.size === 0) {
            return state;
        }

        const name = this.wordHere();
        const variable = this.candidates.get(name);

        if (
            !variable || token.start < variable.declared ||
            has(state, variable.index) || isAfterDot(this.tokens, this.at)
        ) {
            return state;
        }

        if (token.start === variable.declared) {
            /* `for (var x, список)` задаёт x сам, `var x;` — нет. */
            return isSymbolToken(this.tokens[this.at - 2], "(")
                ? this.assign(state, variable.index)
                : state;
        }

        switch (variableUseAt(this.tokens, this.at)) {
            case "member":
                this.report(name, token);
                return state;
            case "read":
                return state;
            case "assign":
                this.readBeforeAssigned(name);
                break;
            default:
                if (this.isPassedByValue(this.at)) {
                    return state;
                }

                this.readBeforeCall(name, this.at);
        }

        return this.assign(state, variable.index);
    }

    /** Об одной переменной — одно сообщение. */
    private report(name: string, token: IRslToken): void {
        if (!this.unset.has(name)) {
            this.unset.set(name, token);
        }
    }

    private assign(state: Assigned, index: number): Assigned {
        const result = state.slice();
        const word = index >>> 5;
        const bit = 1 << (index & 31);

        result[word] |= bit;
        this.ever[word] |= bit;

        return result;
    }

    /** `u = u.Clone()`: правую часть считают раньше, чем присвоят. */
    private readBeforeAssigned(name: string): void {
        let depth = 0;

        for (let at = this.at + 2; at < this.tokens.length; at++) {
            const token = this.tokens[at];

            if (token.kind === "symbol") {
                depth += token.raw === "(" ? 1 : token.raw === ")" ? -1 : 0;

                if (
                    depth < 0 || token.raw === ";" ||
                    (depth === 0 && token.raw === ",")
                ) {
                    return;
                }
            } else if (wordOf(token) === name && !isAfterDot(this.tokens, at)) {
                const use = variableUseAt(this.tokens, at);

                if (use === "member") {
                    this.report(name, token);
                }

                if (use !== "read" && !(
                    use === "change" && this.isPassedByValue(at)
                )) {
                    if (use === "change") {
                        this.readBeforeCall(name, at);
                    }

                    return;
                }
            }
        }
    }

    /**
     * `Look(u, u.id)`: вызов поменяет u не раньше, чем посчитает остальные
     * аргументы.
     */
    private readBeforeCall(name: string, from: number): void {
        let open = openBracketBefore(this.tokens, from);

        /* Скобки вокруг имени — не вызов: `Look((u), u.id)`. */
        while (open > 0 && this.tokens[open - 1].kind !== "identifier") {
            open = openBracketBefore(this.tokens, open);
        }

        const close = open > 0 ? matchingParenIndex(this.tokens, open) : -1;

        for (let at = from + 1; at < close; at++) {
            if (wordOf(this.tokens[at]) === name &&
                !isAfterDot(this.tokens, at) &&
                variableUseAt(this.tokens, at) === "member") {
                this.report(name, this.tokens[at]);
                return;
            }
        }
    }

    /**
     * Имя, которое здесь только читают: аргумент, который вызов точно не
     * меняет, или просто скобки — `copy = (u)`, `If ((u))`.
     */
    private isPassedByValue(place: number): boolean {
        const next = this.tokens[place + 1];

        if (
            isSymbolToken(this.tokens[place - 1], "@") ||
            /* `u(0) = …`: элемент задаёт и саму переменную. */
            isSymbolToken(next, "(") || isSymbolToken(next, "[") ||
            /* `for (u, список)` задаёт счётчик. */
            wordOf(this.tokens[place - 2]) === "for"
        ) {
            return false;
        }

        /* Номера здесь — в токенах блока, а RslCallEffects считает по файлу. */
        const at = lowerBoundTokenIndex(this.all, this.tokens[place].start);

        return this.all[at] === this.tokens[place] &&
            !this.effects.mayChange(at);
    }

    protected join(left: Assigned, right: Assigned): Assigned {
        return this.same(left, right)
            ? left
            : left.map((bits, at) => bits | right[at]);
    }

    protected same(left: Assigned, right: Assigned): boolean {
        return left === right || left.every((bits, at) => bits === right[at]);
    }

    /** Ошибка могла случиться после любого присваивания. */
    protected onError(): Assigned {
        return this.ever.slice();
    }

    protected unreachable(
        first: number,
        last: number,
        why: RslFlowStop,
        single: boolean
    ): void {
        /*
         * `RunError("…"); return false;` — привычка, а не ошибка: макросу
         * положено кончаться RETURN.
         */
        if (
            single && ABRUPT.has(why) &&
            wordOf(this.tokens[first]) === "return"
        ) {
            return;
        }

        /*
         * До вложенного макроса: его объявление действует и отсюда, а
         * вызвать его могли раньше.
         */
        const from = lowerBoundTokenIndex(this.all, this.tokens[first].start);
        let end = first;

        while (
            end < last && this.all[from + end + 1 - first] ===
                this.tokens[end + 1]
        ) {
            end++;
        }

        this.dead.push({
            first: this.tokens[first], last: this.tokens[end], why
        });
    }

    protected attempt(): () => void {
        const dead = this.dead.length;
        const known = new Set(this.unset.keys());

        return () => {
            this.dead.length = dead;

            for (const name of this.unset.keys()) {
                if (!known.has(name)) {
                    this.unset.delete(name);
                }
            }
        };
    }
}

function has(state: Assigned, index: number): boolean {
    return (state[index >>> 5] & (1 << (index & 31))) !== 0;
}

function candidatesOf(
    module: IIndexedModule,
    { kind, node, tokens }: ICodeUnit
): Candidates {
    const found = new Map<string, number>();

    if (kind !== "macro") {
        return new Map();
    }

    const busy = new Set<string>();

    collectVariables(node, found, busy);
    busy.forEach(name => found.delete(name));

    if (found.size === 0) {
        return new Map();
    }

    /*
     * Без обращений к члену искать нечего, а таких макросов большинство.
     * Вложенный макрос меняет переменные внешнего, когда его позовут: его
     * токенов в блоке нет, и названное в нём отпадает.
     */
    const used = new Set<string>();
    const all = module.syntax.tokens;
    let own = 0;

    for (
        let at = lowerBoundTokenIndex(all, node.start);
        at < all.length && all[at].start < node.end;
        at++
    ) {
        const mine = all[at] === tokens[own];
        const word = wordOf(all[at]);

        own += mine ? 1 : 0;

        if (word === EXECUTES_TEXT) {
            return new Map();
        }

        if (!mine) {
            found.delete(word);
        } else if (isSymbolToken(all[at + 1], ".")) {
            used.add(word);
        }
    }

    return new Map([...found]
        .filter(([name]) => used.has(name))
        .map(([name, declared], index) => [name, { declared, index }]));
}

function collectVariables(
    node: IRslSyntaxNode,
    found: Map<string, number>,
    busy: Set<string>
): void {
    for (const child of node.children) {
        if (isUnitNode(child)) {
            continue;
        }

        if (child.name && child.kind === "VariableDeclarator") {
            const name = normalizeIdentifier(child.name);

            if (
                found.has(name) || child.valueStart !== undefined ||
                !EMPTY_TYPES.has((child.typeName || "").toLowerCase())
            ) {
                busy.add(name);
            } else {
                found.set(name, child.start);
            }
        } else if (child.name && child.kind !== "VariableDeclaration") {
            /* Параметр, массив, файл: значение у них есть. */
            busy.add(normalizeIdentifier(child.name));
        }

        collectVariables(child, found, busy);
    }
}
