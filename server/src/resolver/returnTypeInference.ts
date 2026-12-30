import { CompletionItemKind } from "vscode-languageserver";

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
    private returnTypeBySymbol = new WeakMap<RslSymbol, {
        stamp: IRslHotStamp;
        typeName: string;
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

        if (declared && normalizeIdentifier(declared) !== "variant") {
            return declared;
        }

        if (
            !this.returnInferenceEnabled ||
            (symbol.kind !== CompletionItemKind.Function &&
                symbol.kind !== CompletionItemKind.Method)
        ) {
            return "";
        }

        if (this.returnTypeGuard.has(symbol)) {
            this.parts.guardHits++;
            return "";
        }

        const stamp = this.state.hotStamp(resolved.uri);
        const cached = this.returnTypeBySymbol.get(symbol);

        if (cached && sameRslHotStamp(cached.stamp, stamp)) {
            return cached.typeName;
        }

        this.returnTypeGuard.add(symbol);
        let typeName = "";

        try {
            typeName = this.inferReturnType(resolved);
        } finally {
            this.returnTypeGuard.delete(symbol);
        }

        this.returnTypeBySymbol.set(symbol, { stamp, typeName });
        return typeName;
    }

    private inferReturnType(resolved: IIndexedSymbol): string {
        const module = this.index.getModule(resolved.uri);
        const symbol = resolved.symbol;

        if (!module || symbol.range.end <= symbol.range.start) {
            return "";
        }

        const tree = module.symbolTree;
        const tokens = this.parts.getTokens(module);

        /*
         * Модуль из Import известен по объявлениям, без текста: тогда тип
         * выводится по сводке return, которую оставил сканер.
         */
        if (tokens.length === 0) {
            return this.typeFromReturnHints(resolved, tree);
        }

        let result = "";

        for (const { first, last } of rslReturnValues(tokens, tree, symbol)) {
            const typeName = this.returnedTypeName(
                resolved.uri, tree, tokens, first, last
            );

            if (typeName === undefined) {
                continue;
            }

            if (
                !typeName ||
                (result && normalizeIdentifier(result) !==
                    normalizeIdentifier(typeName))
            ) {
                return "";
            }

            result = typeName;
        }

        return result;
    }

    /**
     * Класс значения после return.
     *
     * undefined — `return NULL;`: такой return типа не задаёт и не мешает
     * остальным. Пустая строка — значение есть, но класс его неизвестен.
     */
    private returnedTypeName(
        uri: string,
        tree: RslSymbol,
        tokens: readonly IRslToken[],
        first: number,
        last: number
    ): string | undefined {
        const head = tokens[first];

        if (first === last) {
            if (normalizeIdentifier(head.value) === "null") {
                return undefined;
            }

            if (head.kind !== "identifier") {
                return "";
            }

            return this.classTypeOrEmpty(
                uri,
                tree,
                this.parts.variables.effectiveTypeNameAt(uri, tree, head.start)
            );
        }

        /* Name(...) — вызов процедуры или конструктор класса. */
        if (
            head.kind === "identifier" &&
            tokens[first + 1].value === "(" &&
            matchingParenIndex(tokens, first + 1) === last
        ) {
            return this.classTypeOrEmpty(
                uri,
                tree,
                this.getCallableResultType(uri, tree, head.value, head.start)
            );
        }

        return "";
    }

    /** Тип результата по сводке return: см. scanRslReturnHints. */
    private typeFromReturnHints(
        resolved: IIndexedSymbol,
        tree: RslSymbol
    ): string {
        const symbol = resolved.symbol;
        let result = "";

        for (const hint of symbol.returnHints) {
            const separator = hint.indexOf(":");
            const kind = hint.slice(0, separator);
            const name = hint.slice(separator + 1);
            const own = symbol.returnClass &&
                normalizeIdentifier(symbol.returnClass.name) ===
                    normalizeIdentifier(name)
                ? symbol.returnClass.name
                : "";
            const typeName = own || this.classTypeOrEmpty(
                resolved.uri,
                tree,
                kind === "type"
                    ? name
                    : this.getCallableResultType(
                        resolved.uri,
                        tree,
                        name,
                        symbol.range.start
                    )
            );

            if (
                !typeName ||
                (result && normalizeIdentifier(result) !==
                    normalizeIdentifier(typeName))
            ) {
                return "";
            }

            result = typeName;
        }

        return result;
    }

    /** Имя типа, только если это известный класс. */
    private classTypeOrEmpty(
        uri: string,
        tree: RslSymbol,
        typeName: string
    ): string {
        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return "";
        }

        const found = this.parts.classes.findClassSymbol(uri, tree, typeName);

        return found ? found.symbol.name : "";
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
