/*
 * Места вызова в файле, в том числе по имени в строке: ExecMacro, R2M.
 *
 * Только что написано: вид вызова, имя, число аргументов. К какому объявлению
 * ведёт имя из строки, отвечает callSiteResolution.
 */

import { rslChainOf } from "./accessChain";
import {
    splitRslArguments,
    withoutOuterParens
} from "../language/argumentList";
import {
    cachedSignificantTokens,
    isAfterDot,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import {
    getProcedureCallbackSpec,
    isProcedureCallbackArgument
} from "../language/procedureCallbackCatalog";

/**
 * Как записан вызов.
 *
 * В RSL вызов сплошь и рядом записан строкой: имя процедуры приходит первым
 * аргументом ExecMacro, именем метода во втором аргументе R2M, обработчиком в
 * известной позиции. Для пользователя это такой же вызов, как `Foo()`, и
 * «кто это вызывает» обязано их показывать.
 */
export type RslCallSiteKind =
    | "call"
    | "method"
    | "execMacro"
    | "execMacro2"
    | "execMacroFile"
    | "r2m"
    | "callback";

/** Одно место вызова с известным статически именем цели. */
export interface IRslCallSite {
    kind: RslCallSiteKind;
    /** Имя цели как написано: без кавычек и без нормализации. */
    targetName: string;
    /** Диапазон ИМЕНИ цели в тексте: смещения от начала файла. */
    start: number;
    end: number;
    /**
     * Модуль, если он написан рядом.
     *
     * `ExecMacro2("модуль", "Имя")` называет модуль прямо; `ExecMacroFile`
     * называет файл. У обычного вызова модуля нет — его решает Import.
     */
    moduleName?: string;
    /** `ExecMacroFile(file, "Run")`: какой это файл, видно при запуске. */
    isModuleUnknown?: boolean;
    /** Где названа сама ExecMacro, R2M или Sort: она бывает и своей. */
    calleeOffset?: number;
    /** Последнее слово получателя: `obj` в `R2M(obj, "Method")`. */
    receiverOffset?: number;
    /**
     * Имя цели известно статически.
     *
     * Собранное на ходу — `ExecMacro(prefix + name)` — не угадывается: у него
     * значение появляется только во время выполнения, и показать такой вызов
     * как ссылку на конкретную процедуру значило бы соврать.
     */
    staticallyResolvable: boolean;
    /** Сколько аргументов получит цель: только у ExecMacro и ExecMacroFile. */
    argumentCount?: number;
}

/** Слово вызова -> вид места вызова. */
const DYNAMIC_KINDS: ReadonlyMap<string, RslCallSiteKind> = new Map([
    ["execmacro", "execMacro"],
    ["execmacro2", "execMacro2"],
    ["execmacrofile", "execMacroFile"],
    ["r2m", "r2m"]
] as Array<[string, RslCallSiteKind]>);

/**
 * Все места вызова файла по готовому потоку токенов.
 *
 * Один разбор на всех: переход, поиск использований, иерархия вызовов, строка
 * над объявлением. Прежде каждая функция понимала вызовы по-своему — иерархия
 * считала вызовом «идентификатор и открывающая скобка» и не видела строковых
 * форм вовсе, а переход разбирал их своим кодом.
 *
 * Поток берётся готовый: своего лексирования здесь нет.
 */
export function collectRslCallSites(
    sourceTokens: readonly IRslToken[]
): IRslCallSite[] {
    const tokens = cachedSignificantTokens(sourceTokens as IRslToken[]);
    const result: IRslCallSite[] = [];

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (
            token.kind !== "identifier" ||
            !opensCall(tokens, index) ||
            isDeclarationName(tokens, index)
        ) {
            continue;
        }

        const word = normalizeIdentifier(token.value);
        const dynamic = DYNAMIC_KINDS.get(word);
        const isMember = isAfterDot(tokens, index);

        /* `d.ExecMacro("Old")` — метод объекта, и строка его, а не имя. */
        if (dynamic && !isMember) {
            appendDynamicCall(tokens, index, dynamic, result);
            continue;
        }

        const callback = !dynamic && getProcedureCallbackSpec(word);

        if (callback) {
            appendCallbackNames(tokens, index, result);
        }

        if (isMember) {
            result.push({
                kind: "method",
                targetName: token.value,
                start: token.start,
                end: token.end,
                staticallyResolvable: true
            });
            continue;
        }

        result.push({
            kind: "call",
            targetName: token.value,
            start: token.start,
            end: token.end,
            staticallyResolvable: true
        });
    }

    return result;
}

/**
 * Имя в заголовке объявления, а не вызов.
 *
 * `Macro Run()` — это объявление: имя тоже стоит перед скобкой, но вызовом
 * не является. Модификатор перед словом объявления роли не играет: между ним
 * и именем всё равно стоит `Macro`.
 */
function isDeclarationName(
    tokens: readonly IRslToken[],
    index: number
): boolean {
    const previous = tokens[index - 1];

    if (previous?.kind !== "identifier") {
        return false;
    }

    const word = normalizeIdentifier(previous.value);

    return word === "macro" || word === "class";
}

/** Следом за именем идёт открывающая скобка. */
function opensCall(tokens: readonly IRslToken[], index: number): boolean {
    const next = tokens[index + 1];

    return next?.kind === "symbol" && next.raw === "(";
}

function argumentTokens(
    tokens: readonly IRslToken[],
    openIndex: number
): (readonly IRslToken[])[] {
    return splitRslArguments(tokens, openIndex).arguments
        .map(item => withoutOuterParens(item.tokens));
}

/** Сколько аргументов в скобках, открытых на openIndex. */
export function countCallArguments(
    tokens: readonly IRslToken[],
    openIndex: number
): number {
    const args = argumentTokens(tokens, openIndex);

    return args.length === 1 && args[0].length === 0 ? 0 : args.length;
}

/**
 * Имя строкой и его место между крайними кавычками: `"Old"`, `"O" + "ld"`.
 *
 * Правка этого места целиком даёт одну строку. `prefix + name` сюда не
 * попадает намеренно: значение такого аргумента известно только при запуске.
 */
function literalOf(
    argument: readonly IRslToken[]
): { text: string; start: number; end: number } | undefined {
    const text = writtenText(argument);

    return text === undefined ? undefined : {
        text,
        start: argument[0].start + 1,
        end: argument[argument.length - 1].end - 1
    };
}

/** Текст, известный без запуска: `"lib" + ".mac"` — строка из кусков. */
export function writtenText(argument: readonly IRslToken[]): string | undefined {
    return argument.length % 2 === 1 && argument.every((token, at) =>
        at % 2 === 0
            ? token.kind === "string"
            : token.kind === "symbol" && token.raw === "+")
        ? argument.filter(({ kind }) => kind === "string")
            .map(literalText).join("")
        : undefined;
}

/** Последнее слово получателя, если он — одна цепочка: `box.Get()`. */
export function rslReceiverOffset(
    argument: readonly IRslToken[]
): number | undefined {
    return rslChainOf(argument, 0, argument.length)
        ? argument[argument.length - 1].start
        : undefined;
}

/** Текст строкового литерала без кавычек. */
function literalText(token: IRslToken): string {
    const raw = token.raw;

    return raw.length >= 2 ? raw.slice(1, -1) : raw;
}

function appendDynamicCall(
    tokens: readonly IRslToken[],
    index: number,
    kind: RslCallSiteKind,
    result: IRslCallSite[]
): void {
    const args = argumentTokens(tokens, index + 1);

    if (args.length === 0) {
        return;
    }

    if (kind === "r2m") {
        /* R2M(object, "Method"): имя метода вторым аргументом. */
        const name = args[1] && literalOf(args[1]);

        if (!name) {
            return;
        }

        result.push({
            kind,
            targetName: name.text,
            start: name.start,
            end: name.end,
            receiverOffset: rslReceiverOffset(args[0]),
            calleeOffset: tokens[index].start,
            staticallyResolvable: true
        });

        return;
    }

    /*
     * Где имя процедуры.
     *
     * У ExecMacro и ExecMacro2 — первым аргументом; второй у ExecMacro2 это
     * уже параметр вызываемой процедуры, а не модуль. У ExecMacroFile первым
     * идёт файл, а имя вторым, и его может не быть вовсе: тогда это ссылка на
     * файл, а не на процедуру.
     */
    const isFileCall = kind === "execMacroFile";
    const nameIndex = isFileCall ? 1 : 0;
    const name = args[nameIndex] && literalOf(args[nameIndex]);

    if (!name) {
        return;
    }

    const moduleName = isFileCall ? writtenText(args[0]) : undefined;

    result.push({
        kind,
        targetName: name.text,
        start: name.start,
        end: name.end,
        moduleName,
        isModuleUnknown: isFileCall && !moduleName?.trim(),
        calleeOffset: tokens[index].start,
        staticallyResolvable: true,
        argumentCount: args.length - nameIndex - 1
    });
}

/**
 * Имена обработчиков в известных позициях известных процедур.
 *
 * Состав знает общий справочник: там же, где его читают подсказки и переход.
 */
function appendCallbackNames(
    tokens: readonly IRslToken[],
    index: number,
    result: IRslCallSite[]
): void {
    const word = normalizeIdentifier(tokens[index].value);
    const args = argumentTokens(tokens, index + 1);

    for (let at = 0; at < args.length; at++) {
        if (!isProcedureCallbackArgument(word, at)) {
            continue;
        }

        const written = literalOf(args[at]);

        if (written) {
            if (written.text.trim()) {
                result.push({
                    kind: "callback",
                    targetName: written.text.trim(),
                    start: written.start,
                    end: written.end,
                    calleeOffset: tokens[index].start,
                    staticallyResolvable: true
                });
            }

            continue;
        }

        if (args[at].length !== 1) {
            /*
             * Собранное на ходу имя не угадывается: значение появляется
             * только во время выполнения.
             */
            continue;
        }

        const token = args[at][0];

        /*
         * Ссылка на процедуру: `Sort(@Compare, ...)`. Сам идентификатор в
         * скобки не заключён, и обычным вызовом его не увидеть.
         */
        if (token.kind === "identifier" && token.value.trim()) {
            result.push({
                kind: "callback",
                targetName: token.value.trim(),
                start: token.start,
                end: token.end,
                calleeOffset: tokens[index].start,
                staticallyResolvable: true
            });
        }
    }
}
