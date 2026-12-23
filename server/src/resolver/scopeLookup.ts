import { CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";

/**
 * Области видимости: цепочка от модуля к месту и объявления в ней.
 */

/** Фильтр «годится любой символ»: узнаётся по ссылке, поэтому он один. */
export const ACCEPT_ANY = (): boolean => true;

/**
 * Фильтр «только класс»: тоже один на весь модуль.
 *
 * Именно ссылка на функцию служит ключом кэша разрешения имён. Пока такой
 * фильтр создавался литералом внутри метода, каждый вызов давал новую ссылку,
 * новый ключ и новую запись: кэш только рос и не попадал ни разу.
 */
export const ACCEPT_CLASS = (symbol: RslSymbol): boolean =>
    symbol.kind === CompletionItemKind.Class;

/*
 * RslSymbol после построения syntax tree фактически неизменяем. Кэши WeakMap
 * не удерживают старые деревья после обновления документа.
 */
const objectChildrenCache = new WeakMap<RslSymbol, RslSymbol[]>();
const childrenByNameCache = new WeakMap<RslSymbol, Map<string, RslSymbol[]>>();

/**
 * Не виден ли символ области из вложенной в неё области.
 *
 * Параметр конструктора класса виден в теле класса, но не в методах:
 * интерпретатор на `class C(p) macro M() return p; end; end;` отвечает
 * «Неопределённый идентификатор p». В методе такое имя — поле класса,
 * переменная модуля или импорта, если они есть.
 */
export function isHiddenFromNestedScope(
    scope: RslSymbol,
    symbol: RslSymbol
): boolean {
    return scope.kind === CompletionItemKind.Class && symbol.isParameter;
}

/**
 * Ближайший класс изнутри цепочки областей.
 *
 * Цепочка идёт от модуля к внутренней области, поэтому «текущий класс» — это
 * последний класс в ней, а не первый. Раньше это выражалось тремя способами в
 * трёх местах, причём один из них брал внешний класс.
 */
export function innermostClass(chain: readonly RslSymbol[]): RslSymbol | undefined {
    for (let position = chain.length - 1; position >= 0; position--) {
        if (chain[position].kind === CompletionItemKind.Class) {
            return chain[position];
        }
    }

    return undefined;
}

export function getScopeChain(
    root: RslSymbol,
    offset: number
): RslSymbol[] {
    const result: RslSymbol[] = [root];
    let current = root;

    while (true) {
        const nested = findContainingObject(
            getObjectChildren(current),
            offset
        );

        if (!nested) {
            break;
        }

        result.push(nested);
        current = nested;
    }

    return result;
}

function getObjectChildren(scope: RslSymbol): RslSymbol[] {
    let result = objectChildrenCache.get(scope);

    if (!result) {
        result = scope.children
            .filter(child => child.isContainer)
            .sort((left, right) =>
                left.range.start - right.range.start
            );
        objectChildrenCache.set(scope, result);
    }

    return result;
}


function findContainingObject(
    objects: RslSymbol[],
    offset: number
): RslSymbol | undefined {
    let left = 0;
    let right = objects.length - 1;
    let candidate = -1;

    while (left <= right) {
        const middle = (left + right) >>> 1;

        if (objects[middle].range.start <= offset) {
            candidate = middle;
            left = middle + 1;
        } else {
            right = middle - 1;
        }
    }

    if (candidate < 0) {
        return undefined;
    }

    const symbol = objects[candidate];
    return offset <= symbol.range.end ? symbol : undefined;
}

/**
 * Объявления области, пересекающие диапазон: без просмотра остальных.
 *
 * Дети лежат по порядку текста. Раньше начала диапазона может начаться только
 * вложенная область, внутри которой он лежит: она одна.
 */
export function* childrenInRange(
    scope: RslSymbol,
    from: number,
    to: number
): IterableIterator<RslSymbol> {
    const { children } = scope;
    const around = findContainingObject(getObjectChildren(scope), from);
    let left = 0;
    let right = children.length;

    while (left < right) {
        const middle = (left + right) >>> 1;

        if (children[middle].selectionRange.start < from) {
            left = middle + 1;
        } else {
            right = middle;
        }
    }

    if (around && around.selectionRange.start < from) {
        yield around;
    }

    for (let at = left; at < children.length; at++) {
        if (children[at].range.start > to) {
            return;
        }

        yield children[at];
    }
}

export function getChildrenByName(scope: RslSymbol): Map<string, RslSymbol[]> {
    let result = childrenByNameCache.get(scope);

    if (!result) {
        result = new Map<string, RslSymbol[]>();

        for (const child of scope.children) {
            const name = normalizeIdentifier(child.name);
            let values = result.get(name);

            if (!values) {
                values = [];
                result.set(name, values);
            }

            values.push(child);
        }

        childrenByNameCache.set(scope, result);
    }

    return result;
}

/** То, что может стоять в позиции вызова: конструктор класса или процедура. */
export function isCallableSymbol(symbol: RslSymbol): boolean {
    return symbol.kind === CompletionItemKind.Class ||
        symbol.kind === CompletionItemKind.Function ||
        symbol.kind === CompletionItemKind.Method;
}

/**
 * Символы, тип которых имеет смысл выводить из присваивания.
 *
 * Только то, чему присваивают значение. У процедуры typeName — это тип
 * результата, и присваивание переменной с тем же именем к нему отношения не
 * имеет.
 */
export function isAssignableObject(symbol: RslSymbol): boolean {
    return symbol.kind === CompletionItemKind.Variable ||
        symbol.kind === CompletionItemKind.Field ||
        symbol.kind === CompletionItemKind.Property;
}

export function isVisibleAt(symbol: RslSymbol, offset: number): boolean {
    if (
        symbol.kind === CompletionItemKind.Variable ||
        symbol.kind === CompletionItemKind.Constant ||
        symbol.kind === CompletionItemKind.Property ||
        symbol.kind === CompletionItemKind.Field
    ) {
        return symbol.range.start <= offset;
    }

    return true;
}

export function selectBestVisibleCandidate(
    candidates: RslSymbol[],
    offset: number
): RslSymbol | undefined {
    let firstVisible: RslSymbol | undefined;
    let nearestPreceding: RslSymbol | undefined;

    for (const candidate of candidates) {
        if (!isVisibleAt(candidate, offset)) {
            continue;
        }

        if (!firstVisible) {
            firstVisible = candidate;
        }

        if (
            candidate.range.start <= offset &&
            (
                !nearestPreceding ||
                candidate.range.start > nearestPreceding.range.start
            )
        ) {
            nearestPreceding = candidate;
        }
    }

    return nearestPreceding || firstVisible;
}
