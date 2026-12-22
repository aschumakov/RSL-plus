import {
    collectSetParmEffects,
    type IRslParameterEffects,
    type IRslParameterScope
} from "../analysis/parameterEffects";
import type { IRslToken } from "../parsing/lexer";
import {
    RSL_BUILTIN_URI,
    RslScopeResolver
} from "../scopeResolver";
import {
    RslSymbol
} from "../symbols/rslSymbol";
import {
    IIndexedModule
} from "../workspaceIndex";
import {
    type IDeclarationInfo,
    type ILocalDiagnosticFacts
} from "./declarationChecks";

/*
 * Контракты SetParm.
 *
 * SetParm заполняет параметр по номеру, и проверка неиспользуемых
 * объявлений обязана это учитывать: параметр, заполненный SetParm,
 * используется, хотя его имя в тексте не встречается.
 */

/**
 * Что процедура отдаёт наружу через SetParm.
 *
 * `SetParm(2, значение)` записывает значение в третий параметр вызова.
 * Проверяется именно ВСТРОЕННАЯ SetParm: одноимённая процедура файла,
 * импортированная процедура и метод класса к параметрам отношения не
 * имеют, и разрешает имя общий resolver, а не совпадение текста.
 *
 * Вхождения берутся из готового индекса имён — отдельного прохода по
 * файлу не появляется, — а объемлющая процедура ищется двоичным поиском
 * по отсортированным диапазонам.
 */
export interface ISetParmScopes {
    contracts: Map<RslSymbol, IRslParameterEffects>;
    positions: Map<RslSymbol, number>;
}

export function collectSetParmContracts(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    facts: ILocalDiagnosticFacts
): ISetParmScopes {
    const positions = collectParameterPositions(facts);
    const calls = facts.identifierIndex.get("setparm") || [];

    const scopes = calls.length > 0 ? collectParameterScopes(facts) : [];

    /* Одноимённая процедура файла или Import к параметрам не относится. */
    const isBuiltin = (call: IRslToken): boolean => resolver.resolveAt(
        module.uri,
        module.symbolTree,
        call.start
    )?.uri === RSL_BUILTIN_URI;

    return {
        contracts: collectSetParmEffects(
            module.lex.tokens, calls, scopes, isBuiltin
        ),
        positions
    };
}

export function isFilledBySetParm(
    setParm: ISetParmScopes,
    declaration: IDeclarationInfo
): boolean {
    const contract = setParm.contracts.get(declaration.scope);

    if (!contract) {
        return false;
    }

    if (contract.any) {
        return true;
    }

    const position = setParm.positions.get(declaration.symbol);

    return position !== undefined && contract.positions.has(position);
}

/** Параметры по процедурам, которым они принадлежат. */
function parametersByScope(
    facts: ILocalDiagnosticFacts
): Map<RslSymbol, IDeclarationInfo[]> {
    const byScope = new Map<RslSymbol, IDeclarationInfo[]>();

    for (const declaration of facts.declarations) {
        if (!declaration.parameter) {
            continue;
        }

        const list = byScope.get(declaration.scope);

        if (list) {
            list.push(declaration);
        } else {
            byScope.set(declaration.scope, [declaration]);
        }
    }

    return byScope;
}

/** Номер параметра в списке своей процедуры. */
export function collectParameterPositions(
    facts: ILocalDiagnosticFacts
): Map<RslSymbol, number> {
    const result = new Map<RslSymbol, number>();

    for (const list of parametersByScope(facts).values()) {
        list
            .slice()
            .sort((left, right) =>
                left.symbol.selectionRange.start -
                    right.symbol.selectionRange.start
            )
            .forEach((declaration, position) => {
                result.set(declaration.symbol, position);
            });
    }

    return result;
}

/** Процедуры с параметрами, отсортированные по началу. */
export function collectParameterScopes(
    facts: ILocalDiagnosticFacts
): readonly IRslParameterScope<RslSymbol>[] {
    return [...parametersByScope(facts).entries()]
        .map(([scope, parameters]) => ({
            scope,
            start: scope.range.start,
            end: scope.range.end,
            parameterCount: parameters.length
        }))
        .sort((left, right) => left.start - right.start);
}
