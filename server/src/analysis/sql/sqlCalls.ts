import { matchingParenIndex, type IRslToken } from "../../parsing/lexer";
import {
    sqlParameterName,
    UNKNOWN_SQL,
    type ISqlParameter
} from "./sqlBinding";
import { PURE_CALLS } from "../callEffects";
import { SHOWS_TEXT } from "../shownText";
import {
    SQL_COMMANDS,
    SQL_RECORDSETS,
    SQL_RUNNERS,
    type RslSqlRunner
} from "./sqlRunnerBody";
import { gluedPlaces, gluedWord } from "./sqlMistakes";

/**
 * Запуски SQL в файле: какой текст и какие параметры дойдут до сервера.
 *
 * Текст собирают по частям и в ветках, а массив параметров наполняют
 * отдельно, поэтому процедура проходится по порядку выполнения с памятью о
 * значениях переменных. Ветки дают несколько вариантов, и каждый помнит, из
 * какой он ветки: текст из IF с параметрами из ELSE не встретится. Что
 * меняется в цикле, передано в чужую процедуру или пришло параметром,
 * считается неизвестным.
 * Угадывать нельзя: ложное предупреждение здесь дороже пропуска.
 */

export type SqlParameterList = readonly ISqlParameter[];

export interface ISqlCall {
    /** Имя вызова: на нём показывается сообщение. */
    token: IRslToken;
    /** Все возможные тексты, даже если параметры неизвестны. */
    texts: readonly string[];
    /** Текст и параметры, которые могут встретиться вместе. */
    cases: readonly ISqlCase[];
    /** throw = false, а результат никто не читает: ошибки не увидят. */
    silent: boolean;
}

export interface ISqlCase {
    /** Неизвестный кусок отмечен UNKNOWN_SQL. */
    text: string;
    list: SqlParameterList;
}

/** Через какую ветку каждого IF прошло выполнение: начало IF → номер. */
type Arms = ReadonlyMap<number, number>;

interface IVariant<T> {
    value: T;
    arms: Arms;
    /** У текста — где слова могли слипнуться; см. Seams. */
    seams?: Seams;
    /** У текста — последний кусок: следующий может к нему прилипнуть. */
    tail?: string;
}

/**
 * Подозрительные стыки внутри значения строки.
 *
 * Стык принадлежит тексту, который из него получился, а не файлу: такая же
 * пара слов бывает и в другом запросе. Дерево, а не список: склейка из тысячи
 * кусков не копирует его тысячу раз.
 */
type Seams =
    | ISeam
    | { left?: Seams; right?: Seams; shift: number };

type Texts = readonly IVariant<string>[];
type Lists = readonly IVariant<SqlParameterList>[];

type Value =
    | { kind: "text"; texts: Texts }
    | { kind: "list"; lists: Lists }
    | {
        kind: "command";
        texts: Texts;
        /** undefined — параметры добавлялись неизвестно как. */
        lists: Lists | undefined;
    };

/** Обход с остановками: в любом месте, а не только между процедурами. */
type Walk<T> = Generator<void, T, void>;

interface IFlow {
    values: Map<string, Value>;
    /** Сюда выполнение не доходит: ветка закончилась RETURN или EXIT. */
    dead: boolean;
}

/** Где кончился разобранный кусок и что после него известно. */
interface IPlace {
    at: number;
    flow: IFlow;
}

/** Начало и конец куска потока токенов. */
type Span = readonly [number, number];

/** Для чего читают переменную. */
interface IUses {
    /** Отдают в MsgBox и подобные. */
    isShown: boolean;
    /** Всё остальное: там текст могут и выполнить. */
    isUsed: boolean;
}

const RUNNER_STARTS = new Set(
    [...SQL_RUNNERS, ...SQL_COMMANDS].map(name => name.charCodeAt(0))
);
const PARAMETERS = new Set(["sqlparam", "loanssqlparam"]);
/** Не меняют то, что им передано. */
const READERS = new Set([
    ...SQL_RUNNERS, ...SQL_COMMANDS, ...PARAMETERS,
    "asize", "makearray", "rsdrecordset", "string", "trsbdataset", "valtype"
]);
const OPENERS = new Set(["if", "while", "for", "with", "macro", "class"]);
const BRANCHES = new Set(["else", "elif", "onerror"]);
const LEAVES = new Set(["return", "exit", "break", "continue"]);
const DECLARATIONS = new Set(["var", "const", "private", "local", "public"]);
const LONGEST_KEYWORD = "continue".length;
/** Операторов за шаг: чаще — дороже сам обход, реже — длиннее пауза. */
const STEP = 16;
/** Вариантов больше — считаем значение неизвестным. */
const MAX_VARIANTS = 24;
const NO_ARMS: Arms = new Map();
const UNKNOWN: Texts = always(UNKNOWN_SQL);
const NO_PARAMETERS: Lists = always([]);

/** Обход по частям: одна часть — несколько операторов, см. STEP. */
export interface ISqlCallScan {
    /** Сделать часть работы; false — файл закончился. */
    step(): boolean;
    readonly calls: readonly ISqlCall[];
    /** Элементы массива параметров, заданные заново до отправки запроса. */
    readonly overwritten: readonly IOverwrittenParameter[];
    /** Стыки строк, на которых слово запроса слиплось с соседним. */
    readonly glued: readonly IGluedSql[];
}

export interface IGluedSql {
    /** Строка, перед которой потерян пробел. */
    token: IRslToken;
    /** Что получилось: `t_legalformfrom`. */
    word: string;
    /** Таким запрос не выполнится; нет — слово может быть и частью имени. */
    isCertain: boolean;
}

/** Стык в тексте, судьба которого ещё не известна. */
type ISeam = Omit<IGluedSql, "isCertain"> & { at: number };

export interface IOverwrittenParameter {
    /** Имя массива в повторном присваивании. */
    token: IRslToken;
    index: number;
}

/**
 * Запрос по самому тексту, куда бы его ни передали: проект запускает SQL и
 * через свои обёртки. Команда в начале и таблица RS-Bank в обычном сообщении
 * вместе не встречаются.
 */
const QUERY = /^\s*(?:select|insert|update|delete|merge)\s[^]*_dbt/iu;
const isQuery = (text: string): boolean => QUERY.test(text);

/** undefined — в файле нет ни запусков SQL, ни подозрительных стыков. */
export function createSqlCallScan(
    tokens: readonly IRslToken[],
    /** Как запускает SQL процедура с этим именем: оно бывает и у своей. */
    runnerAt: (name: IRslToken) => RslSqlRunner | undefined = () => "parameters"
): ISqlCallScan | undefined {
    const starts: number[] = [];

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind === "string") {
            if (seamAt(tokens, at)) {
                starts.push(at);
            }

            continue;
        }

        if (
            token.kind === "identifier" && token.raw.length > 6 &&
            isRunnerStart(token.raw.charCodeAt(0))
        ) {
            const name = token.raw.toLowerCase();

            if (SQL_RUNNERS.has(name) || SQL_COMMANDS.has(name)) {
                starts.push(at);
            }
        }
    }

    return starts.length > 0 ? new SqlFlow(tokens, starts, runnerAt) : undefined;
}

/** Могло ли слово слипнуться на стыке этой строки со следующей. */
function seamAt(tokens: readonly IRslToken[], at: number): boolean {
    const plus = tokens[at + 1];
    const next = plus?.kind === "symbol" && plus.raw === "+"
        ? tokens[at + 2] : plus;

    return next?.kind === "string" &&
        gluedWord(tokens[at].value, next.value) !== undefined;
}

/** Быстрый отсев по первой букве: цикл идёт по всем словам файла. */
function isRunnerStart(code: number): boolean {
    return RUNNER_STARTS.has(code | 0x20);
}

class SqlFlow implements ISqlCallScan {
    readonly calls: ISqlCall[] = [];
    readonly overwritten: IOverwrittenParameter[] = [];
    readonly glued: IGluedSql[] = [];
    /** О них уже сказано: один кусок попадает и в несколько запросов. */
    private readonly reported = new Map<IRslToken, IGluedSql>();
    /** Собранные тексты с подозрительными стыками: см. keepSeams. */
    private readonly assembled = new Map<Seams, string>();
    private readonly keptSeams = new WeakSet<Seams>();
    /** Ушедшие куда-то как есть: дописанный текст их не заменяет. */
    private readonly usedSeams = new WeakSet<Seams>();
    /** Где задан параметр, ещё не ушедший в запрос. */
    private readonly pending = new Map<ISqlParameter, number>();
    private readonly walk = this.file();
    /** Сколько операторов пройдено. */
    private passedBy = 0;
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
    /** Где живут переменные этого места; у класса они видны и снаружи. */
    private scope: Span | undefined;
    /** Начало области → что в ней делают с переменными. */
    private readonly uses = new Map<number, Map<string, IUses>>();
    /** Из тела цикла выходят раньше: BREAK или CONTINUE. */
    private broken = false;

    constructor(
        private readonly tokens: readonly IRslToken[],
        /** Где в файле упомянут SQL: остальные процедуры не проходятся. */
        private readonly starts: readonly number[],
        private readonly runnerAt: (
            name: IRslToken
        ) => RslSqlRunner | undefined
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
        this.scope = [0, this.tokens.length];
    }

    step(): boolean {
        return !this.walk.next().done;
    }

    private *file(): Walk<void> {
        let at = 0;
        let flow: IFlow = { values: new Map(), dead: false };

        while (at < this.tokens.length) {
            ({ at, flow } = yield* this.block(at, flow));
            /* Лишний END на верхнем уровне. */
            at++;
        }

        for (const [seams, value] of this.assembled) {
            if (isQuery(value)) {
                this.findGlued([{ value, seams, arms: NO_ARMS }]);
            }

            yield;
        }
    }

    /** Операторы до END, ELSE или ELIF своего блока. */
    private *block(from: number, start: IFlow): Walk<IPlace> {
        let flow = start;
        let at = from;

        while (at < this.tokens.length && !isBlockEnd(this.keyword(at))) {
            ({ at, flow } = yield* this.next(at, flow));

            if (++this.passedBy % STEP === 0) {
                yield;
            }
        }

        return { at, flow };
    }

    /** Один оператор: где он кончился и что после него известно. */
    private *next(at: number, flow: IFlow): Walk<IPlace> {
        switch (this.keyword(at)) {
            case "onerror":
                /* Сюда попадают из любого места: значения неизвестны. */
                return {
                    at: this.afterGroup(at + 1),
                    flow: { values: new Map(), dead: false }
                };
            case "if":
                return yield* this.branches(at, flow);
            case "while":
            case "for":
                return yield* this.loop(at, flow);
            case "with": {
                const body = this.afterGroup(at + 1);

                this.expression(at + 1, body, flow);

                const inner = yield* this.block(body, flow);

                return { at: inner.at + 1, flow: inner.flow };
            }
            case "macro":
            case "class":
                return { at: yield* this.declaration(at, flow), flow };
            default:
                return { at: this.statement(at, flow), flow };
        }
    }

    private *branches(from: number, start: IFlow): Walk<IPlace> {
        const results: IFlow[] = [];
        let flow = start;
        let at = from;

        for (;;) {
            const body = this.afterGroup(at + 1);

            this.expression(at + 1, body, flow);

            const branch = yield* this.block(body, copyOf(flow));

            results.push(branch.flow);
            at = branch.at;

            if (this.keyword(at) === "elif") {
                continue;
            }

            if (this.keyword(at) === "else") {
                ({ at, flow } = yield* this.block(
                    at + 1, copyOf(flow)
                ));
            }

            results.push(flow);
            return { at: at + 1, flow: merge(results, from) };
        }
    }

    private *loop(from: number, start: IFlow): Walk<IPlace> {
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

        const result = yield* this.block(body, inside);
        /* Тело могло не выполниться ни разу. */
        const flow = merge([before, {
            values: withoutArmsAfter(from, result.flow.values),
            dead: start.dead
        }]);

        if (this.broken) {
            /* Сюда попадают и с середины тела, со значениями оттуда. */
            this.forgetChanged(from, flow);
        }

        this.broken = outerBroken;

        return { at: result.at + 1, flow };
    }

    /** Процедура или класс: у них свои переменные. */
    private *declaration(at: number, outer: IFlow): Walk<number> {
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
        const { locals, inMacro, scope } = this;

        this.locals = new Set();
        this.inMacro = this.keyword(at) === "macro";
        this.scope = this.inMacro ? [at, end] : undefined;

        for (let inside = parameters; inside < body; inside++) {
            this.locals.add(this.word(inside));
        }

        if (this.symbol(body, ":")) {
            body += 2;
        }

        const { at: after } = yield* this.block(
            body, { values: new Map(), dead: false }
        );

        this.locals = locals;
        this.inMacro = inMacro;
        this.scope = scope;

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
            this.use(this.text(from + 1, end, flow));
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
            const value = this.value(equals + 1, to, flow, name);

            if (to === equals + 2 && value && value.kind !== "text") {
                /* Массив один на два имени: по старому за ним не уследить. */
                flow.values.delete(this.word(equals + 1));
            }

            this.store(flow, name, value);
            return;
        }

        const old = flow.values.get(name);

        if (old?.kind === "list") {
            const lists = this.withElement(
                old.lists,
                name,
                [from, to],
                equals,
                flow
            );

            this.store(flow, name, lists && { kind: "list", lists });
        } else if (
            old?.kind === "command" && this.word(from + 2) === "cmdtext"
        ) {
            this.store(flow, name, {
                kind: "command",
                texts: this.text(equals + 1, to, flow),
                /* Остаются ли параметры прежнего текста, неизвестно. */
                lists: old.lists?.every(list => list.value.length === 0)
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
        lists: Lists,
        name: string,
        [from, to]: Span,
        equals: number,
        flow: IFlow
    ): Lists | undefined {
        const member = this.symbol(from + 1, ".") ? this.word(from + 2) : "";

        if (member === "size") {
            return to === equals + 2 && this.tokens[equals + 1].raw === "0"
                ? NO_PARAMETERS
                : undefined;
        }

        if (member && member !== "value") {
            return undefined;
        }

        const open = member ? from + 3 : from + 1;
        const index = this.tokens.slice(open + 1, equals - 1)
            .map(token => token.raw.toLowerCase()).join("");
        const parameter = this.parameter(equals + 1, flow);

        if (index === name + ".size" || index === `asize(${name})`) {
            return withParameter(lists, parameter);
        }

        if (!/^\d{1,3}$/u.test(index)) {
            return undefined;
        }

        if (!flow.dead && lists.length > 0 && lists.every(({ value }) =>
            this.isLost(value[Number(index)], parameter, from))) {
            this.overwritten.push({
                token: this.tokens[from], index: Number(index)
            });
        }

        this.pending.set(parameter, from);

        return lists.map(({ value, arms }) => {
            const next = [...value];

            while (next.length < Number(index)) {
                next.push({ value: "" });
            }

            next[Number(index)] = parameter;
            return { value: next, arms };
        });
    }

    /**
     * Прежний параметр задан тут же и никуда не ушёл.
     *
     * Только в сплошном коде: в ветке заменяют значение по умолчанию.
     */
    private isLost(
        old: ISqlParameter | undefined,
        next: ISqlParameter,
        at: number
    ): boolean {
        const from = old && this.pending.get(old);

        /* То же имя — это уже параметр следующего запроса. */
        if (from === undefined || !next.name || !old?.name ||
            old.name === next.name) {
            return false;
        }

        for (let place = from; place < at; place++) {
            const word = this.keyword(place);

            if (isBlockEnd(word) || OPENERS.has(word) || BRANCHES.has(word)) {
                return false;
            }
        }

        return true;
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
            const runner = SQL_RUNNERS.has(name) && !this.symbol(at - 1, ".")
                ? this.runnerAt(this.tokens[at]) : undefined;

            if (close < 0) {
                return;
            }

            if (this.symbol(at - 1, ".")) {
                this.method(at, name, close, flow);
            } else if (runner) {
                const [text, list, fails] = this.split(at + 2, close);

                if (text) {
                    /* Откуда берёт параметры процедура без списка, неизвестно. */
                    const takesList = runner === "parameters";

                    this.report(
                        at,
                        this.text(text[0], text[1], flow),
                        !takesList
                            ? undefined
                            : list
                                ? this.list(list[0], list[1], flow)
                                : NO_PARAMETERS,
                        flow,
                        /* Вызов — весь оператор: результат отброшен. */
                        takesList && at === from && close === to - 1 &&
                            fails?.[1] === fails?.[0] + 1 &&
                            this.word(fails[0]) === "false"
                    );
                }
            } else if (SQL_COMMANDS.has(name)) {
                /* `RsdRecordset(RsdCommand(…))`: в переменную команда не попадёт. */
                this.value(at, close + 1, flow);
            } else if (SQL_RECORDSETS.has(name)) {
                this.split(at + 2, close).forEach(([first, last]) =>
                    this.use(this.text(first, last, flow)));
            } else if (this.isShow(name)) {
                continue;
            } else if (!READERS.has(name) || SQL_RUNNERS.has(name)) {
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

    private isShow(name: string): boolean {
        return SHOWS_TEXT.has(name) && !this.own.has(name);
    }

    /** Собранное в переменной видит только пользователь либо никто. */
    private isOnlyShown(name: string): boolean {
        if (!this.scope || this.inMacro && !this.locals.has(name)) {
            return false;
        }

        let uses = this.uses.get(this.scope[0]);

        if (!uses) {
            uses = this.usesIn(this.scope);
            this.uses.set(this.scope[0], uses);
        }

        const use = uses.get(name);

        /* Переменную файла прочтёт и подключивший его. */
        return !use?.isUsed && (this.inMacro || use?.isShown === true);
    }

    private usesIn([from, to]: Span): Map<string, IUses> {
        const result = new Map<string, IUses>();
        const calls: { close: number; isShow: boolean }[] = [];
        /** Переменная, которой присваивают в этом операторе. */
        let target = "";
        /** Оператор — `Var a, b = 1;`: имена после запятых объявлены. */
        let declares = false;

        for (let at = from; at < to; at++) {
            const name = this.word(at);

            while (calls.length > 0 && calls[calls.length - 1].close < at) {
                calls.pop();
            }

            if (!name) {
                if (this.symbol(at, ";")) {
                    target = "";
                    declares = false;
                }

                continue;
            }

            const isMember = this.symbol(at - 1, ".");

            if (this.symbol(at + 1, "(")) {
                const isPure = !isMember && PURE_CALLS.has(name) &&
                    !this.own.has(name);

                calls.push({
                    close: matchingParenIndex(this.tokens, at + 1),
                    /* `MsgBox(String(sql))` тоже только показывает. */
                    isShow: isPure
                        ? calls[calls.length - 1]?.isShow === true
                        : !isMember && this.isShow(name)
                });
            }

            if (isMember) {
                continue;
            }

            declares ||= DECLARATIONS.has(this.keyword(at));

            const isDeclared = declares && calls.length === 0 && (
                this.symbol(at - 1, ",") || DECLARATIONS.has(this.keyword(at - 1))
            );

            if (this.symbol(at + 1, "=") || isDeclared) {
                target = name;
                continue;
            }

            /* `sql = sql + …` текст никуда не отдаёт. */
            if (name === target && calls.length === 0) {
                continue;
            }

            const use = result.get(name) || { isShown: false, isUsed: false };

            if (calls[calls.length - 1]?.isShow) {
                use.isShown = true;
            } else {
                use.isUsed = true;
            }

            result.set(name, use);
        }

        return result;
    }

    private method(at: number, name: string, close: number, flow: IFlow): void {
        const owner = this.symbol(at - 3, ".") ? "" : this.word(at - 2);
        const value = owner ? flow.values.get(owner) : undefined;

        if (value?.kind === "command" && name === "addparam") {
            /* `AddParam(имя, направление, значение)`. */
            const parameter = this.named(
                this.split(at + 2, close),
                2,
                flow
            );

            flow.values.set(owner, {
                ...value,
                lists: value.lists && withParameter(value.lists, parameter)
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
            /* Запрос собран прямо в аргументе чужой процедуры. */
            if (this.tokens[first].kind === "string" && last > first + 1) {
                this.use(this.text(first, last, flow));
            }

            const reference = this.symbol(first, "@");
            const name = last - first <= 2
                ? this.word(reference ? first + 1 : first)
                : "";
            const value = name ? flow.values.get(name) : undefined;

            if (value?.kind === "text" && !this.isOnlyShown(name)) {
                this.use(value.texts);
            }

            if (value && (value.kind !== "text" || reference)) {
                flow.values.delete(name);
            }
        }
    }

    private report(
        at: number,
        texts: Texts,
        lists: Lists | undefined,
        flow: IFlow,
        silent = false
    ): void {
        if (flow.dead) {
            return;
        }

        for (const { value } of lists || []) {
            value.forEach(parameter => this.pending.delete(parameter));
        }

        this.findGlued(texts);

        this.calls.push({
            token: this.tokens[at],
            texts: texts.map(text => text.value),
            cases: texts.flatMap(text => (lists || [])
                .filter(list => together(text.arms, list.arms))
                .map(list => ({ text: text.value, list: list.value }))),
            silent
        });
    }

    /** Какие из подозрительных стыков попали в текст запроса. */
    private findGlued(texts: Texts): void {
        /** Стык → что он сделал с каждым из возможных текстов. */
        const found = new Map<IRslToken, {
            word: string;
            isBroken: boolean;
            isSuspicious: boolean;
        }>();

        for (const { value, seams } of texts) {
            const places = placesOf(seams).filter(({ token }) =>
                !this.reported.get(token)?.isCertain);

            if (places.length === 0) {
                continue;
            }

            const stateOf = gluedPlaces(value);

            for (const { token, word, at } of places) {
                const state = stateOf(at);
                const known = found.get(token);

                found.set(token, {
                    word,
                    isBroken: state === "broken" && known?.isBroken !== false,
                    isSuspicious: state !== undefined ||
                        known?.isSuspicious === true
                });
            }
        }

        for (const [token, { word, isBroken, isSuspicious }] of found) {
            if (!isSuspicious) {
                continue;
            }

            const known = this.reported.get(token);

            if (known) {
                known.isCertain ||= isBroken;
            } else {
                const item = { token, word, isCertain: isBroken };

                this.reported.set(token, item);
                this.glued.push(item);
            }
        }
    }

    /** Текст отдали как есть: его проверят, даже если потом допишут. */
    private use(texts: Texts): void {
        for (const { value, seams } of texts) {
            if (seams) {
                this.keepSeams([{ value, seams, arms: NO_ARMS }]);
                this.usedSeams.add(seams);
            }
        }
    }

    /**
     * Запомнить текст до конца файла: он может уйти не в известный запуск.
     *
     * Запрос дописывают десятками операторов, и проверять его после каждого
     * значило бы всякий раз читать его сначала. Поэтому дописанный текст
     * заменяет тот, с которого начинается, и проверяется один, готовый.
     */
    private keepSeams(texts: Texts): void {
        for (const { value, seams } of texts) {
            if (!seams) {
                continue;
            }

            let start: Seams | undefined = seams;

            while (start && !this.keptSeams.has(start)) {
                start = "token" in start ? undefined : start.left;
            }

            if (start && !this.usedSeams.has(start)) {
                this.assembled.delete(start);
            }

            this.keptSeams.add(seams);
            this.assembled.set(seams, value);
        }
    }

    private value(
        from: number,
        to: number,
        flow: IFlow,
        /** Переменная, которой достанется значение. */
        owner = ""
    ): Value | undefined {
        const name = this.word(from);

        if (SQL_COMMANDS.has(name) && this.isCall(from, to)) {
            /* `RsdCommand(текст)` или `RsdCommand(соединение, текст)`. */
            const text = this.split(from + 2, to - 1).pop();
            const texts = text
                ? this.text(text[0], text[1], flow)
                : always("");

            /* Команду отдают и RsdRecordset: там её запуска не видно. */
            this.findGlued(texts);

            return {
                kind: "command",
                texts,
                lists: NO_PARAMETERS
            };
        }

        const lists = name === "null" ? undefined : this.list(from, to, flow);

        if (lists) {
            return { kind: "list", lists };
        }

        const texts = this.text(from, to, flow);

        if (!owner || !this.isOnlyShown(owner)) {
            this.keepSeams(texts);
        }

        return texts.every(text => text.value === UNKNOWN_SQL)
            ? undefined
            : { kind: "text", texts };
    }

    /** Массив параметров; undefined — его состав неизвестен. */
    private list(
        from: number,
        to: number,
        flow: IFlow
    ): Lists | undefined {
        const name = this.word(from);
        const single = to === from + 1;

        if (
            from >= to ||
            (single && (name === "null" || name === "tarray")) ||
            (name === "tarray" && to === from + 3 && this.isCall(from, to))
        ) {
            return NO_PARAMETERS;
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
            ? always(parts.map(([first]) => this.parameter(first, flow)))
            : undefined;
    }

    /** Параметр из `SqlParam("имя", значение, …)`. */
    private parameter(at: number, flow: IFlow): ISqlParameter {
        const close = PARAMETERS.has(this.word(at)) &&
            this.symbol(at + 1, "(")
            ? matchingParenIndex(this.tokens, at + 1)
            : -1;

        return close < 0
            ? { value: "" }
            : this.named(this.split(at + 2, close), 1, flow);
    }

    private named(
        args: readonly Span[],
        valueAt: number,
        flow: IFlow
    ): ISqlParameter {
        const names = args[0] ? this.text(args[0][0], args[0][1], flow) : [];
        const value = args[valueAt];
        const same = names.every(name => name.value === names[0].value);

        return {
            /* `"p" + i` и имя, разное в разных ветках, неизвестны. */
            name: names[0] && same && !names[0].value.includes(UNKNOWN_SQL)
                ? sqlParameterName(names[0].value) || undefined
                : undefined,
            /* Значения нет — его зададут потом, и оно ни с чем не совпадёт. */
            value: value
                ? this.tokens.slice(value[0], value[1])
                    .map(token => token.kind === "string"
                        ? token.raw
                        : token.raw.toLowerCase()).join(" ")
                : `${args[0]?.[0]}`
        };
    }

    /** Возможные значения строкового выражения. */
    private text(from: number, to: number, flow: IFlow): Texts {
        const parts: Texts[] = [];
        const firsts: IRslToken[] = [];
        let start = from;

        for (;;) {
            const plus = this.find("+", start, to);

            parts.push(this.operand(start, plus < 0 ? to : plus, flow));
            firsts.push(this.tokens[start]);

            if (plus < 0) {
                return joined(parts, firsts);
            }

            start = plus + 1;
        }
    }

    private operand(from: number, to: number, flow: IFlow): Texts {
        if (from >= to) {
            return UNKNOWN;
        }

        const token = this.tokens[from];

        /* Соседние литералы RSL склеивает сам. */
        if (token.kind === "string") {
            const parts = this.tokens.slice(from, to);

            return parts.every(part => part.kind === "string")
                ? joined(parts.map(part => always(part.value)), parts)
                : UNKNOWN;
        }

        /* `ExecSql([delete from t])`: текст в квадратных скобках — как есть. */
        if (token.kind === "square" && to === from + 1) {
            return always(token.raw.slice(1, -1));
        }

        if (to === from + 1) {
            const value = flow.values.get(this.word(from));

            return token.kind === "number"
                ? always(token.raw)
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

/** Значение, которое от веток не зависит. */
function always<T>(value: T): readonly IVariant<T>[] {
    return [{ value, arms: NO_ARMS }];
}

/** Могли ли оба значения получиться за один проход. */
function together(left: Arms, right: Arms): boolean {
    for (const [branch, arm] of left) {
        if ((right.get(branch) ?? arm) !== arm) {
            return false;
        }
    }

    return true;
}

function withParameter(lists: Lists, parameter: ISqlParameter): Lists {
    return lists.map(({ value, arms }) =>
        ({ value: [...value, parameter], arms }));
}

/** Подозрительные стыки по порядку, с местами в готовом тексте. */
function placesOf(seams: Seams | undefined): ISeam[] {
    const result: ISeam[] = [];
    const queue = seams ? [{ seams, shift: 0 }] : [];

    for (let next = queue.pop(); next; next = queue.pop()) {
        const { seams: item, shift } = next;

        if ("token" in item) {
            result.push({ ...item, at: item.at + shift });
            continue;
        }

        if (item.right) {
            queue.push({ seams: item.right, shift: shift + item.shift });
        }

        if (item.left) {
            queue.push({ seams: item.left, shift });
        }
    }

    return result;
}

/** Склеить два текста; token — если второй написан строкой прямо здесь. */
function glue(
    left: IVariant<string>,
    right: IVariant<string>,
    token: IRslToken | undefined
): Omit<IVariant<string>, "arms"> {
    const at = left.value.length;
    const word = token?.kind === "string"
        ? gluedWord(left.tail ?? left.value, right.value) : undefined;
    const before = left.seams;
    const after = right.seams;
    /*
     * Каждому тексту — свои стыки, даже если новых не прибавилось: по ним
     * keepSeams отличает дописанный текст от того, который продолжили.
     */
    let seams = at > 0 && right.value && (before || after)
        ? { left: before, right: after, shift: at } : before || after;

    if (word) {
        seams = { left: seams, right: { token: token!, word, at }, shift: 0 };
    }

    return {
        value: left.value + right.value,
        seams,
        tail: right.tail ?? right.value
    };
}

/** Все сочетания частей; слишком много — текст неизвестен. */
function joined(
    parts: readonly Texts[],
    /** Первые токены частей: по ним показывают место склейки. */
    firsts: readonly IRslToken[] = []
): Texts {
    if (parts.length === 1) {
        return parts[0];
    }

    let result: Texts = always("");

    for (const [at, part] of parts.entries()) {
        const next = variants(result.flatMap(left => part
            .filter(right => together(left.arms, right.arms))
            .map(right => ({
                ...glue(left, right, firsts[at]),
                arms: right.arms.size === 0
                    ? left.arms
                    : new Map([...left.arms, ...right.arms])
            }))), text => text);

        if (!next || next.length === 0) {
            return UNKNOWN;
        }

        result = next;
    }

    return result;
}

/**
 * Значения после ветвления: из всех веток, до конца которых доходят.
 *
 * `branch` — начало IF: по нему варианты помнят свою ветку.
 */
function merge(flows: readonly IFlow[], branch?: number): IFlow {
    const live = flows
        .map((flow, arm) => ({ ...flow, arm }))
        .filter(flow => !flow.dead);

    if (live.length === 0) {
        return { values: new Map(), dead: true };
    }

    if (live.length === 1) {
        return { values: live[0].values, dead: false };
    }

    const values = new Map<string, Value>();

    for (const name of new Set(live.flatMap(flow => [...flow.values.keys()]))) {
        const merged = mergeValues(live.map(flow =>
            [flow.values.get(name), flow.arm] as const), branch);

        if (merged) {
            values.set(name, merged);
        }
    }

    return { values, dead: false };
}

function mergeValues(
    values: readonly (readonly [Value | undefined, number])[],
    branch: number | undefined
): Value | undefined {
    if (values.every(([value]) => value === values[0][0])) {
        return values[0][0];
    }

    const texts: IVariant<string>[] = [];
    const lists: IVariant<SqlParameterList>[] = [];
    const kinds = new Set<string>();
    let listsKnown = true;

    for (const [value, arm] of values) {
        const mark = <T>({ arms, ...item }: IVariant<T>): IVariant<T> => ({
            ...item,
            arms: branch === undefined
                ? arms
                : new Map([...arms, [branch, arm]])
        });

        /* Нет значения — в этой ветке текст неизвестен. */
        kinds.add(value?.kind ?? "text");
        texts.push(...(value && value.kind !== "list" ? value.texts : UNKNOWN)
            .map(mark));

        if (value && value.kind !== "text" && value.lists) {
            lists.push(...value.lists.map(mark));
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

/**
 * Разные варианты; undefined — их слишком много.
 *
 * Одинаковое значение из разных веток остаётся несколькими вариантами: слить
 * их значит забыть ветки, и появятся сочетания, которых в коде нет. Сливаются
 * они, только когда вариантов набралось больше предела, и помнят тогда то, в
 * чём сходятся.
 */
function variants<T>(
    items: readonly IVariant<T>[],
    keyOf: (item: T) => string
): readonly IVariant<T>[] | undefined {
    if (items.length <= MAX_VARIANTS) {
        /* Повторы безвредны, а искать их дорого. */
        return items;
    }

    const keys = items.map(item => keyOf(item.value));
    const distinct = new Map(items.map((item, at) =>
        [`${[...item.arms].join(";")}|${keys[at]}`, item]));

    if (distinct.size <= MAX_VARIANTS) {
        return [...distinct.values()];
    }

    const unique = new Map<string, IVariant<T>>();

    for (const [at, { arms, ...item }] of items.entries()) {
        const key = keys[at];
        const known = unique.get(key);

        unique.set(key, {
            ...item,
            arms: known
                ? new Map([...arms].filter(([branch, arm]) =>
                    known.arms.get(branch) === arm))
                : arms
        });
    }

    return unique.size > MAX_VARIANTS ? undefined : [...unique.values()];
}

/**
 * Забыть ветки внутри цикла: на другом проходе ветка могла быть другой, и
 * текст с параметрами собираются из разных.
 */
function withoutArmsAfter(
    from: number,
    values: ReadonlyMap<string, Value>
): Map<string, Value> {
    const inside = (variant: IVariant<unknown>): boolean =>
        [...variant.arms.keys()].some(branch => branch > from);
    const strip = <T>({ arms, ...item }: IVariant<T>): IVariant<T> => ({
        ...item,
        arms: new Map([...arms].filter(([branch]) => branch <= from))
    });
    const result = new Map<string, Value>();

    for (const [name, value] of values) {
        const texts = value.kind === "list" ? [] : value.texts;
        const lists = value.kind === "text" ? [] : value.lists || [];

        if (!texts.some(inside) && !lists.some(inside)) {
            result.set(name, value);
        } else if (value.kind === "text") {
            result.set(name, { kind: "text", texts: texts.map(strip) });
        } else if (value.kind === "list") {
            result.set(name, { kind: "list", lists: lists.map(strip) });
        } else {
            result.set(name, {
                kind: "command",
                texts: texts.map(strip),
                lists: value.lists?.map(strip)
            });
        }
    }

    return result;
}
