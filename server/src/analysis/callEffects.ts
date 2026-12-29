import { CompletionItemKind } from "vscode-languageserver";

import { referenceParameterIndexes } from "../language/argumentList";
import { LITERAL_KEYWORDS } from "../language/rslLanguageReference";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier
} from "../parsing/lexer";
import { isCallableKind, type RslSymbol } from "../symbols/rslSymbol";
import type {
    IIndexedModule,
    IIndexedSymbol,
    WorkspaceIndex
} from "../workspaceIndex";
import { projectDeclaration, visibleDeclaration } from "./calledDeclaration";
import { openBracketBefore } from "./codeUnits";
import { argumentIndexOf, isCallAt } from "./flow/wordUse";
import {
    type IRslParameterEffects,
    parameterEffectsOf
} from "./parameterEffects";
import { RSL_RESERVED_WORDS } from "./procedureScope";
import { SQL_COMMANDS, SQL_RUNNERS } from "./sql/sqlRunnerBody";

/**
 * Что может сделать место кода: выполнить процедуру, изменить переменную.
 *
 * Спрашивают действия, которые переносят, повторяют или удаляют код. Пока
 * каждое искало вызов само, все они не замечали вызова без скобок:
 * `ground = GetGround;`. Сомнение — это «может».
 */

/*
 * Имя говорит о вызове только тогда, когда объявления с этим именем не видно:
 * своя процедура Trim или метод Execute, хотя бы и из подключённого файла,
 * вправе делать что угодно.
 */
export const PURE_CALLS: ReadonlySet<string> = new Set([
    /* Строки, числа, даты: ответ зависит только от аргументов. */
    "string", "mkstr", "strlen", "substr", "strset", "strupr", "strlwr",
    "strsubst", "strbrk", "strisnumber", "index", "trim", "ltrim", "rtrim",
    "codefor", "numtostr", "monname", "int", "double", "money", "numeric",
    "decimal", "floor", "abs", "round", "pow", "min", "max", "mod",
    "makedouble", "makemoney", "checkbits", "date", "time", "dttm",
    "dateshift", "valtype", "zerovalue", "ifthenelse", "asize"
]);
/** Из них остановят программу на неподходящем значении: `Int("абв")`. */
const FAILING_CALLS = new Set([
    "int", "double", "money", "numeric", "decimal", "makedouble", "makemoney",
    "mod", "pow", "date", "time", "dttm", "dateshift", "monname"
]);
/** Читают базу, файл или среду, создают объект — и следа не оставляют. */
const QUIET_CALLS = new Set([
    ...PURE_CALLS, ...SQL_COMMANDS, "sqlparam", "loanssqlparam", "makearray",
    "tarray", "existfile", "getenv"
]);
/** Своих аргументов не меняют, но их выполнение заметно: вывод, SQL, выход. */
const VISIBLE_CALLS = new Set([
    "print", "println", "message", "msgbox", "msgboxex", "confwin", "errbox",
    "trace", "runerror", "exit", ...SQL_RUNNERS, "rsdrecordset", "trsbdataset"
]);
const QUIET_METHODS = new Set(["value", "item", "field"]);
/** Методы, чьи аргументы — номер, имя поля или добавляемое значение. */
const READING_METHODS = new Set([
    ...QUIET_METHODS, "execute", "addparam", "additem"
]);

/** До чего дотягивается вызов, если не считать его аргументов. */
enum Reach {
    Nothing,
    /** Экран, база, файл: переменные программы целы. */
    World,
    /** Поля объектов. */
    Objects,
    /** Переменные файла и всего, что к нему подключено. */
    Variables
}

const LITERALS = new Set<string>(LITERAL_KEYWORDS);

type IChangedArguments = (argument: number) => boolean;

const NOTHING: IChangedArguments = () => false;
const ANYTHING: IChangedArguments = () => true;

/** Что меняет вычисление выражения. */
export interface IRslChanges {
    /** Переменные, переданные в изменяемый аргумент. */
    names: ReadonlySet<string>;
    /** Возможно, и переменные файла или поля объектов. */
    outside: boolean;
    /** Выполнение заметно: сообщение, запрос или изменение. */
    traced: boolean;
}

/** Те же вопросы о местах одного файла. */
export class RslCallEffects {
    private readonly tokens: readonly IRslToken[];
    private assigned: Set<string> | undefined;
    private closure: ReadonlySet<string> | undefined;
    private readonly shared = new Map<RslSymbol, ReadonlySet<string>>();

    constructor(
        private readonly module: IIndexedModule,
        /** Без него имена других файлов неизвестны — и считаются вызовом. */
        private readonly index?: WorkspaceIndex
    ) {
        this.tokens = module.syntax.tokens;
    }

    /** Может ли имя на этом месте выполнить процедуру, пусть и без скобок. */
    mayCall(at: number): boolean {
        const token = this.tokens[at];

        if (
            token?.kind !== "identifier" ||
            RSL_RESERVED_WORDS.has(normalizeIdentifier(token.value))
        ) {
            return false;
        }

        if (isCallAt(this.tokens, at)) {
            return true;
        }

        if (
            isAfterDot(this.tokens, at) ||
            isSymbolToken(this.tokens[at + 1], "=") ||
            /* `@Name` — сама процедура, а не её вызов. */
            isSymbolToken(this.tokens[at - 1], "@")
        ) {
            return false;
        }

        const kind = this.kindOf(token);

        return kind === undefined
            ? !this.isAssigned(token)
            : isCallableKind(kind) || kind === CompletionItemKind.Class;
    }

    /**
     * Может ли вызов вокруг изменить переменную или поле, стоящие здесь
     * целиком — пусть и в лишних скобках: `Fill((a))`.
     */
    mayChange(first: number, last = first): boolean {
        const at = this.withoutBrackets(first, last);
        const before = this.tokens[at.first - 1];
        const after = this.tokens[at.last + 1];

        if (
            !isSymbolToken(before, "(") && !isSymbolToken(before, ",") ||
            !isSymbolToken(after, ")") && !isSymbolToken(after, ",")
        ) {
            return false;
        }

        const open = openBracketBefore(this.tokens, at.first);

        return open > 0 && this.changedArguments(open)(
            argumentIndexOf(this.tokens, open, at.first)
        );
    }

    /** Какие аргументы может изменить вызов, открытый этой скобкой. */
    private changedArguments(open: number): IChangedArguments {
        const callee = this.tokens[open - 1];

        if (callee?.kind !== "identifier") {
            /* `F(1)(a)` — вызов неизвестно чего; прочее — просто скобки. */
            return isSymbolToken(callee, ")") ? ANYTHING : NOTHING;
        }

        const name = normalizeIdentifier(callee.value);

        if (RSL_RESERVED_WORDS.has(name)) {
            return NOTHING;
        }

        if (isAfterDot(this.tokens, open - 1)) {
            const own = this.effects.methods.get(name);

            /* Чей это метод, по имени не узнать. */
            return READING_METHODS.has(name) && !own?.any &&
                !own?.positions.size && this.importedMethods(name).length === 0
                ? NOTHING : ANYTHING;
        }

        const found = this.declared(open - 1);

        if (!found) {
            return QUIET_CALLS.has(name) || VISIBLE_CALLS.has(name)
                ? NOTHING : ANYTHING;
        }

        const own = this.effectsOf(found);

        /* Что с параметром делает процедура другого файла, отсюда не видно. */
        return own
            ? argument => own.any || own.positions.has(argument)
            : ANYTHING;
    }

    /** Границы вместе со скобками вокруг, если это не скобки вызова. */
    private withoutBrackets(
        first: number,
        last: number
    ): { first: number; last: number } {
        const callee = this.tokens[first - 2];

        return isSymbolToken(this.tokens[first - 1], "(") &&
            isSymbolToken(this.tokens[last + 1], ")") &&
            (isSymbolToken(callee, "(") || isSymbolToken(callee, ","))
            ? this.withoutBrackets(first - 1, last + 1)
            : { first, last };
    }

    /**
     * Меняет ли вызов этот аргумент наверняка: процедура файла с SetParm или
     * параметр по ссылке, хотя бы и в другом файле.
     */
    changesForSure(place: number): boolean {
        const at = this.withoutBrackets(place, place).first;
        const called = openBracketBefore(this.tokens, at) - 1;
        const callee = this.tokens[called];

        if (!this.mayChange(place) || callee?.kind !== "identifier") {
            return false;
        }

        const position = argumentIndexOf(this.tokens, called + 1, at);
        const name = normalizeIdentifier(callee.value);

        const declared = isAfterDot(this.tokens, called)
            ? undefined : this.declared(called);
        const own = declared
            ? this.effectsOf(declared)
            : isAfterDot(this.tokens, called)
                ? this.effects.methods.get(name)
                : undefined;

        return own?.any || own?.positions.has(position) ||
            (declared
                ? [declared.symbol]
                : isAfterDot(this.tokens, called)
                    ? this.importedMethods(name)
                    : []
            ).some(({ parameterText }) =>
                referenceParameterIndexes(parameterText).has(position));
    }

    /**
     * Место, в которое можно записать: переменная, поле, элемент массива.
     *
     * Массив в RSL индексируют и круглыми скобками, поэтому `list(1)`
     * отличает от вызова только объявление.
     */
    isPlace(first: number, last: number): boolean {
        const token = this.tokens[last];

        if (isSymbolToken(this.tokens[first], "(") && last > first + 1) {
            return this.isPlace(first + 1, last - 1);
        }

        if (isSymbolToken(token, ")")) {
            return isSymbolToken(this.tokens[first + 1], "(") &&
                this.isVariable(this.tokens[first]);
        }

        return isSymbolToken(token, "]") || token.kind === "identifier" && (
            isAfterDot(this.tokens, last) || this.isVariable(token)
        );
    }

    /** Вызов, ответ которого зависит только от аргументов: `StrUpr(a)`. */
    isPureCall(at: number): boolean {
        const name = normalizeIdentifier(this.tokens[at].value);

        return isSymbolToken(this.tokens[at + 1], "(") &&
            !isAfterDot(this.tokens, at) && PURE_CALLS.has(name) &&
            !this.declared(at);
    }

    /**
     * Может ли вычисление этих токенов остановить программу: деление,
     * элемент массива, член пустого объекта, преобразование, чужой вызов.
     *
     * Такое значение нельзя считать ни раньше, ни позже, ни при другом
     * условии: `Var x = 100 / b; Post(); Return x;` при `b = 0` до Post не
     * доходит. Несовпадение типов в `a + b` сюда не входит: оно не зависит
     * от данных, и с ним запретить пришлось бы любой перенос.
     */
    mayFail(first: number, last: number): boolean {
        for (let at = first; at <= last; at++) {
            const token = this.tokens[at];

            if (
                isSymbolToken(token, "[") || isSymbolToken(token, ".") ||
                (isSymbolToken(token, "/") || isSymbolToken(token, "%")) &&
                    !isNonZeroNumber(this.tokens[at + 1]) ||
                this.mayCall(at) && (!this.isPureCall(at) ||
                    FAILING_CALLS.has(normalizeIdentifier(token.value)))
            ) {
                return true;
            }
        }

        return false;
    }

    /**
     * Заметит ли кто-нибудь, что это имя выполнилось раньше или позже.
     *
     * onlyVariables — важны только переменные файла: метод объекта, которого
     * не видно, до них не дотянется, а сообщение и запрос их не меняют.
     */
    leavesTrace(at: number, onlyVariables = false): boolean {
        return this.reachOf(at) >=
            (onlyVariables ? Reach.Variables : Reach.World);
    }

    private reachOf(at: number): Reach {
        const callee = this.tokens[at];

        if (isSymbolToken(callee, ")") && isSymbolToken(this.tokens[at + 1], "(")) {
            return Reach.Variables;
        }

        if (!this.mayCall(at)) {
            return Reach.Nothing;
        }

        const name = normalizeIdentifier(callee.value);

        if (isAfterDot(this.tokens, at)) {
            return this.effects.methods.has(name) ||
                this.importedMethods(name).length > 0
                ? Reach.Variables
                : QUIET_METHODS.has(name) ? Reach.Nothing : Reach.Objects;
        }

        if (this.declared(at)) {
            return Reach.Variables;
        }

        return QUIET_CALLS.has(name)
            ? Reach.Nothing
            : VISIBLE_CALLS.has(name) ? Reach.World : Reach.Variables;
    }

    /** Что вычисление этих токенов может поменять. */
    changesOf(first: number, last: number): IRslChanges {
        const names = new Set<string>();
        let reach = Reach.Nothing;

        for (let at = first; at <= last; at++) {
            const token = this.tokens[at];

            if (token.kind === "identifier" && this.mayChange(at)) {
                names.add(normalizeIdentifier(token.value));
            }

            reach = Math.max(reach, this.reachOf(at));
        }

        return {
            names,
            outside: reach >= Reach.Objects,
            traced: reach >= Reach.World || names.size > 0
        };
    }

    /**
     * Меняет ли имя только эта процедура: её переменная, параметр, константа.
     *
     * Параметр, связанный с переменной вызывающего, меняют и под чужим
     * именем: через второй такой параметр — `Test(p, p)` — или через саму
     * переменную, если она общая.
     */
    isLocal(procedure: RslSymbol, name: string): boolean {
        const has = (symbol: RslSymbol): boolean =>
            normalizeIdentifier(symbol.name) === name;

        return LITERALS.has(name) ||
            this.module.symbolTree.children.some(symbol =>
                symbol.kind === CompletionItemKind.Constant && has(symbol)) ||
            (procedure.children.some(has) &&
                !this.isShared(procedure, name) &&
                /* Вложенная процедура видит и меняет переменные внешней. */
                !procedure.children.some(symbol => symbol.isContainer));
    }

    /** Параметр по ссылке или тот, в который пишет SetParm. */
    isShared(procedure: RslSymbol, name: string): boolean {
        let names = this.shared.get(procedure);

        if (!names) {
            const effects = this.effects.byStart.get(procedure.range.start);

            names = new Set(procedure.children
                .filter(symbol => symbol.isParameter)
                .filter((_symbol, at) =>
                    effects?.any || effects?.positions.has(at))
                .map(symbol => normalizeIdentifier(symbol.name)));
            this.shared.set(procedure, names);
        }

        return names.has(name);
    }

    /** Могут ли два разных имени значить одну переменную. */
    mayBeSame(procedure: RslSymbol, left: string, right: string): boolean {
        return left !== right &&
            (this.isShared(procedure, left) || this.isShared(procedure, right)) &&
            !this.isLocal(procedure, left) && !this.isLocal(procedure, right);
    }

    /** Объявление проекта за именем без точки; встроенное — undefined. */
    private declared(at: number): IIndexedSymbol | undefined {
        const { value, start } = this.tokens[at];

        return projectDeclaration(this.module, value, start, this.index);
    }

    /** Что меняет процедура этого файла. */
    private effectsOf(
        { uri, symbol }: IIndexedSymbol
    ): IRslParameterEffects | undefined {
        return uri === this.module.uri
            ? this.effects.byStart.get(symbol.range.start)
            : undefined;
    }

    private get effects(): ReturnType<typeof parameterEffectsOf> {
        return parameterEffectsOf(this.module);
    }

    /** Методы подключённых классов с этим именем: чей вызван, не узнать. */
    private importedMethods(name: string): RslSymbol[] {
        const { index, module: { uri } } = this;
        const found = index?.catalog.findByName(name)
            .filter(item => item.container && item.uri !== uri &&
                isCallableKind(item.kind)) || [];

        if (!index || found.length === 0) {
            return [];
        }

        this.closure ||= new Set(
            index.getImportedModules(uri).map(item => item.uri)
        );

        return found.filter(item => this.closure?.has(item.uri))
            .map(item => index.resolveSymbolRef(item))
            .filter(symbol => symbol !== undefined);
    }

    private isVariable(token: IRslToken): boolean {
        const kind = this.kindOf(token);

        return kind === undefined
            ? this.isAssigned(token)
            : kind !== CompletionItemKind.Constant &&
                kind !== CompletionItemKind.Class && !isCallableKind(kind);
    }

    private kindOf(token: IRslToken): CompletionItemKind | undefined {
        return visibleDeclaration(
            this.module, token.value, token.start, this.index
        )?.symbol.kind;
    }

    /** Имени присваивают, хоть и не объявляли: это переменная. */
    private isAssigned(token: IRslToken): boolean {
        this.assigned ||= new Set(this.tokens
            .filter((item, at) => item.kind === "identifier" &&
                isSymbolToken(this.tokens[at + 1], "=") &&
                !isAfterDot(this.tokens, at))
            .map(item => normalizeIdentifier(item.value)));

        return this.assigned.has(normalizeIdentifier(token.value));
    }
}

function isNonZeroNumber(token: IRslToken | undefined): boolean {
    return token?.kind === "number" && Number.parseFloat(token.raw) > 0;
}
