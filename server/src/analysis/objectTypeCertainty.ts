/**
 * Наверняка ли в переменной лежит объект выведенного класса.
 *
 * Подсказке хватает вероятного типа. Сказать «нет такого члена» можно, только
 * если объект другого класса сюда попасть не мог: ни с прошлого круга цикла,
 * ни из вызванной процедуры, ни через другую ссылку на тот же объект.
 */

import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import { isRslOtherBranch, rslLoopAround } from "../resolver/codePlaces";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";
import { visibleDeclaration } from "./calledDeclaration";
import { RslCallEffects } from "./callEffects";
import { collectUnitNodes } from "./codeUnits";

/** Запускают процедуру, имя которой бывает известно только при работе. */
const CALL_BY_NAME = new Set([
    "execmacro", "execmacro2", "execmacrofile", "r2m", "callr2m"
]);

export function isRslObjectTypeCertain(
    module: IIndexedModule, resolver: RslScopeResolver, receiver: IRslToken
): boolean {
    const values = resolver.assignedValuesAt(module, receiver);

    if (!values) {
        return true;
    }

    const { from, ofClass, others, place } = values;
    const start = from ?? Math.max(place.owner.start, 0);
    const loop = rslLoopAround(place, start);
    const isPassed = (offset: number): boolean =>
        offset > start && offset < receiver.start ||
        loop !== undefined && loop.start <= offset && offset < loop.end;
    const passed = tokensWhere(module, isPassed);
    const effects = new RslCallEffects(module, resolver.workspaceIndex);
    const name = normalizeIdentifier(receiver.value);

    /* `Fill(x)`: процедура кладёт в переменную своё. */
    if (passed.some(at =>
        normalizeIdentifier(module.syntax.tokens[at].value) === name &&
        effects.changesForSure(at))) {
        return false;
    }

    /* Своего присваивания выше нет: дойти могло любое. */
    if (from === undefined) {
        return others.length === 0 && !isDerivedElsewhere(
            module, resolver, ofClass
        );
    }

    if (others.some(item => item.place.owner === place.owner &&
        isPassed(item.offset) && (loop && item.offset >= loop.start ||
            !isRslOtherBranch(item.place, receiver.start)))) {
        return false;
    }

    return !mayRun(module, resolver, effects, passed, new Set(others
        .map(item => item.place.owner)
        .filter(owner => owner !== place.owner)));
}

/** Есть ли в других файлах наследник: он кладёт в поле что захочет. */
function isDerivedElsewhere(
    { uri }: IIndexedModule, resolver: RslScopeResolver, ofClass?: string
): boolean {
    const { catalog } = resolver.workspaceIndex;
    const names = new Set(
        ofClass === undefined ? [] : [normalizeIdentifier(ofClass)]
    );

    for (const name of names) {
        for (const derived of catalog.implementationsOf(name)) {
            if (derived.uri !== uri) {
                return true;
            }

            names.add(normalizeIdentifier(derived.name));
        }
    }

    return false;
}

/** Номера слов в этих местах файла. */
function tokensWhere(
    { syntax: { tokens } }: IIndexedModule,
    isWanted: (offset: number) => boolean
): number[] {
    const result: number[] = [];

    tokens.forEach((token, at) => {
        if ((token.kind === "identifier" || token.kind === "string") &&
            isWanted(token.start)) {
            result.push(at);
        }
    });

    return result;
}

/** Может ли этот код запустить один из макросов — сам или через другие. */
function mayRun(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    effects: RslCallEffects,
    first: readonly number[],
    wanted: ReadonlySet<IRslSyntaxNode>
): boolean {
    if (wanted.size === 0) {
        return false;
    }

    const { root, tokens } = module.syntax;
    const own = new Map<string, IRslSyntaxNode[]>();
    const seen = new Set<IRslSyntaxNode>();
    const queue = [first];

    for (const node of collectUnitNodes(root)) {
        const name = normalizeIdentifier(node.name || "");

        own.set(name, [...own.get(name) || [], node]);
    }

    for (const part of queue) {
        for (const at of part) {
            const token = tokens[at];
            const name = normalizeIdentifier(token.value);

            /* `ExecMacro("Имя")` запускает по строке, поэтому и она — вызов. */
            for (const node of own.get(name) || []) {
                if (wanted.has(node)) {
                    return true;
                }

                if (!seen.has(node)) {
                    seen.add(node);
                    queue.push(wordsOf(tokens, node));
                }
            }

            if (token.kind === "identifier" && !own.has(name) && (
                CALL_BY_NAME.has(name) ||
                mayCallBack(module, resolver, effects, at)
            )) {
                return true;
            }
        }
    }

    return false;
}

/** Код другого файла: что он зовёт обратно, отсюда не видно. */
function mayCallBack(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    effects: RslCallEffects,
    at: number
): boolean {
    const { syntax: { tokens }, uri } = module;
    const { value, start } = tokens[at];

    if (isAfterDot(tokens, at)) {
        return isSymbolToken(tokens[at + 1], "(") &&
            effects.leavesTrace(at, true);
    }

    const found = visibleDeclaration(
        module, value, start, resolver.workspaceIndex
    );

    return found !== undefined && found.uri !== uri && !found.symbol.isBuiltin &&
        effects.mayCall(at);
}

function wordsOf(
    tokens: readonly IRslToken[], { start, end }: IRslSyntaxNode
): number[] {
    const result: number[] = [];

    for (
        let at = lowerBoundTokenIndex(tokens, start);
        at < tokens.length && tokens[at].start < end;
        at++
    ) {
        const { kind } = tokens[at];

        if (kind === "identifier" || kind === "string") {
            result.push(at);
        }
    }

    return result;
}
