/**
 * Что процедура отдаёт наружу: сводка её return без имён, которых в сводке
 * файла не будет.
 *
 * `Return Mk();`, а Mk — Private или стоит внутри той же процедуры. Другой
 * файл такого имени не найдёт, и тип результата был известен, только пока
 * файл открыт: F2 и поиск ссылок молча пропускали вызов. Поэтому вместо
 * закрытой процедуры в сводку идёт то, что возвращает она сама.
 */

import { CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
import { isCallableKind, type RslSymbol } from "../symbols/rslSymbol";

/** Macro, Class или сам файл — как место, где ищут имя из return. */
export interface IRslReturnScope<T> {
    readonly item: T;
    readonly name: string;
    readonly isClass: boolean;
    /** Есть в сводке файла: другой файл найдёт это по имени. */
    readonly isShown: boolean;
    /** Написанный тип результата; variant — не написан. */
    readonly returnType: string;
    readonly hints: readonly string[] | undefined;
    readonly parent?: IRslReturnScope<T>;
    /** Вложенная процедура или класс; имя в нижнем регистре. */
    child(name: string): IRslReturnScope<T> | undefined;
}

export interface IRslReturns<T> {
    hints: string[];
    /** Классы внутри Macro, объекты которых выходят наружу. */
    classes: Array<IRslReturnScope<T>>;
}

const CALL = "call:";

/** undefined — тип результата по return не узнать. */
export function rslReturnsOf<T>(
    scope: IRslReturnScope<T>,
    running: Set<IRslReturnScope<T>> = new Set()
): IRslReturns<T> | undefined {
    const own = scope.hints;

    if (!own || own.length === 0 || running.has(scope)) {
        return undefined;
    }

    const hints = new Map<string, string>();
    const classes = new Map<string, IRslReturnScope<T>>();

    running.add(scope);

    for (const hint of own) {
        const found = hint.startsWith(CALL)
            ? findUpwards(scope, normalizeIdentifier(hint.slice(CALL.length)))
            : undefined;
        const inner = !found || found.isShown
            ? { hints: [hint], classes: [] }
            : found.isClass
                ? { hints: [hint], classes: [found] }
                : normalizeIdentifier(found.returnType || "variant") !== "variant"
                    ? { hints: ["type:" + found.returnType], classes: [] }
                    : rslReturnsOf(found, running);

        if (!inner) {
            running.delete(scope);
            return undefined;
        }

        inner.hints.forEach(item => hints.set(normalizeIdentifier(item), item));

        for (const item of inner.classes) {
            const name = normalizeIdentifier(item.name);

            /* Два разных класса с одним именем: чей объект, не сказать. */
            if ((classes.get(name) ?? item) !== item) {
                running.delete(scope);
                return undefined;
            }

            classes.set(name, item);
        }
    }

    running.delete(scope);
    return { hints: [...hints.values()], classes: [...classes.values()] };
}

function findUpwards<T>(
    from: IRslReturnScope<T>,
    name: string
): IRslReturnScope<T> | undefined {
    for (let at: IRslReturnScope<T> | undefined = from; at; at = at.parent) {
        const found = at.child(name);

        if (found) {
            return found;
        }
    }

    return undefined;
}

/** То же по дереву символов: у открытого файла сводка ещё не раскрыта. */
export class RslSymbolReturns {
    private scopes?: ReadonlyMap<RslSymbol, SymbolScope>;

    constructor(private readonly root: RslSymbol) {}

    of(symbol: RslSymbol): IRslReturns<RslSymbol> | undefined {
        if (!isCallableKind(symbol.kind) || symbol.returnHints.length === 0) {
            return undefined;
        }

        this.scopes ??= new Map(allScopes(new SymbolScope(this.root))
            .map(scope => [scope.item, scope]));

        const scope = this.scopes.get(symbol);

        return scope && rslReturnsOf(scope);
    }
}

class SymbolScope implements IRslReturnScope<RslSymbol> {
    readonly children: readonly SymbolScope[];
    /** Из одноимённых — первый, как и в сводке по тексту. */
    private readonly byName = new Map<string, SymbolScope>();

    constructor(
        readonly item: RslSymbol,
        readonly parent?: SymbolScope
    ) {
        this.children = item.children
            .filter(child => isCallableKind(child.kind) || isClass(child))
            .map(child => new SymbolScope(child, this));

        for (const child of this.children) {
            const name = normalizeIdentifier(child.name);

            if (!this.byName.has(name)) {
                this.byName.set(name, child);
            }
        }
    }

    get name(): string {
        return this.item.name;
    }

    get isClass(): boolean {
        return isClass(this.item);
    }

    get isShown(): boolean {
        const { item, parent } = this;

        return !parent || parent.isShown && !isCallableKind(parent.item.kind) &&
            isRslShownOutside(item, parent.isClass);
    }

    get returnType(): string {
        return this.item.typeName;
    }

    get hints(): readonly string[] {
        return this.item.returnHints;
    }

    child(name: string): SymbolScope | undefined {
        return this.byName.get(name);
    }
}

function allScopes(scope: SymbolScope): SymbolScope[] {
    return [scope, ...scope.children.flatMap(allScopes)];
}

function isClass({ kind }: RslSymbol): boolean {
    return kind === CompletionItemKind.Class;
}

/**
 * Входит ли объявление в сводку файла. Кроме открытого в ней закрытые классы
 * — снаружи видны их объекты и наследники — и приватные члены: они доступны
 * наследнику из другого файла.
 */
export function isRslShownOutside(
    symbol: RslSymbol,
    isMember: boolean
): boolean {
    return !symbol.isPrivate || isClass(symbol) ||
        isMember && symbol.visibility === "private";
}
