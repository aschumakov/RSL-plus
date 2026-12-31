import { CompletionItemKind } from "vscode-languageserver";

import type { RslAccessStep } from "../analysis/accessChain";
import { rslReturnValueSpan } from "../analysis/declarationExtractor";
import { type IRslHotStamp, sameRslHotStamp } from "../analysis/semanticState";
import {
    type IRslToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedSymbol } from "../workspaceIndex";
import { RslResolverPart } from "./resolverPart";
import { getScopeChain, isCallableSymbol } from "./scopeLookup";

/** Значения после return этой процедуры: номера первого и последнего слова. */
export function rslReturnValues(
    tokens: readonly IRslToken[],
    tree: RslSymbol,
    { id, range }: RslSymbol
): Array<{ first: number; last: number }> {
    const result: Array<{ first: number; last: number }> = [];

    for (
        let at = lowerBoundTokenIndex(tokens, range.start);
        at < tokens.length && tokens[at].start < range.end;
        at++
    ) {
        const { kind, start, value } = tokens[at];

        if (kind !== "identifier" || normalizeIdentifier(value) !== "return") {
            continue;
        }

        /* return вложенной процедуры к этой отношения не имеет. */
        const owner = getScopeChain(tree, start)
            .filter(scope => isCallableSymbol(scope) &&
                scope.kind !== CompletionItemKind.Class)
            .pop();
        /* Тот же разбор значения, что у сводки return: rslReturnValueSpan. */
        const { first, last } = rslReturnValueSpan(tokens, at + 1);

        /* `return;` значения не даёт. */
        if (owner?.id === id && first <= last) {
            result.push({ first, last });
        }
    }

    return result;
}

/** Один класс на все значения; неизвестный или другой — и ответа нет. */
function onlyClassOf(
    values: ReadonlyArray<() => IIndexedSymbol | undefined>
): IIndexedSymbol | undefined {
    let result: IIndexedSymbol | undefined;

    for (const value of values) {
        const found = value();

        if (!found || result && !isSameRslClass(result, found)) {
            return undefined;
        }

        result = found;
    }

    return result;
}

export function isSameRslClass(
    left: IIndexedSymbol,
    right: IIndexedSymbol
): boolean {
    return left.uri === right.uri && left.symbol.id === right.symbol.id &&
        left.platformModule === right.platformModule;
}

/**
 * Тип результата процедуры: объявленный или выведенный по её return.
 */
export class RslReturnTypeInference extends RslResolverPart {
    /**
     * Тип результата процедуры, выведенный по её return.
     *
     * Запоминается на символ и действует, пока не сменился горячий набор
     * модуля процедуры: он учитывает и правки в её Import, от которых
     * вывод тоже зависит.
     */
    private returnClassBySymbol = new WeakMap<RslSymbol, {
        stamp: IRslHotStamp;
        found?: IIndexedSymbol;
    }>();

    /** Процедуры, тип результата которых выводится сейчас: защита от цикла. */
    private returnTypeGuard = new Set<RslSymbol>();

    /** Вывод по return выключен: см. withoutReturnInference. */
    private returnInferenceOff = 0;

    /** Включён ли вывод типа результата по return. */
    get returnInferenceEnabled(): boolean {
        return this.returnInferenceOff === 0;
    }

    /**
     * Выполнить без вывода типа результата по return.
     *
     * Нужен проверке «нет такого члена»: выведенный тип пока служит
     * подсказке, переходу и описанию, а предупреждения на нём не строятся —
     * ошибка вывода дала бы ложное предупреждение там, где подсказка всего
     * лишь предложила бы лишнее.
     */
    withoutReturnInference<T>(action: () => T): T {
        this.returnInferenceOff++;

        try {
            return action();
        } finally {
            this.returnInferenceOff--;
        }
    }

    /**
     * Тип значения имени: у процедуры — тип её результата, у прочего — тип.
     */
    resultTypeOf(resolved: IIndexedSymbol): string {
        const kind = resolved.symbol.kind;

        return kind === CompletionItemKind.Function ||
            kind === CompletionItemKind.Method
            ? this.callableResultTypeOf(resolved)
            : resolved.symbol.typeName || "";
    }

    /**
     * Тип результата процедуры: объявленный, а без объявления — по return.
     *
     * Синглтон RSL пишется без типа результата:
     *
     *     Macro transactionW4Service
     *         if (nTransactionW4Service == NULL)
     *             nTransactionW4Service = CTransactionW4Service();
     *         end;
     *         return nTransactionW4Service;
     *     End;
     *
     * и после `transactionW4Service.` подсказка была пустой, а переход к
     * члену не работал: тип результата брался только из объявления.
     *
     * Вывод осторожный. Каждый return со значением, кроме NULL, должен
     * дать один и тот же КЛАСС: вызов конструктора, переменную с
     * объявленным или выведенным типом, вызов процедуры с известным
     * результатом. Литерал, выражение, обращение к члену или расхождение
     * между ветками — и тип остаётся неизвестным.
     */
    callableResultTypeOf(resolved: IIndexedSymbol): string {
        const symbol = resolved.symbol;
        const declared = symbol.typeName || "";

        return declared && normalizeIdentifier(declared) !== "variant"
            ? declared
            : this.returnedClassOf(resolved)?.symbol.name || "";
    }

    /**
     * Класс, который отдают return процедуры без объявленного типа.
     *
     * Имени мало: синглтон отдаёт закрытый класс своего файла, а у того, кто
     * его зовёт, через Import бывает виден открытый с тем же именем.
     */
    returnedClassOf(resolved: IIndexedSymbol): IIndexedSymbol | undefined {
        const symbol = resolved.symbol;
        const declared = normalizeIdentifier(symbol.typeName || "");

        if (
            declared && declared !== "variant" ||
            !this.returnInferenceEnabled ||
            (symbol.kind !== CompletionItemKind.Function &&
                symbol.kind !== CompletionItemKind.Method)
        ) {
            return undefined;
        }

        if (this.returnTypeGuard.has(symbol)) {
            this.parts.guardHits++;
            return undefined;
        }

        const stamp = this.state.hotStamp(resolved.uri);
        const cached = this.returnClassBySymbol.get(symbol);

        if (cached && sameRslHotStamp(cached.stamp, stamp)) {
            return cached.found && this.index.live(cached.found);
        }

        this.returnTypeGuard.add(symbol);
        let found: IIndexedSymbol | undefined;

        try {
            found = this.inferReturnClass(resolved);
        } finally {
            this.returnTypeGuard.delete(symbol);
        }

        this.returnClassBySymbol.set(symbol, { stamp, found });
        return found;
    }

    private inferReturnClass(
        resolved: IIndexedSymbol
    ): IIndexedSymbol | undefined {
        const module = this.index.getModule(resolved.uri);
        const symbol = resolved.symbol;

        if (!module || symbol.range.end <= symbol.range.start) {
            return undefined;
        }

        const tree = module.symbolTree;
        const tokens = this.parts.getTokens(module);

        /*
         * Модуль из Import известен по объявлениям, без текста: тогда тип
         * выводится по сводке return, которую оставил сканер.
         */
        if (tokens.length === 0) {
            return this.classFromReturnHints(resolved, tree);
        }

        return onlyClassOf(rslReturnValues(tokens, tree, symbol)
            .filter(({ first, last }) => first !== last ||
                normalizeIdentifier(tokens[first].value) !== "null")
            .map(({ first, last }) => () => this.returnedClass(
                resolved.uri, tree, tokens, first, last
            )));
    }

    /** Класс значения после return; undefined — неизвестен. */
    private returnedClass(
        uri: string,
        tree: RslSymbol,
        tokens: readonly IRslToken[],
        first: number,
        last: number
    ): IIndexedSymbol | undefined {
        const { kind, start, value: name } = tokens[first];

        if (kind !== "identifier") {
            return undefined;
        }

        if (first === last) {
            return this.classOfValue(
                uri, tree, { call: false, name, start },
                this.parts.variables.effectiveTypeNameAt(uri, tree, start)
            );
        }

        /* Name(...) — вызов процедуры или конструктор класса. */
        return tokens[first + 1].value === "(" &&
            matchingParenIndex(tokens, first + 1) === last
            ? this.classOfValue(
                uri, tree, { call: true, name, start },
                this.getCallableResultType(uri, tree, name, start)
            )
            : undefined;
    }

    /** Тип результата по сводке return: см. scanRslReturnHints. */
    private classFromReturnHints(
        { symbol, uri }: IIndexedSymbol,
        tree: RslSymbol
    ): IIndexedSymbol | undefined {
        const { start } = symbol.range;

        return onlyClassOf(symbol.returnHints.map(hint => () => {
            const separator = hint.indexOf(":");
            const name = hint.slice(separator + 1);

            return hint.slice(0, separator) === "type"
                ? this.parts.classes.findClassSymbol(uri, tree, name)
                : this.classOfValue(
                    uri, tree, { call: true, name, start },
                    this.getCallableResultType(uri, tree, name, start)
                );
        }));
    }

    /** Класс значения: сам объект знает его точнее, чем имя типа. */
    private classOfValue(
        uri: string,
        tree: RslSymbol,
        value: RslAccessStep,
        typeName: string
    ): IIndexedSymbol | undefined {
        const isNamed = typeName !== "" &&
            normalizeIdentifier(typeName) !== "variant";

        /* `Return this;` у наследника отдаёт объект наследника. */
        if (!isNamed && normalizeIdentifier(value.name) === "this") {
            return undefined;
        }

        const found = this.parts.members.typeOfChain(uri, tree, [value])?.found;

        /* Класса внутри Macro по имени не найти: его знает только объект. */
        return !isNamed || found && normalizeIdentifier(found.symbol.name) ===
            normalizeIdentifier(typeName)
            ? found
            : this.parts.classes.findClassSymbol(uri, tree, typeName);
    }

    /**
     * Тип значения, которое даёт вызов: класс — сам себя, процедура — свой
     * объявленный тип результата.
     *
     * Имя разрешается В ПОЗИЦИИ ВЫЗОВА и по обычным правилам видимости — то
     * есть локальная область, текущий класс с базовыми, модуль, Import-замыкание,
     * стандартная библиотека, импортированные прикладные модули. Раньше здесь
     * стоял глобальный обход workspace без позиции: `x = Get()` брал тип у
     * произвольного класса или Macro с именем Get из любого файла проекта.
     *
     * Неизвестное имя возвращается как есть: тогда это скорее всего имя класса,
     * который просто ещё не загружен, и findClassSymbol попробует его найти.
     */
    getCallableResultType(
        uri: string,
        tree: RslSymbol,
        name: string,
        offset: number
    ): string {
        const resolved = this.parts.names.resolveName(
            uri,
            tree,
            name,
            offset,
            isCallableSymbol
        );

        if (resolved) {
            if (resolved.symbol.kind === CompletionItemKind.Class) {
                return resolved.symbol.name;
            }

            return this.callableResultTypeOf(resolved);
        }

        /* Процедура импортированного прикладного модуля. */
        const platform = this.platformModules?.findResultType(
            this.parts.imports.visiblePlatformModules(uri),
            name
        );

        return platform || normalizeIdentifier(name);
    }
}
