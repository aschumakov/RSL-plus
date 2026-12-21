import {
    CompletionItemKind,
    InlayHint,
    InlayHintKind,
    type Range
} from "vscode-languageserver";

import { positionAtOffset } from "../core/documentPosition";
import {
    lowerBoundTokenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../lexer";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";
import { extractParameterLabels } from "../analysis/callContext";

/**
 * Имя параметра рядом с аргументом вызова.
 *
 * `Send(document, 1, true)` не говорит, что означают 1 и true; подсказка
 * дописывает `count:` и `silent:` — ровно то, что стоит в объявлении.
 *
 * Три правила, из которых складывается всё остальное.
 *
 * Первое: показывается только достоверное. Вызов, который не разрешился в одно
 * объявление, вызов с числом аргументов больше числа параметров, объявление без
 * читаемого списка параметров — подсказок не будет вовсе. Подсказка выглядит
 * как факт, и ошибаться ей нельзя.
 *
 * Второе: это не проверка. Несовпадение числа аргументов не сообщается никак —
 * ни подсказкой, ни диагностикой. Проверять вызовы — работа диагностик, у
 * которых для этого есть и полная модель, и настройки, и лимиты.
 *
 * Третье: очевидное не показывается. `Send(document)` при параметре `document`
 * подсказки не получает: она повторила бы то, что уже написано.
 */

/*
 * Сколько вызовов разбирать за один запрос.
 *
 * Редактор просит подсказки для видимых строк, но диапазон бывает и во весь
 * файл — например при печати документа. Разрешение имени стоит времени, и
 * тратить его на тысячу вызовов ради экрана в сорок строк незачем.
 */
const MAX_CALLS = 200;

/** Имя параметра: те же символы, что и в идентификаторах RSL. */
const PARAMETER_NAME_PATTERN =
    /^[A-Za-zА-Яа-яЁё_@][A-Za-zА-Яа-яЁё0-9_$@]*$/u;

export function buildRslParameterInlayHints(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    range: Range,
    isCancelled: () => boolean = () => false
): InlayHint[] {
    const starts = module.lex.lineStarts;
    const from = offsetOfLine(starts, range.start.line);
    const to = offsetOfLine(starts, range.end.line + 1);
    const tokens = module.syntax.tokens;
    const result: InlayHint[] = [];
    let calls = 0;

    for (const call of callsAround(tokens, from, to)) {
        if (calls++ >= MAX_CALLS || isCancelled()) {
            break;
        }

        appendCallHints(module, resolver, tokens, call, from, to, result);
    }

    return result.sort((left, right) =>
        left.position.line - right.position.line ||
        left.position.character - right.position.character);
}

interface IRslCallSite {
    callee: IRslToken;
    /** Индексы первых токенов аргументов. */
    arguments: number[];
    /**
     * Индексы ПОСЛЕДНИХ токенов аргументов, по одному на аргумент.
     *
     * Нужны, чтобы отличить аргумент в одну строку от аргумента в
     * несколько: у второго подсказка стоит в конце, а не в начале.
     */
    ends: number[];
}

/** Открытая скобка: вызов, если перед ней имя, иначе просто группа. */
interface IRslOpenBracket {
    callee?: IRslToken;
    starts: number[];
    ends: number[];
}

/**
 * Вызовы, задевающие видимый участок.
 *
 * Вызов бывает длиннее экрана: начало прокручено вверх, а видны его аргументы.
 * Поэтому обход идёт от начала предложения, в котором начинается участок, и
 * до конца того, которым он кончается. Проход один на все вложенные скобки, а
 * точка с запятой закрывает недописанные: незакрытая скобка не заставляет
 * читать файл до конца.
 */
function* callsAround(
    tokens: readonly IRslToken[],
    from: number,
    to: number
): Generator<IRslCallSite> {
    let index = lowerBoundTokenIndex(tokens, from);
    let open: IRslOpenBracket[] = [];

    for (
        let left = MAX_LOOK_BACK;
        left > 0 && index > 0 && !isSymbol(tokens[index - 1], ";");
        left--
    ) {
        index--;
    }

    for (
        ;
        index < tokens.length && (tokens[index].start < to || open.length > 0);
        index++
    ) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        const current = open[open.length - 1];

        if (OPENING.has(token.raw)) {
            const before = tokens[index - 1];

            open.push({
                callee: token.raw === "(" && before?.kind === "identifier"
                    ? before
                    : undefined,
                starts: isArgumentStart(tokens, index + 1) ? [index + 1] : [],
                ends: []
            });
        } else if (token.raw === ";") {
            open = [];
        } else if (current && token.raw === ",") {
            closeArgument(current, index);

            if (isArgumentStart(tokens, index + 1)) {
                current.starts.push(index + 1);
            }
        } else if (current && CLOSING.has(token.raw)) {
            closeArgument(current, index);
            open.pop();

            if (current.callee && token.raw === ")" && token.end > from) {
                yield {
                    callee: current.callee,
                    arguments: current.starts,
                    ends: current.ends
                };
            }
        }
    }
}

/* Дальше предложения без точек с запятой не бывает: так выглядят данные. */
const MAX_LOOK_BACK = 5000;

/** Аргумент закрывается тем, что стоит перед разделителем. */
function closeArgument(bracket: IRslOpenBracket, index: number): void {
    if (bracket.starts.length > bracket.ends.length) {
        bracket.ends.push(index - 1);
    }
}

function isSymbol(token: IRslToken | undefined, raw: string): boolean {
    return token?.kind === "symbol" && token.raw === raw;
}

const OPENING = new Set(["(", "[", "{"]);
const CLOSING = new Set([")", "]", "}"]);

/** Начинается ли тут аргумент, а не конец списка. */
function isArgumentStart(
    tokens: readonly IRslToken[],
    index: number
): boolean {
    const token = tokens[index];

    return token !== undefined &&
        !(token.kind === "symbol" && CLOSING.has(token.raw));
}

function appendCallHints(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    tokens: readonly IRslToken[],
    call: IRslCallSite,
    from: number,
    to: number,
    result: InlayHint[]
): void {
    /* Имя разрешается, только если хоть один аргумент на экране. */
    if (!call.arguments.some((start, at) =>
        tokens[call.ends[at]].end >= from && tokens[start].start < to)) {
        return;
    }

    const resolved = resolver.resolveAt(
        module.uri,
        module.symbolTree,
        call.callee.start
    );

    if (
        !resolved ||
        (
            resolved.symbol.kind !== CompletionItemKind.Function &&
            resolved.symbol.kind !== CompletionItemKind.Method
        )
    ) {
        return;
    }

    const names = extractParameterLabels(resolved.symbol).map(parameterName);

    /*
     * Аргументов больше, чем параметров.
     *
     * Либо разрешилось не то объявление, либо вызов написан неверно. В обоих
     * случаях подсказок не будет: сообщать об ошибке — не дело подсказки, а
     * приписать чужие имена к аргументам хуже, чем промолчать.
     */
    if (names.length === 0 || call.arguments.length > names.length) {
        return;
    }

    for (let index = 0; index < call.arguments.length; index++) {
        const name = names[index];
        const argument = tokens[call.arguments[index]];

        if (!name || !argument || isObvious(name, tokens, call, index)) {
            continue;
        }

        const last = tokens[call.ends[index]] || argument;
        const starts = module.lex.lineStarts;
        const opening = positionAtOffset(starts, argument.start);
        const closing = positionAtOffset(starts, last.end);

        /*
         * Аргумент в одну строку: подсказка перед ним, как и была.
         * Аргумент в несколько: после последнего его токена — иначе она
         * сдвинула бы вправо весь код, который под ней, и выравнивание
         * перестало бы читаться. Текст файла при этом не меняется:
         * подсказка живёт поверх него.
         */
        const trailing = closing.line > opening.line;
        const at = trailing ? last.end : argument.start;

        /* Аргумент виден частью, а место подсказки — за краем экрана. */
        if (at < from || at >= to) {
            continue;
        }

        result.push({
            position: trailing ? closing : opening,
            label: trailing ? "\u2190 " + name : name + ":",
            kind: InlayHintKind.Parameter,
            paddingLeft: trailing,
            paddingRight: !trailing,
            tooltip: "Имя параметра из объявления " + resolved.symbol.name
        });
    }
}

/**
 * Имя параметра из его записи в сигнатуре.
 *
 * В сигнатуре параметр бывает записан как `Var doc`, `doc: TBFile`, `doc = 0`.
 * Имя — это идентификатор перед типом и значением по умолчанию, без модификатора.
 */
function parameterName(label: string): string {
    const text = label.split("=")[0].split(":")[0].trim();
    const words = text.split(/\s+/).filter(Boolean);
    const last = words[words.length - 1] || "";

    /* Имена в RSL бывают кириллическими: ASCII-шаблон их отбрасывал. */
    return PARAMETER_NAME_PATTERN.test(last) ? last : "";
}

/**
 * Очевидна ли подсказка.
 *
 * Аргумент, записанный тем же именем, что и параметр, в подсказке не
 * нуждается: `Send(document)` при параметре `document`. То же для обращения к
 * полю — `Send(this.document)`: последнее имя цепочки и есть ответ на вопрос
 * «что это за аргумент».
 */
function isObvious(
    name: string,
    tokens: readonly IRslToken[],
    call: IRslCallSite,
    index: number
): boolean {
    const normalized = normalizeIdentifier(name);
    const end = index + 1 < call.arguments.length
        ? call.arguments[index + 1] - 1
        : tokens.length;
    let last = "";

    for (
        let cursor = call.arguments[index];
        cursor < end && cursor < tokens.length;
        cursor++
    ) {
        const token = tokens[cursor];

        if (token.kind === "symbol" && token.raw === ",") {
            break;
        }

        if (token.kind === "symbol" && CLOSING.has(token.raw)) {
            break;
        }

        if (token.kind === "identifier") {
            last = normalizeIdentifier(token.value);
            continue;
        }

        if (token.kind === "symbol" && token.raw === ".") {
            continue;
        }

        /* Аргумент — выражение, а не имя: подсказка небесполезна. */
        return false;
    }

    return last === normalized;
}

function offsetOfLine(
    lineStarts: readonly number[],
    line: number
): number {
    if (line <= 0) {
        return 0;
    }

    return line < lineStarts.length
        ? lineStarts[line]
        : Number.MAX_SAFE_INTEGER;
}
