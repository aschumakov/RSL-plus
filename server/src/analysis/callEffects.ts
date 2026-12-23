import { CompletionItemKind } from "vscode-languageserver";

import { getDefaults } from "../defaults";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier
} from "../parsing/lexer";
import { getChildrenByName, getScopeChain } from "../resolver/scopeLookup";
import { isCallableKind } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { openBracketBefore } from "./codeUnits";
import { argumentPlaceOf, isCallAt } from "./flow/wordUse";
import { parameterEffectsByName } from "./parameterEffects";
import { RSL_RESERVED_WORDS } from "./procedureScope";
import { SQL_COMMANDS, SQL_RUNNERS } from "./sql/sqlCalls";

/**
 * Что может сделать место кода: выполнить процедуру, изменить переменную.
 *
 * Спрашивают действия, которые переносят, повторяют или удаляют код. Пока
 * каждое искало вызов само, все они не замечали вызова без скобок:
 * `ground = GetGround;`. Сомнение — это «может».
 */

/**
 * Вызовы, которые не меняют переданных им переменных.
 *
 * Процедура из другого файла сюда не входит: что она делает с параметром,
 * отсюда не видно.
 */
const PURE_CALLS = new Set([
    /* Строки, числа, даты: ответ зависит только от аргументов. */
    "string", "mkstr", "strlen", "substr", "strset", "strupr", "strlwr",
    "strsubst", "strbrk", "strisnumber", "index", "trim", "ltrim", "rtrim",
    "codefor", "numtostr", "monname", "int", "double", "money", "numeric",
    "decimal", "floor", "abs", "round", "pow", "min", "max", "mod",
    "makedouble", "makemoney", "checkbits", "date", "time", "dttm",
    "dateshift", "valtype", "zerovalue", "ifthenelse", "asize"
]);
const READING_CALLS = new Set([
    ...PURE_CALLS,
    /* Сообщения. */
    "print", "println", "message", "msgbox", "msgboxex", "confwin", "errbox",
    "trace", "runerror", "exit",
    /* SQL и коллекции. */
    ...SQL_RUNNERS, ...SQL_COMMANDS, "sqlparam", "loanssqlparam",
    "makearray", "rsdrecordset", "trsbdataset", "tarray", "existfile",
    "getenv"
]);
/** Методы, чьи аргументы — номер, имя поля или добавляемое значение. */
const READING_METHODS = new Set([
    "value", "execute", "addparam", "additem", "item", "field"
]);

export type IChangedArguments = (argument: number) => boolean;

const NOTHING: IChangedArguments = () => false;
const ANYTHING: IChangedArguments = () => true;

/** Какие аргументы может изменить вызов, открытый этой скобкой. */
export function changedArguments(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    open: number
): IChangedArguments {
    const callee = tokens[open - 1];

    if (callee?.kind !== "identifier") {
        /* `F(1)(a)` — вызов неизвестно чего; прочее — просто скобки. */
        return isSymbolToken(callee, ")") ? ANYTHING : NOTHING;
    }

    const name = normalizeIdentifier(callee.value);

    if (RSL_RESERVED_WORDS.has(name)) {
        return NOTHING;
    }

    const effects = parameterEffectsByName(module).get(name);
    const own: IChangedArguments = argument => effects !== undefined &&
        (effects.any || effects.positions.has(argument));

    if (isAfterDot(tokens, open - 1)) {
        /* Чей это метод, по имени не узнать. */
        return READING_METHODS.has(name) && !effects?.any &&
            !effects?.positions.size ? NOTHING : ANYTHING;
    }

    return effects?.procedure
        ? own
        : READING_CALLS.has(name) ? NOTHING : ANYTHING;
}

/** Те же вопросы о местах одного файла. */
export class RslCallEffects {
    private readonly tokens: readonly IRslToken[];
    private assigned: Set<string> | undefined;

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

    /** Может ли вызов вокруг изменить переменную, стоящую здесь целиком. */
    mayChange(at: number): boolean {
        const before = this.tokens[at - 1];
        const after = this.tokens[at + 1];

        if (
            !isSymbolToken(before, "(") && !isSymbolToken(before, ",") ||
            !isSymbolToken(after, ")") && !isSymbolToken(after, ",")
        ) {
            return false;
        }

        const open = openBracketBefore(this.tokens, at);

        return open > 0 && changedArguments(this.module, this.tokens, open)(
            argumentPlaceOf(this.tokens, at)?.position ?? 0
        );
    }

    /** Вызов, ответ которого зависит только от аргументов: `StrUpr(a)`. */
    isPureCall(at: number): boolean {
        return isSymbolToken(this.tokens[at + 1], "(") &&
            !isAfterDot(this.tokens, at) &&
            PURE_CALLS.has(normalizeIdentifier(this.tokens[at].value));
    }

    /**
     * Мог ли вызов с этой скобкой поменять что-нибудь снаружи.
     *
     * onlyVariables — важны только переменные файла: метод объекта, которого
     * в файле нет, до них не дотянется.
     */
    leavesTrace(open: number, onlyVariables = false): boolean {
        const callee = this.tokens[open - 1];

        if (callee?.kind !== "identifier") {
            return isSymbolToken(callee, ")");
        }

        const name = normalizeIdentifier(callee.value);

        if (isAfterDot(this.tokens, open - 1)) {
            return onlyVariables
                ? parameterEffectsByName(this.module).has(name)
                : !READING_METHODS.has(name);
        }

        return !RSL_RESERVED_WORDS.has(name) && !READING_CALLS.has(name);
    }

    private kindOf(token: IRslToken): CompletionItemKind | undefined {
        const name = normalizeIdentifier(token.value);
        const scopes = getScopeChain(this.module.symbolTree, token.start);

        for (let depth = scopes.length - 1; depth >= 0; depth--) {
            const own = getChildrenByName(scopes[depth]).get(name)?.[0];

            if (own) {
                return own.kind;
            }
        }

        return this.index?.findImportedSymbols(this.module.uri, name)[0]
            ?.symbol.kind ?? getDefaults().findSymbol(name)?.kind;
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
