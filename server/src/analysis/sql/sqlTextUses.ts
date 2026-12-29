/**
 * Куда уходит собранный текст: на экран или, может быть, в базу.
 *
 * Один ответ на все проверки SQL. Пока слипшиеся слова и вклеенные значения
 * судили об этом порознь, исправленное в одной проверке оставалось в другой.
 *
 * Переменная — это объявление, а не имя: `sql` файла и `sql` процедуры
 * разные, и чтение одной ничего не говорит о другой.
 */

import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { openBracketBefore, wordOf } from "../codeUnits";
import { PURE_CALLS } from "../pureCalls";
import { SHOWS_TEXT, soundsLikeShowing } from "../shownText";
import type { RslSqlRunner } from "./sqlNames";

export interface ISqlTextUses {
    /** Ответы верны, что бы ни лежало в подключённых файлах. */
    readonly isAlone: boolean;
    /**
     * Значение переменной увидит только пользователь либо никто.
     *
     * name — имя на любом месте, где его присваивают или читают.
     */
    isOnlyShown(name: IRslToken): boolean;
    /** Текст показывают прямо здесь: `MsgBox(Trim("select …"))`. */
    isShownAt(text: IRslToken): boolean;
    /** Процедура, чьё имя стоит на этом месте, текст только показывает. */
    isShowingCall(name: number): boolean;
}

/** Что делает с текстом процедура, которая лишь названа как протокол. */
type RunnerAt = (name: IRslToken) => RslSqlRunner | undefined;

interface IVariable {
    /** Отдают в MsgBox и подобные. */
    isShown: boolean;
    /** Отдают туда, где текст могут и выполнить. */
    isUsed: boolean;
    /** Прочесть её вправе и тот, кого здесь не видно. */
    isShared: boolean;
    /** Её переписали в другую: `head` в `sql = head + "…"`. */
    isCopied: boolean;
    /** Из чего собрали её саму. */
    sources: Set<IVariable>;
}

interface IScope {
    /** Токены от слова Macro или Class до END. */
    from: number;
    to: number;
    parent?: IScope;
    names: Map<string, IVariable>;
}

export const BLOCK_OPENERS: ReadonlySet<string> = new Set([
    "if", "while", "for", "with", "macro", "class"
]);
export const DECLARATION_WORDS: ReadonlySet<string> = new Set([
    "var", "const", "private", "local", "public"
]);
/** В их скобках значение только проверяют. */
const CONDITIONS = new Set(["if", "elif", "while"]);
/** Скобка после них — часть выражения. */
const OPERATORS = new Set(["and", "or", "not"]);
/** Здесь прежний оператор кончился, даже если забыли «;». */
const STATEMENTS = new Set([
    ...BLOCK_OPENERS, "end", "else", "elif", "onerror", "return"
]);

const variablesByTokens = new WeakMap<readonly IRslToken[], Variables>();

/** Один разбор на версию файла; файл читается, только когда спросят. */
export function sqlTextUsesOf(
    tokens: readonly IRslToken[],
    runnerAt: RunnerAt
): ISqlTextUses {
    let variables = variablesByTokens.get(tokens);

    if (!variables) {
        variables = new Variables(tokens);
        variablesByTokens.set(tokens, variables);
    }

    return new TextUses(tokens, variables, runnerAt);
}

/** Ответы: к прочитанному в файле добавлено, что делают чужие процедуры. */
class TextUses implements ISqlTextUses {
    private readonly showing = new Map<number, boolean>();
    /** Переменные, чей текст может дойти до базы. */
    private running: ReadonlySet<IVariable> | undefined;

    constructor(
        private readonly tokens: readonly IRslToken[],
        private readonly variables: Variables,
        private readonly runnerAt: RunnerAt
    ) {}

    get isAlone(): boolean {
        this.variables.read();

        return !this.variables.hasAsked;
    }

    isOnlyShown(name: IRslToken): boolean {
        const variable = this.variables.at(this.placeOf(name), wordOf(name));

        this.running ||= this.findRunning();

        return variable !== undefined && !this.running.has(variable);
    }

    isShownAt(text: IRslToken): boolean {
        this.variables.read();

        for (
            let open = openBracketBefore(this.tokens, this.placeOf(text));
            open >= 0;
            open = openBracketBefore(this.tokens, open)
        ) {
            const role = this.variables.roleOf(open - 1);

            if (role !== "same") {
                return role === "show" ||
                    role === "ask" && this.isShowingCall(open - 1);
            }
        }

        return false;
    }

    isShowingCall(name: number): boolean {
        this.variables.read();

        const role = this.variables.roleOf(name);

        if (role !== "ask") {
            return role === "show";
        }

        let isShowing = this.showing.get(name);

        if (isShowing === undefined) {
            isShowing = this.runnerAt(this.tokens[name]) === undefined;
            this.showing.set(name, isShowing);
        }

        return isShowing;
    }

    private placeOf(token: IRslToken): number {
        return lowerBoundTokenIndex(this.tokens, token.start);
    }

    /**
     * От тех, кого читают, — назад, к тем, из кого их собрали.
     *
     * Каждая переписанная переменная проходится один раз: иначе длинная
     * цепочка `b = a; c = b; …` стоила бы квадрата, а рекурсия — стека.
     */
    private findRunning(): ReadonlySet<IVariable> {
        const { asked } = this.variables;
        const shown = new Set<IVariable>();
        const running = new Set<IVariable>();

        for (const { variable, call } of asked) {
            (this.isShowingCall(call) ? shown : running).add(variable);
        }

        for (const variable of this.variables.all) {
            if (variable.isUsed ||
                /* Здесь её не читают — значит, она для кого-то ещё. */
                variable.isShared && !variable.isCopied &&
                    !variable.isShown && !shown.has(variable)) {
                running.add(variable);
            }
        }

        /* Добавленное по ходу обхода Set обойдёт тоже. */
        for (const variable of running) {
            variable.sources.forEach(source => running.add(source));
        }

        return running;
    }
}

/** Переменные файла и то, куда их значения отдают в нём самом. */
class Variables {
    readonly all: IVariable[] = [];
    /** Отданные процедурам, о которых говорит только имя. */
    readonly asked: { variable: IVariable; call: number }[] = [];
    /** Такие процедуры в файле зовут, хотя бы и не с переменной. */
    hasAsked = false;
    private scopes: IScope[] | undefined;
    /** Процедуры и классы файла. */
    private readonly own = new Set<string>();
    /** Имена на месте объявления: здесь их не читают. */
    private readonly declared = new Set<number>();
    /** Скобка параметров → её пара. */
    private readonly parameters = new Map<number, number>();

    constructor(private readonly tokens: readonly IRslToken[]) {}

    at(at: number, name: string): IVariable | undefined {
        let scope: IScope | undefined;

        for (const item of this.read()) {
            if (item.from > at) {
                break;
            }

            if (at <= item.to) {
                scope = item;
            }
        }

        return resolve(scope, name);
    }

    /** Области по порядку: последняя подходящая — самая внутренняя. */
    read(): readonly IScope[] {
        if (!this.scopes) {
            this.scopes = this.readScopes();
            this.readUses(this.scopes);
        }

        return this.scopes;
    }

    private readScopes(): IScope[] {
        const { tokens } = this;
        const file: IScope = { from: 0, to: tokens.length, names: new Map() };
        const scopes = [file];
        const open: (IScope | undefined)[] = [];
        let scope = file;
        let depth = 0;
        /** Глубина скобок, на которой идёт объявление; -1 — его нет. */
        let declaring = -1;

        for (let at = 0; at < tokens.length; at++) {
            const token = tokens[at];

            if (token.kind === "symbol") {
                if (token.raw === "(") {
                    depth++;
                } else if (token.raw === ")") {
                    /* `for (var i, 0, n)`: n здесь читают. */
                    declaring = --depth < declaring ? -1 : declaring;
                } else if (token.raw === ";") {
                    depth = 0;
                    declaring = -1;
                } else if (token.raw === "," && declaring === depth) {
                    this.declare(scope, at + 1, scope === file);
                }

                continue;
            }

            const word = this.keyword(at);

            if (STATEMENTS.has(word)) {
                depth = 0;
                declaring = -1;
            }

            if (word === "macro" || word === "class") {
                const name = word === "class" && isSymbolToken(tokens[at + 1], "(")
                    ? matchingParenIndex(tokens, at + 1) + 1 : at + 1;
                const inner: IScope = {
                    from: at, to: tokens.length, parent: scope, names: new Map()
                };

                this.own.add(wordOf(tokens[name]));
                this.declared.add(name);
                scopes.push(inner);
                open.push(scope);
                scope = inner;
                at = this.readParameters(inner, name);
            } else if (BLOCK_OPENERS.has(word)) {
                open.push(undefined);
            } else if (word === "end" && open.length > 0) {
                const outer = open.pop();

                if (outer) {
                    scope.to = at;
                    scope = outer;
                }
            } else if (
                DECLARATION_WORDS.has(word) &&
                !DECLARATION_WORDS.has(this.keyword(at + 1)) &&
                !BLOCK_OPENERS.has(this.keyword(at + 1))
            ) {
                /* Поле класса видно и снаружи. */
                this.declare(scope, at + 1, scope === file ||
                    this.keyword(scope.from) === "class");
                declaring = wordOf(tokens[at - 2]) === "for" ? -1 : depth;
            }
        }

        return scopes;
    }

    /** Вернуть место, с которого идёт тело. */
    private readParameters(scope: IScope, name: number): number {
        const { tokens } = this;
        const open = name + 1;
        const close = isSymbolToken(tokens[open], "(")
            ? matchingParenIndex(tokens, open) : -1;

        if (close < 0) {
            return name;
        }

        for (let at = open; at < close; at++) {
            if (at === open || isSymbolToken(tokens[at], ",")) {
                this.declare(scope, at + 1, true);
            }

            /* `text: @String`: собранное достанется вызвавшему. */
            if (isSymbolToken(tokens[at], "@")) {
                const variable = scope.names.get(wordOf(
                    tokens[isSymbolToken(tokens[at - 1], ":") ? at - 2 : at + 1]
                ));

                if (variable) {
                    variable.isUsed = true;
                }
            }
        }

        this.parameters.set(open, close);

        return close;
    }

    private declare(scope: IScope, at: number, isShared: boolean): void {
        const place = isSymbolToken(this.tokens[at], "@") ? at + 1 : at;
        const name = wordOf(this.tokens[place]);

        if (!name) {
            return;
        }

        this.declared.add(place);

        if (!scope.names.has(name)) {
            const variable: IVariable = {
                isShown: false,
                isUsed: this.keyword(scope.from) === "class",
                isShared,
                isCopied: false,
                sources: new Set()
            };

            this.all.push(variable);
            scope.names.set(name, variable);
        }
    }

    private readUses(scopes: readonly IScope[]): void {
        const { tokens } = this;
        const calls: ICall[] = [];
        let nextScope = 1;
        let scope = scopes[0];
        /** Чему присваивают в этом операторе; null — чему-то неизвестному. */
        let target: IVariable | null | undefined;

        for (let at = 0; at < tokens.length; at++) {
            while (scope.parent && scope.to < at) {
                scope = scope.parent;
            }

            if (scopes[nextScope]?.from === at) {
                scope = scopes[nextScope++];
            }

            while (calls.length > 0 && calls[calls.length - 1].close < at) {
                calls.pop();
            }

            const token = tokens[at];

            if (token.kind === "symbol") {
                if (token.raw === ";") {
                    target = undefined;
                } else if (token.raw === "(") {
                    /* Значения по умолчанию в параметрах текста не несут. */
                    at = this.parameters.get(at) ?? at;
                }

                continue;
            }

            const name = wordOf(token);

            if (!name) {
                continue;
            }

            if (STATEMENTS.has(this.keyword(at))) {
                target = undefined;
            }

            if (isSymbolToken(tokens[at + 1], "(") && !this.declared.has(at)) {
                const role = this.roleOf(at);

                this.hasAsked ||= role === "ask";
                calls.push({
                    at, close: matchingParenIndex(tokens, at + 1), role
                });
            }

            if (isAfterDot(tokens, at)) {
                continue;
            }

            const variable = resolve(scope, name);

            if (
                this.declared.has(at) ||
                calls.length === 0 && isSymbolToken(tokens[at + 1], "=")
            ) {
                target = variable ?? null;
                continue;
            }

            if (!variable) {
                continue;
            }

            const { role, at: call } = receiverAmong(calls);

            if (role === "show") {
                variable.isShown = true;
            } else if (role === "ask") {
                this.asked.push({ variable, call });
            } else if (role === "use" || role === "same" && !target) {
                variable.isUsed = true;
            } else if (role === "same" && target && target !== variable) {
                /* `sql = sql + …` текст никуда не отдаёт. */
                variable.isCopied = true;
                target.sources.add(variable);
            }
        }
    }

    /** Что вызов с этим именем делает со своим аргументом. */
    roleOf(at: number): Role {
        const name = wordOf(this.tokens[at]);

        /* `("a" + b)` — просто скобки. */
        if (!name) {
            return "same";
        }

        if (isAfterDot(this.tokens, at)) {
            return "use";
        }

        return OPERATORS.has(name) ||
            PURE_CALLS.has(name) && !this.own.has(name)
            ? "same"
            : CONDITIONS.has(name)
                ? "look"
                : SHOWS_TEXT.has(name) && !this.own.has(name)
                    ? "show"
                    : soundsLikeShowing(name) ? "ask" : "use";
    }

    /** Слово, если это не имя члена: `rs.End` блока не закрывает. */
    private keyword(at: number): string {
        return isAfterDot(this.tokens, at) ? "" : wordOf(this.tokens[at]);
    }
}

/**
 * same — вернёт его дальше; look — только проверит; ask — по имени похоже, что
 * покажет, но спросить надо само объявление.
 */
type Role = "show" | "use" | "look" | "same" | "ask";

interface ICall {
    /** Место имени. */
    at: number;
    close: number;
    role: Role;
}

/** Кому достанется значение, пройдя через `Trim` и просто скобки. */
function receiverAmong(calls: readonly ICall[]): Pick<ICall, "at" | "role"> {
    for (let at = calls.length - 1; at >= 0; at--) {
        if (calls[at].role !== "same") {
            return calls[at];
        }
    }

    return { at: -1, role: "same" };
}

function resolve(
    from: IScope | undefined,
    name: string
): IVariable | undefined {
    for (let scope = from; scope; scope = scope.parent) {
        const variable = scope.names.get(name);

        if (variable) {
            return variable;
        }
    }

    return undefined;
}
