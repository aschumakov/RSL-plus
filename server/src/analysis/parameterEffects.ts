import { referenceParameterIndexes } from "../language/argumentList";
import {
    isAfterDot,
    isTriviaToken,
    nextCodeTokenIndex,
    normalizeIdentifier,
    tokenIndexStartingAt,
    type IRslToken
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";
import { collectUnitNodes, unitNodesAround } from "./codeUnits";

/**
 * Какие переданные переменные процедура меняет у вызывающего.
 *
 * Меняет двумя способами: `SetParm(1, …)` пишет во второй параметр вызова, а
 * параметр `a: @Integer` связан с переменной вызывающего. Спрашивают об этом
 * и проверка неиспользуемых параметров, и «Вынести в процедуру» — прежде у
 * каждого был свой разбор SetParm.
 */
export interface IRslParameterEffects {
    /** Номера параметров, начиная с нуля. */
    positions: Set<number>;
    /** Номер посчитан во время исполнения: меняться может любой. */
    any: boolean;
}

export interface IRslModuleEffects {
    /** По началу объявления процедуры или метода. */
    byStart: ReadonlyMap<number, IRslParameterEffects>;
    /**
     * Методы классов по имени. Одноимённые складываются: после точки не
     * узнать, чей из них вызван.
     */
    methods: ReadonlyMap<string, IRslParameterEffects>;
}

/** Процедура с параметрами и её границы. */
export interface IRslParameterScope<T> {
    scope: T;
    start: number;
    end: number;
    parameterCount: number;
}

/**
 * Что заполняют вызовы SetParm: по процедурам.
 *
 * Вызовы и области сопоставляются одним проходом: оба списка идут по
 * порядку текста, и вершина стека открытых областей — ближайшая объемлющая
 * процедура. Поиск на каждый вызов на файле с шестнадцатью тысячами вызовов
 * стоил 652 мс вместо 227.
 */
export function collectSetParmEffects<T>(
    tokens: readonly IRslToken[],
    calls: readonly IRslToken[],
    /** По возрастанию начала. */
    scopes: ReadonlyArray<IRslParameterScope<T>>,
    /** Встроенная ли это SetParm. */
    isBuiltin: (call: IRslToken) => boolean
): Map<T, IRslParameterEffects> {
    const effects = new Map<T, IRslParameterEffects>();

    if (scopes.length === 0) {
        return effects;
    }

    const open: Array<IRslParameterScope<T>> = [];
    let next = 0;

    for (const call of [...calls].sort((left, right) =>
        left.start - right.start)) {
        while (next < scopes.length && scopes[next].start <= call.start) {
            open.push(scopes[next++]);
        }

        while (open.length > 0 && open[open.length - 1].end < call.start) {
            open.pop();
        }

        const owner = open[open.length - 1];

        if (!owner || !isBuiltin(call)) {
            continue;
        }

        const argument = readSetParmIndex(
            tokens, call.start, owner.parameterCount
        );

        if (argument.kind === "none") {
            continue;
        }

        const known = effects.get(owner.scope) ||
            { positions: new Set<number>(), any: false };

        if (argument.kind === "any") {
            known.any = true;
        } else {
            known.positions.add(argument.position);
        }

        effects.set(owner.scope, known);
    }

    return effects;
}

const effectsByTokens = new WeakMap<
    readonly IRslToken[],
    IRslModuleEffects
>();

/** Что меняют процедуры и методы файла. */
export function parameterEffectsOf(module: IIndexedModule): IRslModuleEffects {
    const { tokens, root } = module.syntax;
    const known = effectsByTokens.get(tokens);

    if (known) {
        return known;
    }

    const byStart = new Map<number, IRslParameterEffects>();
    const methods = new Map<string, IRslParameterEffects>();
    const macros = collectUnitNodes(root)
        .filter(node => node.kind === "MacroDeclaration");
    const filled = collectSetParmEffects(
        tokens,
        tokens.filter((token, at) => token.kind === "identifier" &&
            normalizeIdentifier(token.value) === "setparm" &&
            !isAfterDot(tokens, at)),
        macros.map(node => ({
            scope: node,
            start: node.start,
            end: node.end,
            /* SetParm пишет и в необъявленный параметр: `F()` и `F(a)`. */
            parameterCount: Infinity
        })),
        () => true
    );

    for (const node of macros) {
        const own = filled.get(node);
        const effects = {
            positions: new Set(own?.positions), any: own?.any === true
        };

        parametersOf(node).forEach((parameter, position) => {
            if (
                referenceParameterIndexes(module.source.slice(
                    parameter.start, parameter.end
                )).size > 0
            ) {
                effects.positions.add(position);
            }
        });
        byStart.set(node.start, effects);

        if (unitNodesAround(root, node).at(-2)?.kind === "ClassDeclaration") {
            const known = methods.get(nameOf(node));

            methods.set(nameOf(node), {
                positions: new Set([
                    ...known?.positions || [], ...effects.positions
                ]),
                any: effects.any || known?.any === true
            });
        }
    }

    const result = { byStart, methods };

    effectsByTokens.set(tokens, result);

    return result;
}

function nameOf(node: IRslSyntaxNode): string {
    return normalizeIdentifier(node.name || "");
}

function parametersOf(node: IRslSyntaxNode): IRslSyntaxNode[] {
    return node.children.filter(({ kind }) => kind === "Parameter");
}

type ISetParmArgument =
    | { kind: "none" }
    | { kind: "any" }
    | { kind: "position"; position: number };

/**
 * Первый аргумент SetParm: номер параметра.
 *
 * Один целый литерал и запятая — этот параметр. Полноценное выражение и
 * запятая — номер известен только во время исполнения. Пустой,
 * незавершённый, отрицательный вызов и номер за пределами списка
 * параметров не подавляют ничего: неполный текст не имеет права снимать
 * диагностику.
 */
function readSetParmIndex(
    tokens: readonly IRslToken[],
    nameStart: number,
    parameterCount: number
): ISetParmArgument {
    let index = tokenIndexStartingAt(tokens, nameStart);

    if (index < 0) {
        return { kind: "none" };
    }

    index = nextCodeTokenIndex(tokens, index);

    if (
        index < 0 ||
        tokens[index].kind !== "symbol" ||
        tokens[index].raw !== "("
    ) {
        return { kind: "none" };
    }

    const argument: IRslToken[] = [];
    let depth = 0;

    for (let at = index; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind === "symbol") {
            if (token.raw === "(") {
                depth++;

                if (depth === 1) {
                    continue;
                }
            } else if (token.raw === ")") {
                depth--;

                if (depth === 0) {
                    /* Запятой не было: второго аргумента нет. */
                    return { kind: "none" };
                }
            } else if (token.raw === ";") {
                /* Вызов не закрыт: текст ещё набирают. */
                return { kind: "none" };
            } else if (token.raw === "," && depth === 1) {
                return classifySetParmArgument(argument, parameterCount);
            }
        }

        if (depth >= 1 && !isTriviaToken(token)) {
            argument.push(token);
        }
    }

    return { kind: "none" };
}

function classifySetParmArgument(
    argument: readonly IRslToken[],
    parameterCount: number
): ISetParmArgument {
    if (argument.length === 0) {
        return { kind: "none" };
    }

    /*
     * Знак и число — это тоже литерал, а не выражение: `SetParm(-1, ...)`
     * номером параметра быть не может, и подавлять по нему нечего.
     */
    const signed = argument.length === 2 &&
        argument[0].kind === "symbol" &&
        (argument[0].raw === "-" || argument[0].raw === "+") &&
        argument[1].kind === "number";

    if (argument.length > 1 && !signed) {
        /* Выражение: номер станет известен только при исполнении. */
        return { kind: "any" };
    }

    const only = argument[argument.length - 1];

    if (only.kind !== "number") {
        return { kind: "any" };
    }

    const sign = signed && argument[0].raw === "-" ? -1 : 1;
    const position = sign * Number(only.value);

    return Number.isInteger(position) &&
        position >= 0 &&
        position < parameterCount
        ? { kind: "position", position }
        : { kind: "none" };
}
