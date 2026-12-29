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
import { showsText } from "../shownText";

export interface ISqlTextUses {
    /**
     * Значение переменной увидит только пользователь либо никто.
     *
     * name — имя на любом месте, где его присваивают или читают.
     */
    isOnlyShown(name: IRslToken): boolean;
    /** Текст показывают прямо здесь: `MsgBox(Trim("select …"))`. */
    isShownAt(text: IRslToken): boolean;
}

interface IVariable {
    /** Отдают в MsgBox и подобные. */
    isShown: boolean;
    /** Отдают туда, где текст могут и выполнить. */
    isUsed: boolean;
    /** Прочесть её вправе и тот, кого здесь не видно. */
    isShared: boolean;
    /** Во что её переписали: `head` в `sql = head + "…"`. */
    copies: Set<IVariable>;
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

const usesByTokens = new WeakMap<readonly IRslToken[], ISqlTextUses>();

/** Один разбор на версию файла; файл читается, только когда спросят. */
export function sqlTextUsesOf(tokens: readonly IRslToken[]): ISqlTextUses {
    let uses = usesByTokens.get(tokens);

    if (!uses) {
        uses = new TextUses(tokens);
        usesByTokens.set(tokens, uses);
    }

    return uses;
}

class TextUses implements ISqlTextUses {
    private scopes: IScope[] | undefined;
    /** Процедуры и классы файла. */
    private readonly own = new Set<string>();
    /** Имена на месте объявления: здесь их не читают. */
    private readonly declared = new Set<number>();
    /** Скобка параметров → её пара. */
    private readonly parameters = new Map<number, number>();

    constructor(private readonly tokens: readonly IRslToken[]) {}

    isOnlyShown(name: IRslToken): boolean {
        const at = this.placeOf(name);
        const variable = this.variableAt(at, wordOf(name));

        return variable !== undefined && !mayRun(variable, new Set());
    }

    isShownAt(text: IRslToken): boolean {
        this.read();

        for (
            let open = openBracketBefore(this.tokens, this.placeOf(text));
            open >= 0;
            open = openBracketBefore(this.tokens, open)
        ) {
            const role = this.roleOf(open - 1);

            if (role !== "same") {
                return role === "show";
            }
        }

        return false;
    }

    private placeOf(token: IRslToken): number {
        return lowerBoundTokenIndex(this.tokens, token.start);
    }

    private variableAt(at: number, name: string): IVariable | undefined {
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
    private read(): readonly IScope[] {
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
            scope.names.set(name, {
                isShown: false,
                isUsed: this.keyword(scope.from) === "class",
                isShared,
                copies: new Set()
            });
        }
    }

    private readUses(scopes: readonly IScope[]): void {
        const { tokens } = this;
        const calls: { close: number; role: Role }[] = [];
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
                calls.push({
                    close: matchingParenIndex(tokens, at + 1),
                    role: this.roleOf(at)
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

            const role = roleAmong(calls);

            if (role === "show") {
                variable.isShown = true;
            } else if (role === "use" || role === "same" && !target) {
                variable.isUsed = true;
            } else if (role === "same" && target && target !== variable) {
                /* `sql = sql + …` текст никуда не отдаёт. */
                variable.copies.add(target);
            }
        }
    }

    /** Что вызов с этим именем делает со своим аргументом. */
    private roleOf(at: number): Role {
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
                : showsText(name, this.own.has(name)) ? "show" : "use";
    }

    /** Слово, если это не имя члена: `rs.End` блока не закрывает. */
    private keyword(at: number): string {
        return isAfterDot(this.tokens, at) ? "" : wordOf(this.tokens[at]);
    }
}

/** same — вернёт его дальше; look — только проверит. */
type Role = "show" | "use" | "look" | "same";

function roleAmong(calls: readonly { role: Role }[]): Role {
    for (let at = calls.length - 1; at >= 0; at--) {
        if (calls[at].role !== "same") {
            return calls[at].role;
        }
    }

    return "same";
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

/** Дойдёт ли значение туда, где его выполнят. */
function mayRun(variable: IVariable, seen: Set<IVariable>): boolean {
    if (seen.has(variable)) {
        return false;
    }

    seen.add(variable);

    return variable.isUsed ||
        /* Здесь её не читают — значит, она для кого-то ещё. */
        variable.isShared && !variable.isShown && variable.copies.size === 0 ||
        [...variable.copies].some(copy => mayRun(copy, seen));
}
