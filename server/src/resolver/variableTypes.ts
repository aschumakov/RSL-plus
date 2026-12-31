import type { CompletionItem } from "vscode-languageserver";

import {
    type IRslToken,
    isAfterDot,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    tokenAtOffset
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";
import type { IRslAssignedValues } from "./assignmentInference";
import { RslResolverPart } from "./resolverPart";
import { ACCEPT_CLASS, isAssignableObject } from "./scopeLookup";
import { endsStatement } from "./tokenLookup";

/**
 * Тип переменной: написанный, из инициализатора, из присваивания.
 */
export class RslVariableTypes extends RslResolverPart {
    /**
     * Явно объявленный тип символа, если он есть.
     *
     * Пусто означает «декларации нет», то есть Variant: руководство приравнивает
     * переменную без декларации к Variant, и такая переменная может содержать
     * значение любого типа. Всё остальное — приведение, которое присваиванием не
     * отменяется.
     *
     * Второй источник, разбор `: Тип` из текста, нужен там, где symbolTree
     * пришёл из компактной модели и тип в нём не сохранился.
     */
    declaredTypeOf(
        module: IIndexedModule | undefined,
        symbol: RslSymbol | undefined,
        localSymbol: RslSymbol | undefined
    ): string {
        const declared = normalizeIdentifier(symbol?.typeName || "");

        /*
         * Именно ОБЪЯВЛЕННЫЙ тип. Тип, выведенный из инициализатора
         * (`Var sql = "aaa"`), декларацией не является: переменная остаётся
         * Variant, и следующее присваивание её тип меняет.
         */
        if (symbol && !symbol.isTypeVariant && declared) {
            return declared;
        }

        if (!module || !localSymbol) {
            return "";
        }

        const fromText = inferDeclaredType(
            this.parts.getTokens(module),
            localSymbol
        );

        return fromText && fromText !== "variant" ? fromText : "";
    }

    /**
     * Элемент автодополнения с типом из присваивания.
     *
     * Вывод запускается только для переменных без объявленного типа, поэтому в
     * обычном списке он не стоит почти ничего: остальные элементы возвращаются
     * как есть, без создания нового объекта.
     */
    completionItemWithInferredType(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol,
        offset: number
    ): CompletionItem {
        const item = symbol.completionItem;

        if (
            !isAssignableObject(symbol) ||
            (symbol.typeName &&
                normalizeIdentifier(symbol.typeName) !== "variant")
        ) {
            return item;
        }

        const inferred = this.effectiveTypeName(uri, tree, symbol, offset);

        if (!inferred || normalizeIdentifier(inferred) === "variant") {
            return item;
        }

        return {
            ...item,
            detail: `Переменная: ${symbol.name},\nтип ${inferred}`
        };
    }

    /**
     * Действующий тип имени в этой точке, даже если объявления нет.
     *
     * В RSL переменная возникает и просто от присваивания:
     *
     *     rs = ExecSQLselect(sql, ..., true);
     *     while (rs.movenext())
     *
     * Такого имени в дереве символов нет, и разрешение имени по нему
     * молчит. Разрешение ЧЛЕНА получателя это учитывает — иначе
     * подсказка после точки в таком коде не работала бы, — а прочие
     * потребители получали `variant` там, где тип известен.
     *
     * Правило то же, что у effectiveTypeName: объявленный тип сильнее
     * присваивания, а из присваиваний берётся только достижимое и
     * только подтверждённое — имя неразрешённого вызова типом не
     * считается.
     */
    effectiveTypeNameAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): string {
        const module = this.index.getModule(uri);

        if (!module) {
            return "";
        }

        const resolved = this.parts.tokens.resolveAt(uri, tree, offset);

        /*
         * Объявление есть и оно наше: обычный расчёт. Объявление из
         * другого файла уже несёт готовый тип, а его положения к нашему
         * потоку токенов отношения не имеют.
         */
        if (resolved) {
            return resolved.uri === uri
                ? this.effectiveTypeName(
                    uri,
                    tree,
                    resolved.symbol,
                    offset
                )
                : resolved.symbol.typeName;
        }

        const token = tokenAtOffset(this.parts.getTokens(module), offset, true);

        if (!token || token.kind !== "identifier") {
            return "";
        }

        const assigned = this.parts.assignments.inferAssignedType(
            module,
            tree,
            token.value,
            offset
        ).typeName;

        return this.parts.classes.isResolvableTypeName(uri, tree, assigned)
            ? assigned
            : "";
    }

    /**
     * Что могло оказаться в переменной к этому месту; undefined — тип написан
     * в объявлении, и спорить не о чем.
     */
    assignedValuesAt(
        module: IIndexedModule, { value, start }: IRslToken
    ): IRslAssignedValues | undefined {
        const { uri, symbolTree } = module;
        const { assignments, tokens } = this.parts;
        const resolved = tokens.resolveAt(uri, symbolTree, start);
        const home = resolved && this.index.getModule(resolved.uri);

        /* Поле неизвестно чьё: одноимённая переменная тут ни при чём. */
        if (!resolved && isAfterDot(module.syntax.tokens,
            lowerBoundTokenIndex(module.syntax.tokens, start))) {
            return undefined;
        }

        if (resolved && (
            !home || !isAssignableObject(resolved.symbol) ||
            this.declaredTypeOf(home, resolved.symbol, resolved.symbol) !== ""
        )) {
            return undefined;
        }

        return resolved && home && resolved.uri !== uri
            ? assignments.sharedValuesAt(module, start, home, resolved.symbol)
            : assignments.valuesAt(
                module, symbolTree, value, start, resolved?.symbol
            );
    }

    /**
     * Действующий тип символа: объявленный, а если его нет — из присваивания.
     *
     * Тот же вывод, что и для обращения к членам, но доступный снаружи. Без
     * него подсказка и автодополнение показывали `variant` у переменной, по
     * которой при этом успешно предлагались методы класса: тип выводился
     * только внутри разрешения членов и никуда больше не попадал.
     */
    effectiveTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol,
        offset: number
    ): string {
        const declared = symbol.typeName;

        /*
         * Объявленный тип — это приведение, и присваивание его не меняет.
         * Руководство: декларация типа необязательна, а переменная без неё
         * эквивалентна Variant и может содержать значение любого типа. Значит
         * выводить тип из присваивания следует ровно для таких переменных.
         *
         * Тип из инициализатора (`Var sql = "aaa"`) декларацией не считается: он
         * описывает текущее значение Variant, а не приведение.
         */
        if (!symbol.isTypeVariant && declared) {
            return declared;
        }

        const module = isAssignableObject(symbol)
            ? this.index.getModule(uri)
            : undefined;

        if (!module) {
            return declared;
        }

        const fromDeclaration = inferDeclaredType(
            this.parts.getTokens(module),
            symbol
        );

        if (fromDeclaration && fromDeclaration !== "variant") {
            return fromDeclaration;
        }

        /*
         * Присваивание — но только подтверждённое. У неизвестного вызова
         * inferAssignedType возвращает само имя вызываемого: предположение, что
         * это ещё не загруженный класс. Показать такое имя как тип значило бы
         * назвать типом то, что типом не является.
         */
        const assigned = this.parts.assignments.inferAssignedType(
            module,
            tree,
            symbol.name,
            offset,
            symbol
        ).typeName;

        return this.parts.classes.isResolvableTypeName(uri, tree, assigned)
            ? assigned
            : declared;
    }

    /**
     * Тип из самого объявления: написанный либо выведенный из инициализатора.
     *
     * Отличается от effectiveTypeName тем, что не смотрит на присваивания ниже
     * по тексту — и потому не строит индекс присваиваний всего файла. Для
     * подсказки у объявления этого достаточно: она показывает тип начального
     * значения, а не того, что переменной присвоят позже.
     *
     * Замер, ради которого это выделено: первый запрос подсказок после каждой
     * правки стоил 11 мс на файле 54 КБ и 27 мс на 224 КБ, потому что индекс
     * строился заново для каждой новой модели — при том, что редактор просит
     * подсказки только для видимых строк.
     */
    declarationTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol
    ): string {
        const declared = symbol.typeName;

        if (!symbol.isTypeVariant && declared) {
            return declared;
        }

        const module = isAssignableObject(symbol)
            ? this.index.getModule(uri)
            : undefined;

        if (!module) {
            return declared;
        }

        const tokens = this.parts.getTokens(module);
        const fromDeclaration = inferDeclaredType(tokens, symbol);

        if (fromDeclaration && fromDeclaration !== "variant") {
            return fromDeclaration;
        }

        const initializer = this.initializerTypeName(
            uri,
            tree,
            tokens,
            symbol
        );

        return this.parts.classes.isResolvableTypeName(uri, tree, initializer)
            ? initializer
            : declared;
    }

    /**
     * Тип инициализатора объявления: `Var doc = TBFile (...)`.
     *
     * Разбирается ровно то, что стоит сразу за `=` и занимает весь остаток
     * оператора: вызов `Имя (…)` или голое `Имя`. Выражение сложнее этого
     * типом не считается — угадывать тип у `a + b` неоткуда.
     */
    private initializerTypeName(
        uri: string,
        tree: RslSymbol,
        tokens: IRslToken[],
        symbol: RslSymbol
    ): string {
        const nameIndex = lowerBoundTokenIndex(tokens, symbol.range.start);

        if (
            nameIndex >= tokens.length ||
            tokens[nameIndex].start !== symbol.range.start
        ) {
            return "";
        }

        let index = nameIndex + 1;

        /* Написанный тип пропускается: `Var doc: Variant = TBFile ()`. */
        if (
            tokens[index]?.kind === "symbol" && tokens[index].raw === ":" &&
            tokens[index + 1]?.kind === "identifier"
        ) {
            index += 2;
        }

        const equals = tokens[index];

        if (
            !equals || equals.kind !== "symbol" || equals.raw !== "=" ||
            tokens[index + 1]?.kind !== "identifier"
        ) {
            return "";
        }

        const value = tokens[index + 1];
        const after = tokens[index + 2];

        if (endsStatement(after)) {
            return this.bareClassName(uri, tree, value.value, value.start);
        }

        return after.kind === "symbol" && after.raw === "("
            ? this.parts.returns.getCallableResultType(uri, tree, value.value, value.start)
            : "";
    }

    /**
     * Имя класса, если справа от `=` стоит именно класс.
     *
     * Для всего остального — пусто. Процедура, переменная и ссылка на
     * процедуру справа типом не считаются: `callback = SomeMacro` присваивает
     * саму процедуру, и тип её результата к переменной отношения не имеет.
     */
    bareClassName(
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
            ACCEPT_CLASS
        );

        if (resolved) {
            return resolved.symbol.name;
        }

        /* Класс импортированного прикладного модуля. */
        const platform = this.platformModules?.findClass(
            this.parts.imports.visiblePlatformModules(uri),
            name
        );

        return platform ? platform.symbol.name : "";
    }
}

function inferDeclaredType(
    tokens: IRslToken[],
    symbol: RslSymbol
): string {
    const nameIndex = lowerBoundTokenIndex(tokens, symbol.range.start);

    if (
        nameIndex >= tokens.length ||
        tokens[nameIndex].start !== symbol.range.start
    ) {
        return "";
    }

    let depth = 0;

    for (let index = nameIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            depth++;
            continue;
        }

        if (token.raw === ")" && depth > 0) {
            depth--;
            continue;
        }

        /*
         * Закрывающая скобка на нулевой глубине закрывает список параметров:
         * само объявление кончилось.
         *
         * Открывающая скобка списка стоит ДО имени и в depth не попадает,
         * поэтому раньше `)` здесь просто пропускалась — и просмотр уходил из
         * заголовка в тело процедуры. Последний параметр без типа получал тип
         * первого же объявления с двоеточием: у `Macro AddGroupDoc(pDocs,
         * pDocID)` со строкой `Var CurDoc: TDocCount;` типом pDocID
         * становился TDocCount, и обращение `pDocID.Size` объявлялось
         * несуществующим членом.
         */
        if (depth === 0 && (
            token.raw === ";" || token.raw === "," || token.raw === ")"
        )) {
            break;
        }

        if (depth === 0 && token.raw === ":") {
            const typeToken = tokens[index + 1];
            return typeToken && typeToken.kind === "identifier"
                ? normalizeIdentifier(typeToken.value)
                : "";
        }

        /*
         * Присваивание здесь намеренно не разбирается.
         *
         * Раньше `Var x = Name(...)` давало тип "Name" — верно для
         * конструктора класса и неверно для процедуры: у
         * `Macro Get():RsdRecordset` типом становилось имя Get, класса с таким
         * именем нет, и подсказка по x пропадала совсем. Хуже того, непустой
         * результат отменял разбор присваивания ниже, который как раз умеет
         * посмотреть объявленный тип результата (см. getCallableResultType).
         */
        if (depth === 0 && token.raw === "=") {
            break;
        }
    }

    return "";
}
