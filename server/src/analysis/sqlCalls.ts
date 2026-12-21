import { matchingParenIndex, type IRslToken } from "../lexer";
import {
    sqlParameterName,
    UNKNOWN_SQL,
    type ISqlParameter
} from "./sqlBinding";

/**
 * Запуски SQL в файле: какой текст и какие параметры дойдут до сервера.
 *
 * Текст собирают по частям и в ветках, а массив параметров наполняют
 * отдельно, поэтому процедура проходится по порядку выполнения с памятью о
 * значениях переменных. Ветки дают несколько вариантов; что меняется в цикле,
 * передано в чужую процедуру или пришло параметром, считается неизвестным.
 * Угадывать нельзя: ложное предупреждение здесь дороже пропуска.
 */

export type SqlParameterList = readonly ISqlParameter[];

export interface ISqlCall {
    /** Имя вызова: на нём показывается сообщение. */
    token: IRslToken;
    /** Возможные тексты; неизвестный кусок отмечен UNKNOWN_SQL. */
    texts: readonly string[];
    /** Возможные наборы параметров. */
    lists: readonly SqlParameterList[];
}

type Value =
    | { kind: "text"; texts: readonly string[] }
    | { kind: "list"; lists: readonly SqlParameterList[] }
    | {
        kind: "command";
        texts: readonly string[];
        /** undefined — параметры добавлялись неизвестно как. */
        lists: readonly SqlParameterList[] | undefined;
    };

interface IFlow {
    values: Map<string, Value>;
    /** Сюда выполнение не доходит: ветка закончилась RETURN или EXIT. */
    dead: boolean;
}

/** Начало и конец куска потока токенов. */
type Span = readonly [number, number];

/**
 * Процедуры oralib и их копии: текст первым аргументом, массив вторым.
 *
 * Список, а не разбор тела: копии есть в разных модулях, и все повторяют
 * одну подпись.
 */
const RUNNERS = new Set([
    "execsql", "execsqlselect", "existssqlselect", "loansexecsql"
]);
const COMMANDS = new Set(["rsdcommand", "crsdcommand"]);
const RUNNER_STARTS = new Set(
    [...RUNNERS, ...COMMANDS].map(name => name.charCodeAt(0))
);
const PARAMETERS = new Set(["sqlparam", "loanssqlparam"]);
/** Не меняют то, что им передано. */
const READERS = new Set([
    ...RUNNERS, ...COMMANDS, ...PARAMETERS,
    "asize", "makearray", "rsdrecordset", "string", "trsbdataset", "valtype"
]);
const OPENERS = new Set(["if", "while", "for", "with", "macro", "class"]);
const BRANCHES = new Set(["else", "elif", "onerror"]);
const LEAVES = new Set(["return", "exit", "break", "continue"]);
const DECLARATIONS = new Set(["var", "const", "private", "local", "public"]);
const LONGEST_KEYWORD = "continue".length;
/** Вариантов больше — считаем значение неизвестным. */
const MAX_VARIANTS = 24;
const UNKNOWN: readonly string[] = [UNKNOWN_SQL];

/** Обход по частям: одна часть — оператор или процедура верхнего уровня. */
export interface ISqlCallScan {
    /** Сделать часть работы; false — файл закончился. */
    step(): boolean;
    readonly calls: readonly ISqlCall[];
}

export function collectSqlCalls(
    tokens: readonly IRslToken[]
): readonly ISqlCall[] {
    const scan = createSqlCallScan(tokens);

    while (scan?.step()) {
        /* Всё делает step. */
    }

    return scan?.calls || [];
}

/** undefined — в файле нет ни одного запуска SQL. */
export function createSqlCallScan(
    tokens: readonly IRslToken[]
): ISqlCallScan | undefined {
    const starts: number[] = [];

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (
            token.kind === "identifier" && token.raw.length > 6 &&
            isRunnerStart(token.raw.charCodeAt(0))
        ) {
            const name = token.raw.toLowerCase();

            if (RUNNERS.has(name) || COMMANDS.has(name)) {
                starts.push(at);
            }
        }
    }

    return starts.length > 0 ? new SqlFlow(tokens, starts) : undefined;
}

/** Быстрый отсев по первой букве: цикл идёт по всем словам файла. */
function isRunnerStart(code: number): boolean {
    return RUNNER_STARTS.has(code | 0x20);
}

class SqlFlow implements ISqlCallScan {
    readonly calls: ISqlCall[] = [];
    private at = 0;
    private flow: IFlow = { values: new Map(), dead: false };
    /** Начало блока → его END. */
    private readonly ends = new Map<number, number>();
    /** Процедуры и классы этого файла: они видят его общие переменные. */
    private readonly own = new Set<string>();
    /** Слова внутри них; собираются, когда понадобятся. */
    private inside: Set<string> | undefined;
    /** Свои переменные текущей процедуры; остальные ей не принадлежат. */
    private locals = new Set<string>();
    /** Var файла и класса видны и другим процедурам, Var макроса — нет. */
    private inMacro = false;
    /** Из тела цикла выходят раньше: BREAK или CONTINUE. */
    private broken = false;

    constructor(
        private readonly tokens: readonly IRslToken[],
        /** Где в файле упомянут SQL: остальные процедуры не проходятся. */
        private readonly starts: readonly number[]
    ) {
        const open: number[] = [];

        for (let at = 0; at < this.tokens.length; at++) {
            const word = this.keyword(at);

            if (OPENERS.has(word)) {
                open.push(at);

                if (word === "macro" || word === "class") {
                    this.own.add(this.word(
                        word === "class" ? this.afterGroup(at + 1) : at + 1
                    ));
                }
            } else if (word === "end" && open.length > 0) {
                this.ends.set(open.pop() as number, at);
            }
        }

        this.own.delete("");
    }

    step(): boolean {
        const { at, flow } = isBlockEnd(this.keyword(this.at))
            /* Лишний END на верхнем уровне. */
            ? { at: this.at + 1, flow: this.flow }
            : this.next(this.at, this.flow);

        this.at = at;
        this.flow = flow;

        return at < this.tokens.length;
    }

    /** Операторы до END, ELSE или ELIF своего блока. */
    private block(from: number, start: IFlow): { at: number; flow: IFlow } {
        let flow = start;
        let at = from;

        while (at < this.tokens.length && !isBlockEnd(this.keyword(at))) {
            ({ at, flow } = this.next(at, flow));
        }

        return { at, flow };
    }

    /** Один оператор: где он кончился и что после него известно. */
    private next(at: number, flow: IFlow): { at: number; flow: IFlow } {
        switch (this.keyword(at)) {
            case "onerror":
                /* Сюда попадают из любого места: значения неизвестны. */
                return {
                    at: this.afterGroup(at + 1),
                    flow: { values: new Map(), dead: false }
                };
            case "if":
                return this.branches(at, flow);
            case "while":
            case "for":
                return this.loop(at, flow);
            case "with": {
                const body = this.afterGroup(at + 1);

                this.expression(at + 1, body, flow);

                const inner = this.block(body, flow);

                return { at: inner.at + 1, flow: inner.flow };
            }
            case "macro":
            case "class":
                return { at: this.declaration(at, flow), flow };
            default:
                return { at: this.statement(at, flow), flow };
        }
    }

    private branches(from: number, start: IFlow): { at: number; flow: IFlow } {
        const results: IFlow[] = [];
        let flow = start;
        let at = from;

        for (;;) {
            const body = this.afterGroup(at + 1);

            this.expression(at + 1, body, flow);

            const branch = this.block(body, copyOf(flow));

            results.push(branch.flow);
            at = branch.at;

            if (this.keyword(at) === "elif") {
                continue;
            }

            if (this.keyword(at) === "else") {
                ({ at, flow } = this.block(at + 1, copyOf(flow)));
            }

            results.push(flow);
            return { at: at + 1, flow: merge(results) };
        }
    }

    private loop(from: number, start: IFlow): { at: number; flow: IFlow } {
        const inside = copyOf(start);

        /* Что меняется в теле, на входе в него уже может быть другим. */
        this.forgetChanged(from, inside);

        const before = copyOf(start);

        for (const [name, value] of start.values) {
            if (value.kind !== "text" && !inside.values.has(name)) {
                before.values.delete(name);
            }
        }

        const body = this.afterGroup(from + 1);

        this.expression(from + 1, body, inside);

        const outerBroken = this.broken;

        this.broken = false;

        const result = this.block(body, inside);
        /* Тело могло не выполниться ни разу. */
        const flow = merge([before, { ...result.flow, dead: start.dead }]);

        if (this.broken) {
            /* Сюда попадают и с середины тела, со значениями оттуда. */
            this.forgetChanged(from, flow);
        }

        this.broken = outerBroken;

        return { at: result.at + 1, flow };
    }

    /** Процедура или класс: у них свои переменные. */
    private declaration(at: number, outer: IFlow): number {
        const end = this.ends.get(at) ?? this.tokens.length - 1;

        this.forgetChanged(at, outer);

        for (let inside = at; this.locals.size > 0 && inside < end; inside++) {
            /* Вложенная процедура может менять их при каждом вызове. */
            this.locals.delete(this.word(inside));
        }

        if (!this.starts.some(start => start > at && start < end)) {
            return end + 1;
        }

        /* `class (База) Имя (…)` и `macro Имя (…): Тип`. */
        const parameters = this.afterGroup(at + 1) + 1;
        let body = this.afterGroup(parameters);
        const { locals, inMacro } = this;

        this.locals = new Set();
        this.inMacro = this.keyword(at) === "macro";

        for (let inside = parameters; inside < body; inside++) {
            this.locals.add(this.word(inside));
        }

        if (this.symbol(body, ":")) {
            body += 2;
        }

        const after = this.block(body, { values: new Map(), dead: false }).at;

        this.locals = locals;
        this.inMacro = inMacro;

        return after + 1;
    }

    /** Забыть всё, что блок с началом в этой точке может изменить. */
    private forgetChanged(from: number, flow: IFlow): void {
        if (flow.values.size === 0) {
            return;
        }

        const end = this.ends.get(from) ?? this.tokens.length;

        for (let at = from; at < end; at++) {
            const name = this.word(at);
            const value = name ? flow.values.get(name) : undefined;

            if (value && (
                value.kind !== "text" ||
                this.symbol(at + 1, "=") ||
                this.symbol(at - 1, "@")
            )) {
                flow.values.delete(name);
            }
        }
    }

    private statement(from: number, flow: IFlow): number {
        const word = this.keyword(from);
        const end = this.statementEnd(from);

        this.expression(from, end, flow);

        if (LEAVES.has(word)) {
            flow.dead = true;
            this.broken ||= word === "break" || word === "continue";
        } else if (DECLARATIONS.has(word)) {
            let start = from + 1;

            while (DECLARATIONS.has(this.keyword(start))) {
                start++;
            }

            for (const span of this.split(start, end)) {
                if (this.inMacro) {
                    this.locals.add(this.word(span[0]));
                }

                this.assign(span, flow, true);
            }
        } else {
            this.assign([from, end], flow, false);
        }

        return Math.max(end, from + 1);
    }

    /** До `;`, а если её забыли — до следующего ключевого слова. */
    private statementEnd(from: number): number {
        let depth = 0;

        for (let at = from; at < this.tokens.length; at++) {
            const token = this.tokens[at];

            if (token.kind === "symbol") {
                if (token.raw === "(") {
                    depth++;
                } else if (token.raw === ")") {
                    depth--;
                } else if (token.raw === ";" && depth <= 0) {
                    return at;
                }
            } else if (at > from && depth <= 0) {
                const word = this.keyword(at);

                if (
                    word === "end" || OPENERS.has(word) || BRANCHES.has(word)
                ) {
                    return at;
                }
            }
        }

        return this.tokens.length;
    }

    /** `имя = …`, `Var имя: Тип = …`, `имя[…] = …`, `cmd.CmdText = …`. */
    private assign([from, to]: Span, flow: IFlow, declared: boolean): void {
        const name = this.word(from);

        if (!name) {
            return;
        }

        const equals = this.find("=", from, to);

        if (equals < 0) {
            if (declared) {
                flow.values.delete(name);
            }

            return;
        }

        if (equals === from + 1 || this.symbol(from + 1, ":")) {
            const value = this.value(equals + 1, to, flow);

            if (to === equals + 2 && value && value.kind !== "text") {
                /* Массив один на два имени: по старому за ним не уследить. */
                flow.values.delete(this.word(equals + 1));
            }

            this.store(flow, name, value);
            return;
        }

        const old = flow.values.get(name);

        if (old?.kind === "list") {
            const lists = this.withElement(old.lists, name, from, equals, to);

            this.store(flow, name, lists && { kind: "list", lists });
        } else if (
            old?.kind === "command" && this.word(from + 2) === "cmdtext"
        ) {
            this.store(flow, name, {
                kind: "command",
                texts: this.text(equals + 1, to, flow),
                /* Остаются ли параметры прежнего текста, неизвестно. */
                lists: old.lists?.every(list => list.length === 0)
                    ? old.lists
                    : undefined
            });
        }
    }

    private store(flow: IFlow, name: string, value: Value | undefined): void {
        if (value) {
            flow.values.set(name, value);
        } else {
            flow.values.delete(name);
        }
    }

    /** Массив после `params[…] = SqlParam(…)` или `params.size = 0`. */
    private withElement(
        lists: readonly SqlParameterList[],
        name: string,
        from: number,
        equals: number,
        to: number
    ): readonly SqlParameterList[] | undefined {
        const member = this.symbol(from + 1, ".") ? this.word(from + 2) : "";

        if (member === "size") {
            return to === equals + 2 && this.tokens[equals + 1].raw === "0"
                ? [[]]
                : undefined;
        }

        if (member && member !== "value") {
            return undefined;
        }

        const open = member ? from + 3 : from + 1;
        const index = this.tokens.slice(open + 1, equals - 1)
            .map(token => token.raw.toLowerCase()).join("");
        const parameter = this.parameter(equals + 1);

        if (index === name + ".size" || index === `asize(${name})`) {
            return lists.map(list => [...list, parameter]);
        }

        if (!/^\d{1,3}$/u.test(index)) {
            return undefined;
        }

        return lists.map(list => {
            const next = [...list];

            while (next.length < Number(index)) {
                next.push({ value: "" });
            }

            next[Number(index)] = parameter;
            return next;
        });
    }

    /** Все вызовы внутри выражения: запуски SQL и то, что меняет значения. */
    private expression(from: number, to: number, flow: IFlow): void {
        for (let at = from; at < to; at++) {
            const name = this.word(at);

            if (name && this.own.has(name)) {
                /* Скобок у вызова может и не быть: `Build;`. */
                this.forgetShared(flow);
            }

            if (!name || !this.symbol(at + 1, "(")) {
                continue;
            }

            const close = matchingParenIndex(this.tokens, at + 1);

            if (close < 0) {
                return;
            }

            if (this.symbol(at - 1, ".")) {
                this.method(at, name, close, flow);
            } else if (RUNNERS.has(name)) {
                const [text, list] = this.split(at + 2, close);

                if (text) {
                    this.report(
                        at,
                        this.text(text[0], text[1], flow),
                        list ? this.list(list[0], list[1], flow) : [[]],
                        flow
                    );
                }
            } else if (!READERS.has(name)) {
                this.passed(at + 2, close, flow);
            }
        }
    }

    /** Процедура файла могла изменить всё, что не принадлежит текущей. */
    private forgetShared(flow: IFlow): void {
        for (const name of flow.values.keys()) {
            if (!this.locals.has(name) && this.usedInside(name)) {
                flow.values.delete(name);
            }
        }
    }

    /** Упомянуто ли имя в какой-нибудь процедуре или классе файла. */
    private usedInside(name: string): boolean {
        if (!this.inside) {
            this.inside = new Set();

            for (let at = 0; at < this.tokens.length; at++) {
                const word = this.keyword(at);

                if (word === "macro" || word === "class") {
                    const end = this.ends.get(at) ?? this.tokens.length;

                    for (; at < end; at++) {
                        this.inside.add(this.word(at));
                    }
                }
            }
        }

        return this.inside.has(name);
    }

    private method(at: number, name: string, close: number, flow: IFlow): void {
        const owner = this.symbol(at - 3, ".") ? "" : this.word(at - 2);
        const value = owner ? flow.values.get(owner) : undefined;

        if (value?.kind === "command" && name === "addparam") {
            /* `AddParam(имя, направление, значение)`. */
            const parameter = this.named(this.split(at + 2, close), 2);

            flow.values.set(owner, {
                ...value,
                lists: value.lists?.map(list => [...list, parameter])
            });
        } else if (value?.kind === "command" && name === "execute") {
            /* `cmd.Execute(a, b)` передаёт значения сам. */
            if (close === at + 2) {
                this.report(at, value.texts, value.lists, flow);
            }
        } else if (
            value && value.kind !== "text" &&
            name !== "value" && name !== "param"
        ) {
            flow.values.delete(owner);
        }

        this.passed(at + 2, close, flow);
    }

    /** Массив и команду чужая процедура может изменить, строку — через `@`. */
    private passed(from: number, to: number, flow: IFlow): void {
        for (const [first, last] of this.split(from, to)) {
            const reference = this.symbol(first, "@");
            const name = last - first <= 2
                ? this.word(reference ? first + 1 : first)
                : "";
            const value = name ? flow.values.get(name) : undefined;

            if (value && (value.kind !== "text" || reference)) {
                flow.values.delete(name);
            }
        }
    }

    private report(
        at: number,
        texts: readonly string[],
        lists: readonly SqlParameterList[] | undefined,
        flow: IFlow
    ): void {
        if (lists && !flow.dead) {
            this.calls.push({ token: this.tokens[at], texts, lists });
        }
    }

    private value(from: number, to: number, flow: IFlow): Value | undefined {
        const name = this.word(from);

        if (COMMANDS.has(name) && this.isCall(from, to)) {
            /* `RsdCommand(текст)` или `RsdCommand(соединение, текст)`. */
            const text = this.split(from + 2, to - 1).pop();

            return {
                kind: "command",
                texts: text ? this.text(text[0], text[1], flow) : [""],
                lists: [[]]
            };
        }

        const lists = name === "null" ? undefined : this.list(from, to, flow);

        if (lists) {
            return { kind: "list", lists };
        }

        const texts = this.text(from, to, flow);

        return texts.every(text => text === UNKNOWN_SQL)
            ? undefined
            : { kind: "text", texts };
    }

    /** Массив параметров; undefined — его состав неизвестен. */
    private list(
        from: number,
        to: number,
        flow: IFlow
    ): readonly SqlParameterList[] | undefined {
        const name = this.word(from);
        const single = to === from + 1;

        if (
            from >= to ||
            (single && (name === "null" || name === "tarray")) ||
            (name === "tarray" && to === from + 3 && this.isCall(from, to))
        ) {
            return [[]];
        }

        if (single) {
            const value = name ? flow.values.get(name) : undefined;

            return value?.kind === "list" ? value.lists : undefined;
        }

        if (name !== "makearray" || !this.isCall(from, to)) {
            return undefined;
        }

        const parts = this.split(from + 2, to - 1);

        return parts.every(([first]) => PARAMETERS.has(this.word(first)))
            ? [parts.map(([first]) => this.parameter(first))]
            : undefined;
    }

    /** Параметр из `SqlParam("имя", значение, …)`. */
    private parameter(at: number): ISqlParameter {
        const close = PARAMETERS.has(this.word(at)) &&
            this.symbol(at + 1, "(")
            ? matchingParenIndex(this.tokens, at + 1)
            : -1;

        return close < 0
            ? { value: "" }
            : this.named(this.split(at + 2, close), 1);
    }

    private named(args: readonly Span[], valueAt: number): ISqlParameter {
        const name = args[0] && this.tokens[args[0][0]];
        const value = args[valueAt];

        return {
            name: name?.kind === "string"
                ? sqlParameterName(name.value) || undefined
                : undefined,
            /* Значения нет — его зададут потом, и оно ни с чем не совпадёт. */
            value: value
                ? this.tokens.slice(value[0], value[1])
                    .map(token => token.raw.toLowerCase()).join(" ")
                : `${name?.start}`
        };
    }

    /** Возможные значения строкового выражения. */
    private text(from: number, to: number, flow: IFlow): readonly string[] {
        const parts: (readonly string[])[] = [];
        let start = from;

        for (;;) {
            const plus = this.find("+", start, to);

            parts.push(this.operand(start, plus < 0 ? to : plus, flow));

            if (plus < 0) {
                return joined(parts);
            }

            start = plus + 1;
        }
    }

    private operand(from: number, to: number, flow: IFlow): readonly string[] {
        if (from >= to) {
            return UNKNOWN;
        }

        const token = this.tokens[from];

        /* Соседние литералы RSL склеивает сам. */
        if (token.kind === "string") {
            const parts = this.tokens.slice(from, to);

            return parts.every(part => part.kind === "string")
                ? [parts.map(part => part.value).join("")]
                : UNKNOWN;
        }

        if (to === from + 1) {
            const value = flow.values.get(this.word(from));

            return token.kind === "number"
                ? [token.raw]
                : value?.kind === "text" ? value.texts : UNKNOWN;
        }

        if (this.word(from) === "string" && this.isCall(from, to)) {
            return joined(this.split(from + 2, to - 1)
                .map(([first, last]) => this.text(first, last, flow)));
        }

        return this.symbol(from, "(") &&
            matchingParenIndex(this.tokens, from) === to - 1
            ? this.text(from + 1, to - 1, flow)
            : UNKNOWN;
    }

    /** Занимает ли вызов весь промежуток. */
    private isCall(from: number, to: number): boolean {
        return this.symbol(from + 1, "(") &&
            matchingParenIndex(this.tokens, from + 1) === to - 1;
    }

    /** Части между запятыми верхнего уровня. */
    private split(from: number, to: number): Span[] {
        const parts: Span[] = [];
        let start = from;

        while (start < to) {
            const comma = this.find(",", start, to);

            parts.push([start, comma < 0 ? to : comma]);

            if (comma < 0) {
                break;
            }

            start = comma + 1;
        }

        return parts;
    }

    /** Знак вне скобок; -1 — его нет. */
    private find(raw: string, from: number, to: number): number {
        let depth = 0;

        for (let at = from; at < to; at++) {
            const token = this.tokens[at];

            if (token.kind !== "symbol") {
                continue;
            }

            if (depth === 0 && token.raw === raw) {
                return at;
            }

            if (token.raw === "(" || token.raw === "[") {
                depth++;
            } else if (token.raw === ")" || token.raw === "]") {
                depth--;
            }
        }

        return -1;
    }

    private afterGroup(at: number): number {
        const close = this.symbol(at, "(")
            ? matchingParenIndex(this.tokens, at)
            : -1;

        return close < 0 ? at : close + 1;
    }

    private symbol(at: number, raw: string): boolean {
        const token = this.tokens[at];

        return token?.kind === "symbol" && token.raw === raw;
    }

    private word(at: number): string {
        const token = this.tokens[at];

        return token?.kind === "identifier" ? token.raw.toLowerCase() : "";
    }

    /** Слово, если это не имя члена: `rs.End` блока не закрывает. */
    private keyword(at: number): string {
        const token = this.tokens[at];

        return token?.kind === "identifier" &&
            token.raw.length <= LONGEST_KEYWORD &&
            !this.symbol(at - 1, ".")
            ? token.raw.toLowerCase()
            : "";
    }
}

function isBlockEnd(word: string): boolean {
    return word === "end" || word === "else" || word === "elif";
}

function copyOf(flow: IFlow): IFlow {
    return { values: new Map(flow.values), dead: flow.dead };
}

/** Все сочетания частей; слишком много — текст неизвестен. */
function joined(parts: readonly (readonly string[])[]): readonly string[] {
    let result: readonly string[] = [""];

    for (const part of parts) {
        result = part.length === 1
            ? result.map(text => text + part[0])
            : [...new Set(result.flatMap(text =>
                part.map(next => text + next)))];

        if (result.length > MAX_VARIANTS) {
            return UNKNOWN;
        }
    }

    return result;
}

/** Значения после ветвления: из всех веток, до конца которых доходят. */
function merge(flows: readonly IFlow[]): IFlow {
    const live = flows.filter(flow => !flow.dead);

    if (live.length <= 1) {
        return live[0] || { values: new Map(), dead: true };
    }

    const values = new Map<string, Value>();

    for (const name of new Set(live.flatMap(flow => [...flow.values.keys()]))) {
        const merged = mergeValues(live.map(flow => flow.values.get(name)));

        if (merged) {
            values.set(name, merged);
        }
    }

    return { values, dead: false };
}

function mergeValues(
    values: readonly (Value | undefined)[]
): Value | undefined {
    if (values.every(value => value === values[0])) {
        return values[0];
    }

    const texts: string[] = [];
    const lists: SqlParameterList[] = [];
    const kinds = new Set<string>();
    let listsKnown = true;

    for (const value of values) {
        /* Нет значения — в этой ветке текст неизвестен. */
        kinds.add(value?.kind ?? "text");
        texts.push(...(value && value.kind !== "list" ? value.texts : UNKNOWN));

        if (value && value.kind !== "text" && value.lists) {
            lists.push(...value.lists);
        } else {
            listsKnown = false;
        }
    }

    if (kinds.size > 1) {
        return undefined;
    }

    const allTexts = variants(texts, text => text) || UNKNOWN;
    const allLists = listsKnown
        ? variants(lists, list => JSON.stringify(list))
        : undefined;

    if (kinds.has("text")) {
        return { kind: "text", texts: allTexts };
    }

    return kinds.has("command")
        ? { kind: "command", texts: allTexts, lists: allLists }
        : allLists && { kind: "list", lists: allLists };
}

function variants<T>(
    items: readonly T[],
    keyOf: (item: T) => string
): readonly T[] | undefined {
    const unique = new Map(items.map(item => [keyOf(item), item]));

    return unique.size > MAX_VARIANTS ? undefined : [...unique.values()];
}
