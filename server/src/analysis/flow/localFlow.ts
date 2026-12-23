import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import type { IRslSyntaxNode } from "../../parsing/syntaxTree";
import type { IIndexedModule } from "../../workspaceIndex";
import { isUnitNode, wordOf, type ICodeUnit } from "../codeUnits";
import { RslExecutionFlow, type RslFlowStop } from "./executionFlow";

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

/** Объявления без значения и без типа: в них ничего нет, пока не присвоят. */
type Candidates = ReadonlyMap<string, number>;

const NOTHING: ReadonlySet<string> = new Set();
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
    unit: ICodeUnit
): IRslLocalFlow {
    return new LocalFlow(
        unit.tokens, module.syntax.tokens, candidatesOf(module, unit)
    ).analyze();
}

/**
 * Состояние — имена, которые к этому месту МОГЛИ получить значение.
 *
 * Сообщается только о переменной, не заданной ни на одном пути. «На части
 * путей» в рабочем коде почти всегда верно: ветки связаны общим условием, а
 * его значение обходу неизвестно.
 *
 * Любое упоминание, кроме обращения к члену, считается заданием: аргумент
 * меняют и без `@` — через SetParm.
 */
class LocalFlow extends RslExecutionFlow<ReadonlySet<string>> {
    private readonly dead: IRslUnreachableCode[] = [];
    private readonly unset: IRslToken[] = [];

    constructor(
        tokens: readonly IRslToken[],
        /** Весь файл: по нему видно, где стоит вложенный макрос. */
        private readonly all: readonly IRslToken[],
        private readonly candidates: Candidates
    ) {
        super(tokens);
    }

    analyze(): IRslLocalFlow {
        this.run(NOTHING);

        return { unreachable: this.dead, unset: this.unset };
    }

    protected word(
        state: ReadonlySet<string>,
        token: IRslToken
    ): ReadonlySet<string> {
        if (this.candidates.size === 0) {
            return state;
        }

        const name = this.wordHere();
        const declared = this.candidates.get(name);

        if (
            declared === undefined || token.start < declared ||
            state.has(name) || isAfterDot(this.tokens, this.at) ||
            /* `for (var x, список)` задаёт x сам, `var x;` — нет. */
            (token.start === declared &&
                !isSymbolToken(this.tokens[this.at - 2], "("))
        ) {
            return state;
        }

        if (!isSymbolToken(this.tokens[this.at + 1], ".")) {
            return new Set(state).add(name);
        }

        /* Об одной переменной — одно сообщение. */
        if (!this.unset.some(known => wordOf(known) === name)) {
            this.unset.push(token);
        }

        return state;
    }

    protected join(
        left: ReadonlySet<string>,
        right: ReadonlySet<string>
    ): ReadonlySet<string> {
        return this.same(left, right) ? left : new Set([...left, ...right]);
    }

    protected same(
        left: ReadonlySet<string>,
        right: ReadonlySet<string>
    ): boolean {
        return left === right || left.size === right.size &&
            [...left].every(name => right.has(name));
    }

    /** Ошибка могла случиться после любого присваивания. */
    protected onError(): ReadonlySet<string> {
        return new Set(this.tokens
            .filter((token, at) => at < this.at &&
                token.start !== this.candidates.get(wordOf(token)))
            .map(wordOf)
            .filter(name => this.candidates.has(name)));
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
        const unset = this.unset.length;

        return () => {
            this.dead.length = dead;
            this.unset.length = unset;
        };
    }
}

function candidatesOf(
    module: IIndexedModule,
    { kind, node, tokens }: ICodeUnit
): Candidates {
    const found = new Map<string, number>();

    if (kind !== "macro") {
        return found;
    }

    const busy = new Set<string>();

    collectVariables(node, found, busy);
    busy.forEach(name => found.delete(name));

    if (found.size === 0) {
        return found;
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

    [...found.keys()]
        .filter(name => !used.has(name))
        .forEach(name => found.delete(name));

    return found;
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
