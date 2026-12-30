import { matchingParenIndex, type IRslToken } from "../../parsing/lexer";
import {
    sqlParameterName,
    UNKNOWN_SQL,
    type ISqlParameter
} from "./sqlBinding";
import { openBracketBefore } from "../codeUnits";
import { decideCondition, type Operand } from "./sqlCondition";
import { gluedPlaces, gluedWord } from "./sqlMistakes";
import {
    SQL_COMMANDS,
    SQL_DIRECT,
    SQL_RECORDSETS,
    SQL_RUNNERS,
    sqlRunnerByName,
    type RslSqlRunner
} from "./sqlNames";
import { withoutExtraParens } from "./sqlParens";
import {
    BLOCK_OPENERS,
    DECLARATION_WORDS,
    sqlTextUsesOf,
    type ISqlTextUses
} from "./sqlTextUses";
import {
    always,
    commandOf,
    copyOf,
    joined,
    merge,
    NO_ARMS,
    NO_PARAMETERS,
    placesOf,
    together,
    UNKNOWN,
    withinArms,
    withoutArmsAfter,
    withParameter,
    type ICommand,
    type IFlow,
    type IReference,
    type Lists,
    type Seams,
    type SqlParameterList,
    type Texts,
    type Value
} from "./sqlValues";

/**
 * Запуски SQL в файле: какой текст и какие параметры дойдут до сервера.
 *
 * Текст собирают по частям и в ветках, а массив параметров наполняют
 * отдельно, поэтому процедура проходится по порядку выполнения с памятью о
 * значениях переменных, см. sqlValues. Что меняется в цикле, передано в чужую
 * процедуру или пришло параметром, считается неизвестным.
 * Угадывать нельзя: ложное предупреждение здесь дороже пропуска.
 *
 * Запуск — это `ExecSql(…)`, `CRsdCommand(…)`, `cmd.Execute` и RsdRecordset
 * или TRsbDataSet. Набор по команде запрос сам не выполняет: он уйдёт при
 * первом чтении, а до него команду вправе дополнить и выполнить сами. Поэтому
 * запуском набор становится, когда его читают или когда процедура кончилась.
 * Текст и параметры могут остаться неизвестными, но сам запуск в список
 * попадает: по нему отчёт о качестве считает запросы. Один набор могут прочесть
 * в нескольких ветках, тогда в списке он несколько раз с одним местом.
 */

export interface ISqlCall {
    /** Имя вызова, у команды — Execute: на нём показывается сообщение. */
    token: IRslToken;
    /** Все возможные тексты, даже если параметры неизвестны. */
    texts: readonly string[];
    /** Текст и параметры, которые могут встретиться вместе. */
    cases: readonly ISqlCase[];
    /** throw = false, а результат никто не читает: ошибки не увидят. */
    silent: boolean;
    /** Набор здесь создали и точно не читали: запрос в базу не уйдёт. */
    isUnread: boolean;
}

export interface ISqlCase {
    /** Неизвестный кусок отмечен UNKNOWN_SQL. */
    text: string;
    list: SqlParameterList;
}

/** Обход с остановками: в любом месте, а не только между процедурами. */
export type Walk<T> = Generator<void, T, void>;

/** Где кончился разобранный кусок и что после него известно. */
interface IPlace {
    at: number;
    flow: IFlow;
}

/** Начало и конец куска потока токенов. */
type Span = readonly [number, number];

/** Имена, с которых начинается запуск. */
const RUN_NAMES = new Set([
    ...SQL_RUNNERS, ...SQL_COMMANDS, ...SQL_DIRECT, ...SQL_RECORDSETS
]);
const RUNNER_STARTS = new Set(
    [...RUN_NAMES].map(name => name.charCodeAt(0))
);
const PARAMETERS = new Set(["sqlparam", "loanssqlparam"]);
/** Не меняют то, что им передано. */
const READERS = new Set([
    ...RUN_NAMES, ...PARAMETERS, "asize", "makearray", "string", "valtype"
]);
const BRANCHES = new Set(["else", "elif", "onerror"]);
const LEAVES = new Set(["return", "exit", "break", "continue"]);
/** Члены команды, от которых ни текст, ни число параметров не меняется. */
const KEEPS_COMMAND = new Set([
    "execute", "value", "param", "paramcount", "nullconversion", "connection",
    "geterrorstring", "close"
]);
/** Члены массива, которые его не меняют. */
const READS_LIST = new Set(["value", "size"]);
/** Скобка после них — не вызов. */
const CONDITION_WORDS = new Set([
    "if", "elif", "while", "for", "and", "or", "not", "return"
]);
/** Члены набора, до которых запрос уже выполнен. */
const READS_RECORDSET = new Set([
    "open", "movenext", "next", "movefirst", "movelast", "moveprev",
    "moveprevious", "move", "value", "fld", "reccount", "refresh", "eof"
]);
/** Запроса не выполняют: `rs.Close`, `rs.Command`. */
const LEAVES_UNREAD = new Set(["close", "command"]);
/** Показывают набор сами, параметров к его команде не добавляют. */
const SHOWS_RECORDSET = new Set(["runscroll", "gotoscroll", "updatescroll"]);
/** Имя встречается в нескольких процедурах или в классе. */
const SHARED = -1;
/** Обход идёт в классе: его поля меняет любой метод, и текущий тоже. */
const IN_CLASS = -2;
const LONGEST_KEYWORD = "continue".length;
/** Операторов за шаг: чаще — дороже сам обход, реже — длиннее пауза. */
const STEP = 16;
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

/** Команда в выражении: `cmd`, `rs.Command` или их другое имя. */
interface ICommandPlace {
    /** Под какими именами она лежит в IFlow. */
    names: readonly string[];
    /** Первый токен после неё. */
    end: number;
}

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
    /** Что делает с текстом процедура с этим именем: оно бывает и у своей. */
    runnerAt: (name: IRslToken) => RslSqlRunner | undefined =
    name => sqlRunnerByName(name.raw.toLowerCase())
): ISqlCallScan | undefined {
    const first = nextSqlStart(tokens, 0);

    if (first === tokens.length) {
        return undefined;
    }

    /* До первого упоминания SQL смотреть второй раз незачем. */
    const code = withoutExtraParens(tokens);
    const starts: number[] = [];

    for (
        let at = nextSqlStart(code, code === tokens ? first : 0);
        at < code.length;
        at = nextSqlStart(code, at + 1)
    ) {
        starts.push(at);
    }

    return new SqlFlow(code, starts, runnerAt);
}

/** Ближайшее упоминание SQL; нет его — длина файла. */
function nextSqlStart(tokens: readonly IRslToken[], from: number): number {
    for (let at = from; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind === "string"
            ? seamAt(tokens, at)
            : token.kind === "identifier" && token.raw.length > 6 &&
                isRunnerStart(token.raw.charCodeAt(0)) &&
                RUN_NAMES.has(token.raw.toLowerCase())) {
            return at;
        }
    }

    return tokens.length;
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

/** Наследник отвечает, что делает с текстом тело процедуры: sqlRunnerBody. */
export class SqlFlow implements ISqlCallScan {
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
    protected readonly ends = new Map<number, number>();
    /** Процедуры и классы этого файла: они видят его общие переменные. */
    private readonly own = new Set<string>();
    /**
     * Слова внутри них и процедура, где слово стоит; SHARED — их несколько.
     * Собираются, когда понадобятся.
     */
    private inside: Record<"used" | "changed", Map<string, number>> | undefined;
    /** Процедура верхнего уровня, внутри которой идёт обход. */
    private unit: number | undefined;
    private unitName = "";
    /** Свои переменные текущей процедуры; остальные ей не принадлежат. */
    private locals = new Set<string>();
    /** Var файла и класса видны и другим процедурам, Var макроса — нет. */
    private inMacro = false;
    /**
     * Переменные, в которых бывала команда, даже если какая — уже неизвестно:
     * её создают до цикла, а выполняют в нём.
     */
    private commands = new Set<string>();
    /** Набор → под какими именами лежит его команда. */
    private readonly recordsets = new Map<number, readonly string[]>();
    /** Наборы, которые, возможно, прочли там, где этого не видно. */
    private readonly escaped = new Set<number>();
    /** Где в файле каждое слово; собирается, когда понадобится. */
    private mentions: Map<string, number[]> | undefined;
    /** Начало самого внешнего из циклов, внутри которых идёт обход. */
    private outerLoop: number | undefined;
    /** Конец процедуры, внутри которой идёт обход. */
    private unitEnd: number;
    /** Запуски, о которых уже сказано, что их параметры неизвестны. */
    private readonly unclear = new Set<number>();
    /** Команд, переехавших под скрытое имя: своё у них заняли. */
    private moved = 0;
    private readonly uses: ISqlTextUses;
    /** Из тела цикла выходят раньше: BREAK или CONTINUE. */
    private broken = false;

    constructor(
        protected readonly tokens: readonly IRslToken[],
        /** Где в файле упомянут SQL: остальные процедуры не проходятся. */
        private readonly starts: readonly number[],
        private readonly runnerAt: (
            name: IRslToken
        ) => RslSqlRunner | undefined
    ) {
        const open: number[] = [];

        this.uses = sqlTextUsesOf(tokens, runnerAt);
        this.unitEnd = tokens.length;

        for (let at = 0; at < this.tokens.length; at++) {
            const word = this.keyword(at);

            if (BLOCK_OPENERS.has(word)) {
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

        this.settle(flow);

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
                /* Набор могли не успеть прочесть, а прочтут его уже здесь. */
                for (let inside = at; inside < this.unitEnd; inside++) {
                    this.escape(inside, flow);
                }

                this.settle(flow);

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
                /* `with (cmd) AddParam(…); end;` — имени команды там нет. */
                this.share([at + 2, body - 1], flow);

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

            const isTrue = this.decide(at + 2, body - 1, flow);
            const branch = yield* this.block(body, {
                ...copyOf(flow), dead: flow.dead || isTrue === false
            });

            if (isTrue) {
                flow = { ...copyOf(flow), dead: true };
            }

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
            return { at: at + 1, flow: this.merged(results, from) };
        }
    }

    protected *loop(from: number, start: IFlow): Walk<IPlace> {
        const body = this.afterGroup(from + 1);

        /* `while (rs.MoveNext)`: первый раз читают до всех изменений в теле. */
        for (let at = from + 1; at < body; at++) {
            this.touch(at, start);
        }

        const inside = copyOf(start);

        /* Что меняется в теле, на входе в него уже может быть другим. */
        this.forgetChanged(from, inside);

        const before = copyOf(start);

        for (const [name, value] of start.values) {
            if (value.kind !== "text" && !inside.values.has(name)) {
                before.values.delete(name);
            }
        }

        this.expression(from + 1, body, inside);

        const { broken: outerBroken, outerLoop } = this;

        this.broken = false;
        this.outerLoop ??= from;

        const result = yield* this.block(body, inside);

        this.outerLoop = outerLoop;

        /* Набор, созданный в теле, прочтёт условие на следующем шаге. */
        for (let at = from + 1; at < body && !result.flow.dead; at++) {
            this.touch(at, result.flow);
        }

        /* Тело могло не выполниться ни разу. */
        const flow = this.merged([before, {
            values: withoutArmsAfter(from, result.flow.values),
            dead: start.dead
        }], from, true);

        if (this.broken) {
            /* Сюда попадают и с середины тела, со значениями оттуда. */
            this.forgetChanged(from, flow);
        }

        this.broken = outerBroken;

        return { at: result.at + 1, flow };
    }

    /** Верно ли условие при любых данных: `if (false)`. */
    protected decide(
        from: number, to: number, flow: IFlow
    ): boolean | undefined {
        return decideCondition(this.tokens, from, to, (first, last) =>
            last === first + 1 ? this.constant(first, flow) : undefined);
    }

    protected constant(at: number, _flow: IFlow): Operand {
        const word = this.word(at);

        return word === "true" || word === "false"
            ? word === "true"
            : word === "null"
                ? "null"
                : this.tokens[at].kind === "number"
                    ? Number(this.tokens[at].raw) : undefined;
    }

    /** Что известно после веток IF или после цикла с началом в этой точке. */
    protected merged(
        flows: readonly IFlow[], from: number, isLoop = false
    ): IFlow {
        return merge(flows, isLoop ? undefined : from);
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
        const {
            locals, inMacro, commands, unit, unitName, unitEnd, outerLoop
        } = this;

        this.unitEnd = end;
        this.outerLoop = undefined;
        this.locals = new Set();
        this.commands = new Set(commands);
        this.inMacro = this.keyword(at) === "macro";

        if (unit === undefined) {
            this.unit = this.inMacro ? at : IN_CLASS;
            this.unitName = this.inMacro ? this.word(at + 1) : "";
        }

        for (let inside = parameters; inside < body; inside++) {
            this.locals.add(this.word(inside));
        }

        if (this.symbol(body, ":")) {
            body += 2;
        }

        const values = this.given(at);

        for (const [name, value] of values) {
            if (value.kind === "command") {
                this.commands.add(name);
            }
        }

        const { at: after, flow } = yield* this.block(
            body, { values, dead: false }
        );

        this.settle(flow);

        this.locals = locals;
        this.inMacro = inMacro;
        this.commands = commands;
        this.unit = unit;
        this.unitName = unitName;
        this.unitEnd = unitEnd;
        this.outerLoop = outerLoop;

        return after + 1;
    }

    /** Что известно о параметрах процедуры, пока её тело не прочитано. */
    protected given(_macro: number): Map<string, Value> {
        return new Map();
    }

    /** Забыть всё, что блок с началом в этой точке может изменить. */
    protected forgetChanged(from: number, flow: IFlow): void {
        if (flow.values.size === 0) {
            return;
        }

        const end = this.ends.get(from) ?? this.tokens.length;

        for (let at = from; at < end; at++) {
            const name = this.word(at);
            const value = name ? flow.values.get(name) : undefined;

            if (value?.kind === "command" || value?.kind === "reference") {
                this.forgetCommand(at, name, value, flow);
            } else if (value && (
                this.symbol(at + 1, "=") ||
                this.symbol(at - 1, "@") ||
                value.kind === "list" && this.changesList(at)
            )) {
                flow.values.delete(name);
            }
        }
    }

    /** Меняется ли здесь массив: `params[0] = …`, `Fill(params)`, `q = params`. */
    private changesList(at: number): boolean {
        let end = at + 1;

        /* `params.value(i).value`: всё, что относится к массиву. */
        while (this.symbol(end, ".") || this.symbol(end, "(") ||
            this.symbol(end, "[")) {
            if (this.symbol(end, ".")) {
                if (end === at + 1 &&
                    !READS_LIST.has(this.word(end + 1))) {
                    return true;
                }

                end += 2;
                continue;
            }

            const close = this.symbol(end, "(")
                ? matchingParenIndex(this.tokens, end)
                : this.find("]", end + 1, this.tokens.length);

            if (close < 0) {
                return true;
            }

            end = close + 1;
        }

        if (this.symbol(end, "=")) {
            return true;
        }

        if (end > at + 1) {
            return false;
        }

        const open = openBracketBefore(this.tokens, at);
        const called = this.word(open - 1);

        return open < 0
            ? this.symbol(at - 1, "=")
            : called !== "" && !CONDITION_WORDS.has(called) &&
                !this.keepsList(called);
    }

    /** Не меняет ли эта процедура переданный ей массив. */
    protected keepsList(name: string): boolean {
        return READERS.has(name);
    }

    /** То же о команде: выполнять её и менять значения можно сколько угодно. */
    private forgetCommand(
        at: number, name: string, value: ICommand | IReference, flow: IFlow
    ): void {
        if (this.symbol(at - 1, ".")) {
            return;
        }

        if (this.symbol(at + 1, "=") || this.symbol(at - 1, "@")) {
            if (value.kind === "reference") {
                flow.values.delete(name);
            } else {
                this.lose(name, flow);
            }

            return;
        }

        const place = this.commandAt(at, flow);

        if (!place) {
            /* Набор: `Fill(rs)` доберётся до команды через `rs.Command`. */
            if (value.kind === "reference" && !this.symbol(at + 1, ".") &&
                !SHOWS_RECORDSET.has(this.word(at - 2))) {
                this.change(value.names, flow, withUnknownList);
            }
        } else if (!this.symbol(place.end, ".")) {
            if (!SQL_RECORDSETS.has(this.word(at - 2))) {
                this.change(place.names, flow, withUnknownList);
            }
        } else if (this.word(place.end + 1) === "cmdtext") {
            place.names.forEach(known => this.lose(known, flow));
        } else if (!KEEPS_COMMAND.has(this.word(place.end + 1))) {
            this.change(place.names, flow, withUnknownList);
        }
    }

    /** Изменить команды под этими именами. */
    protected change(
        names: readonly string[] | undefined,
        flow: IFlow,
        change: (command: ICommand) => ICommand
    ): void {
        for (const name of names || []) {
            const command = flow.values.get(name);

            if (command?.kind === "command") {
                flow.values.set(name, change(command));
            }
        }
    }

    /** Команда, упомянутая в этом месте. */
    protected commandAt(at: number, flow: IFlow): ICommandPlace | undefined {
        const name = this.symbol(at - 1, ".") ? "" : this.word(at);
        const value = name ? flow.values.get(name) : undefined;

        if (value?.kind === "reference") {
            return !value.isRecordset
                ? { names: value.names, end: at + 1 }
                : this.symbol(at + 1, ".") && this.word(at + 2) === "command"
                    ? { names: value.names, end: at + 3 } : undefined;
        }

        if (!value && this.commands.has(name)) {
            /* Какая теперь здесь команда, неизвестно, но это команда. */
            flow.values.set(name, commandOf(UNKNOWN, undefined));
        } else if (value?.kind !== "command") {
            return undefined;
        }

        return { names: [name], end: at + 1 };
    }

    /** То же, если команда занимает весь промежуток. */
    protected commandIn(
        [from, to]: Span, flow: IFlow
    ): readonly string[] | undefined {
        const place = this.commandAt(from, flow);

        return place?.end === to ? place.names : undefined;
    }

    private statement(from: number, flow: IFlow): number {
        const word = this.keyword(from);
        const end = this.statementEnd(from);

        this.expression(from, end, flow);

        if (LEAVES.has(word)) {
            this.use(this.text(from + 1, end, flow));

            if (end === from + 2) {
                /* `return rs`: прочтёт его уже вызвавший. */
                this.read(this.recordsetAt(from + 1, flow), flow);
                /* `return cmd`: и выполнит её он же. */
                this.share([from + 1, end], flow);
            }

            this.settle(flow);
            flow.dead = true;
            this.broken ||= word === "break" || word === "continue";
        } else if (DECLARATION_WORDS.has(word)) {
            let start = from + 1;

            while (DECLARATION_WORDS.has(this.keyword(start))) {
                start++;
            }

            for (const span of this.split(start, end)) {
                if (this.inMacro) {
                    this.locals.add(this.word(span[0]));
                }

                /* `Var rs = RsdRecordset(sql), found = rs.MoveNext;`. */
                for (let at = span[0]; at < span[1]; at++) {
                    this.touch(at, flow);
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

                if (word === "end" || BLOCK_OPENERS.has(word) ||
                    BRANCHES.has(word)) {
                    return at;
                }
            }
        }

        return this.tokens.length;
    }

    /** `имя = …`, `Var имя: Тип = …`, `имя[…] = …`, `cmd.CmdText = …`. */
    protected assign([from, to]: Span, flow: IFlow, declared: boolean): void {
        const name = this.word(from);

        if (!name) {
            return;
        }

        const equals = this.find("=", from, to);

        if (equals < 0) {
            if (declared) {
                this.store(flow, name, undefined);
            }

            return;
        }

        if (equals === from + 1 || this.symbol(from + 1, ":")) {
            const value = this.value(equals + 1, to, flow, from);

            if (to === equals + 2 && value?.kind === "list" &&
                this.word(equals + 1) !== "tarray") {
                /* Массив один на два имени: за обоими не уследить. */
                const isAlone = this.isLastUse(equals + 1);

                flow.values.delete(this.word(equals + 1));
                this.store(flow, name, isAlone ? value : undefined);
                return;
            }

            this.store(flow, name, value);
            return;
        }

        /* `this.cmd = cmd`: дальше её меняют и под другим именем. */
        this.share([equals + 1, to], flow);
        this.escaped.add(equals + 1);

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
            return;
        }

        const place = this.commandAt(from, flow);

        if (place && equals === place.end + 2 &&
            this.word(place.end + 1) === "cmdtext") {
            const texts = place.names.length === 1
                ? this.text(equals + 1, to, flow) : UNKNOWN;

            this.change(place.names, flow, command => ({
                ...command,
                texts,
                /* Остаются ли параметры прежнего текста, неизвестно. */
                lists: hasParameters(command) ? undefined : command.lists
            }));
        }
    }

    /** Не встретится ли эта переменная снова: дальше или в другом месте. */
    private isLastUse(at: number): boolean {
        const name = this.word(at);

        if (!this.locals.has(name) && this.isInside(name, this.unit)) {
            /* Общую переменную меняют и другие процедуры. */
            return false;
        }

        this.mentions ??= this.collectMentions();

        const places = this.mentions.get(name) || [];
        /* В цикле дойдут и до того, что стоит выше. */
        const from = this.outerLoop ?? at;

        return !places.some(place =>
            place !== at && place >= from && place < this.unitEnd &&
            !this.symbol(place - 1, "."));
    }

    private collectMentions(): Map<string, number[]> {
        const result = new Map<string, number[]>();

        for (let at = 0; at < this.tokens.length; at++) {
            const name = this.word(at);
            const places = name ? result.get(name) : undefined;

            if (places) {
                places.push(at);
            } else if (name) {
                result.set(name, [at]);
            }
        }

        return result;
    }

    /** До этого значения теперь доберутся и там, где имени не видно. */
    protected share(span: Span, flow: IFlow): void {
        const name = span[1] === span[0] + 1 ? this.word(span[0]) : "";

        if (flow.values.get(name)?.kind === "list") {
            flow.values.delete(name);
            return;
        }

        this.change(
            this.commandIn(span, flow) ||
                (name ? this.recordsetAt(span[0], flow) : undefined),
            flow,
            withUnknownList
        );
    }

    private store(
        flow: IFlow, name: string, value: Value | undefined
    ): void {
        const old = flow.values.get(name);
        const kept = old?.kind === "command"
            ? this.moveAway(name, old, value, flow) : value;

        if (kept?.kind === "command") {
            this.commands.add(name);
        }

        if (kept) {
            flow.values.set(name, kept);
        } else {
            flow.values.delete(name);
        }

        if (old?.kind === "reference") {
            this.dropHidden(
                old.names, flow, this.inMacro && this.locals.has(name)
            );
        }
    }

    /** До команды под скрытым именем доберутся только через её наборы. */
    private dropHidden(
        names: readonly string[], flow: IFlow, isOver: boolean
    ): void {
        for (const name of names) {
            if (name.startsWith("#") && ![...flow.values.values()].some(value =>
                value.kind === "reference" && value.names.includes(name))) {
                this.read([name], flow, false, isOver);
                flow.values.delete(name);
            }
        }
    }

    /**
     * Имя команды занимают другим значением, а набор по ней ещё жив:
     * `rs = RsdRecordset(cmd); cmd = RsdCommand(…); rs.MoveNext;`.
     */
    private moveAway(
        name: string, old: ICommand, value: Value | undefined, flow: IFlow
    ): Value | undefined {
        const hidden = `#${name}${this.moved++}`;
        const renamed = (item: IReference): IReference => ({
            ...item,
            names: item.names.map(known => known === name ? hidden : known)
        });
        const isHeld = (item: Value | undefined): item is IReference =>
            item?.kind === "reference" && item.names.includes(name);
        const holders = [...flow.values].flatMap(([holder, item]) =>
            holder !== name && isHeld(item) ? [[holder, item] as const] : []);

        if (holders.length === 0 && !isHeld(value)) {
            this.read([name], flow, false);
            return value;
        }

        flow.values.set(hidden, old);
        holders.forEach(([holder, item]) =>
            flow.values.set(holder, renamed(item)));

        return isHeld(value) ? renamed(value) : value;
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

            if (isBlockEnd(word) || BLOCK_OPENERS.has(word) ||
                BRANCHES.has(word)) {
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
                this.forgetShared(name, flow);
            }

            /* Без команд и наборов спрашивать о каждом слове незачем. */
            const isUsed = name !== "" &&
                (this.commands.size > 0 || this.recordsets.size > 0);
            const place = isUsed ? this.commandAt(at, flow) : undefined;

            if (place && this.symbol(place.end, ".")) {
                this.useCommand(place, flow);
            } else if (isUsed) {
                this.touch(at, flow);
            }

            if (!name || !this.symbol(at + 1, "(")) {
                continue;
            }

            const close = matchingParenIndex(this.tokens, at + 1);
            const runner = !this.symbol(at - 1, ".") &&
                (SQL_RUNNERS.has(name) || SQL_DIRECT.has(name))
                ? this.runnerAt(this.tokens[at]) : undefined;

            if (close < 0) {
                return;
            }

            if (this.symbol(at - 1, ".")) {
                this.method(at, name, close, flow);
            } else if (runner && runner !== "handed") {
                const [text, list, fails] = this.split(at + 2, close);

                if (text) {
                    /*
                     * Откуда берёт параметры процедура без списка, неизвестно.
                     * У CRsdCommand они идут следом, парами.
                     */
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
                /* Команда могла и не попасть в переменную. */
                const command = this.value(at, close + 1, flow);

                if (command?.kind === "command" &&
                    this.symbol(close + 1, ".") &&
                    this.word(close + 2) === "execute") {
                    this.report(
                        close + 2,
                        command.texts,
                        this.hasArguments(close + 2)
                            ? undefined : command.lists,
                        flow
                    );
                }
            } else if (SQL_RECORDSETS.has(name)) {
                const [source] = this.split(at + 2, close);

                if (source) {
                    this.open(at, source, flow);
                }
            } else if (name === "makearray") {
                this.split(at + 2, close).forEach(span =>
                    this.share(span, flow));
            } else if (this.uses.isShowingCall(at)) {
                continue;
            } else if (!READERS.has(name) || SQL_RUNNERS.has(name) ||
                SQL_DIRECT.has(name)) {
                this.passed(at + 2, close, flow);
            }
        }
    }

    /** Процедура файла могла изменить всё, что не принадлежит текущей. */
    private forgetShared(called: string, flow: IFlow): void {
        /* Вызвала сама себя — меняет и то, что меняет эта процедура. */
        const caller = called === this.unitName ? undefined : this.unit;

        for (const [name, value] of flow.values) {
            if (this.locals.has(name)) {
                continue;
            }

            if (value.kind === "command") {
                if (this.isInside(name, caller, true)) {
                    this.lose(name, flow);
                }
            } else if (this.isInside(
                name, caller, value.kind === "reference"
            )) {
                flow.values.delete(name);
            }
        }
    }

    /** Упомянуто ли имя в какой-нибудь другой процедуре или в классе файла. */
    private isInside(
        name: string,
        /** Процедура, которую не считать. */
        except: number | undefined,
        /** Искать только то, что меняет команду или набор. */
        isChanged = false
    ): boolean {
        this.inside ||= this.collectInside();

        const unit = this.inside[isChanged ? "changed" : "used"].get(name);

        return unit !== undefined && unit !== except;
    }

    private collectInside(): Record<"used" | "changed", Map<string, number>> {
        const result = {
            used: new Map<string, number>(), changed: new Map<string, number>()
        };

        for (let at = 0; at < this.tokens.length; at++) {
            const word = this.keyword(at);

            if (word !== "macro" && word !== "class") {
                continue;
            }

            const end = this.ends.get(at) ?? this.tokens.length;
            /* Поля класса меняют все его методы. */
            const unit = word === "macro" ? at : SHARED;
            /** Где кончается процедура, вложенная в эту. */
            let nested = at;
            const add = (names: Map<string, number>, name: string): void => {
                const own = at < nested ? SHARED : unit;

                names.set(name, (names.get(name) ?? own) === own
                    ? own : SHARED);
            };

            for (const start = at; at < end; at++) {
                const name = this.word(at);

                if (at > start && this.keyword(at) === "macro") {
                    nested = Math.max(nested, this.ends.get(at) ?? end);
                }

                if (name) {
                    add(result.used, name);

                    if (this.mayChangeCommand(at)) {
                        add(result.changed, name);
                    }
                }
            }
        }

        return result;
    }

    /** Меняет ли эта запись команду, если имя — команда или набор по ней. */
    private mayChangeCommand(at: number): boolean {
        if (this.symbol(at - 1, ".")) {
            return false;
        }

        if (!this.symbol(at + 1, ".")) {
            const called = this.symbol(at - 1, "(") ? this.word(at - 2) : "";

            return !SQL_RECORDSETS.has(called) && !SHOWS_RECORDSET.has(called);
        }

        const member = this.word(at + 2);

        return !KEEPS_COMMAND.has(member) && !READS_RECORDSET.has(member);
    }

    /** Под этим именем может быть уже другая команда. */
    private lose(name: string, flow: IFlow): void {
        this.read([name], flow, false);
        this.change([name], flow, command =>
            ({ ...command, texts: UNKNOWN, lists: undefined }));
    }

    /** Попадёт ли значение этой переменной только на экран. */
    private isOnlyShown(name: number): boolean {
        return this.uses.isOnlyShown(this.tokens[name]);
    }

    /** Есть ли у вызова с этим именем аргументы. */
    private hasArguments(at: number): boolean {
        return this.symbol(at + 1, "(") && !this.symbol(at + 2, ")");
    }

    /** `cmd.Execute`, `cmd.AddParam(…)` и прочее, что делают с командой. */
    private useCommand({ names, end }: ICommandPlace, flow: IFlow): void {
        const member = this.word(end + 1);
        const open = end + 2;
        const close = this.symbol(open, "(")
            ? matchingParenIndex(this.tokens, open) : -1;

        if (member === "execute") {
            this.execute(end + 1, names, flow);
        } else if (member === "addparam" && close >= 0) {
            /* `AddParam(имя, направление, значение)`. */
            const parameter = this.added(this.split(open + 1, close), flow);

            this.change(names, flow, command => ({
                ...command,
                /* Которой из команд он достался, не видно. */
                lists: names.length === 1 && command.lists
                    ? withParameter(command.lists, parameter) : undefined
            }));
        } else if (member === "value" || member === "param") {
            const after = Math.max(open, close + 1);

            /* `cmd.Value("id") = 5` и `cmd.Param("id").Value = 5`. */
            if (this.symbol(after, "=") ||
                this.symbol(after, ".") && this.symbol(after + 2, "=")) {
                this.change(names, flow, command => this.withValue(command));
            }
        } else if (member !== "cmdtext" && !KEEPS_COMMAND.has(member)) {
            this.change(names, flow, withUnknownList);
        }
    }

    /** Параметру задали значение; не добавляли его — откуда он, не видно. */
    protected withValue(command: ICommand): ICommand {
        return hasParameters(command) ? command : withUnknownList(command);
    }

    /** Параметр из `cmd.AddParam(…)`. */
    protected added(args: readonly Span[], flow: IFlow): ISqlParameter {
        return this.named(args, 2, flow);
    }

    /** Команда выполняется, скобок у метода может и не быть. */
    private execute(at: number, names: readonly string[], flow: IFlow): void {
        const commands = names.flatMap(name => {
            const command = flow.values.get(name);

            return command?.kind === "command" ? [command] : [];
        });

        this.report(
            at,
            commands.flatMap(({ texts }) => texts),
            /* `cmd.Execute(a, b)` передаёт значения сам. */
            commands.length === 1 && !this.hasArguments(at)
                ? commands[0].lists : undefined,
            flow
        );
        this.change(names, flow, command =>
            ({ ...command, opened: [], executed: true }));
    }

    /** Набор по тексту или по команде: запрос уйдёт при первом чтении. */
    private open(at: number, source: Span, flow: IFlow): void {
        const names = this.commandIn(source, flow) ||
            [this.hiddenCommand(at, source, flow)];

        /* Прежний набор по той же команде: прочтут ли его, уже не видно. */
        this.read(names, flow, false);
        this.change(names, flow, command => command.executed ? command : {
            ...command, opened: [{ value: at, arms: NO_ARMS }]
        });
        this.recordsets.set(at, names);

        if (!this.symbol(at - 1, "=")) {
            /* `return RsdRecordset(cmd)`: добавить параметры уже некому. */
            this.read(names, flow);
        }
    }

    /** `RsdRecordset(RsdCommand(текст))` и `RsdRecordset(текст)`. */
    private hiddenCommand(
        at: number, [from, to]: Span, flow: IFlow
    ): string {
        const name = `#${at}`;
        const command = SQL_COMMANDS.has(this.word(from))
            ? this.value(from, to, flow) : undefined;
        const texts = this.text(from, to, flow);

        flow.values.set(name, command?.kind === "command"
            ? command
            : commandOf(
                texts,
                /* Переменная без известного текста бывает и командой. */
                this.word(at) === "rsdrecordset" && texts.every(({ value }) =>
                    value !== UNKNOWN_SQL) ? NO_PARAMETERS : undefined
            ));

        return name;
    }

    /** Команды набора, стоящего в этом месте. */
    private recordsetAt(
        at: number, flow: IFlow
    ): readonly string[] | undefined {
        const value = this.symbol(at - 1, ".")
            ? undefined : flow.values.get(this.word(at));

        return value?.kind === "reference" && value.isRecordset
            ? value.names : undefined;
    }

    /** `rs.MoveNext`, `RunScroll(rs, …)`: к этому времени запрос уже выполнен. */
    private touch(at: number, flow: IFlow): void {
        if (this.symbol(at + 1, ".")
            ? READS_RECORDSET.has(this.word(at + 2))
            : this.symbol(at - 1, "(") &&
                SHOWS_RECORDSET.has(this.word(at - 2))) {
            this.read(this.recordsetAt(at, flow), flow);
        } else if (!this.symbol(at + 1, "=") && !(
            this.symbol(at + 1, ".") &&
            LEAVES_UNREAD.has(this.word(at + 2)))) {
            this.escape(at, flow);
        }
    }

    /** `Println(rs(0))`, `for (x, rs)`, `obj.rs = rs`: набор могли прочесть. */
    private escape(at: number, flow: IFlow): void {
        for (const name of this.recordsetAt(at, flow) || []) {
            const command = flow.values.get(name);

            if (command?.kind === "command") {
                command.opened.forEach(({ value }) => this.escaped.add(value));
            }
        }
    }

    /** Наборы по этим командам прочли. */
    private read(
        names: readonly string[] | undefined,
        flow: IFlow,
        /** Нет — прочтут потом, и что добавят до этого, не видно. */
        isNow = true,
        /** Читать наборы дальше некому, кроме тех, что достались другим. */
        isOver = false
    ): void {
        for (const name of names || []) {
            const command = flow.values.get(name);

            if (command?.kind !== "command" || command.opened.length === 0) {
                continue;
            }

            for (const { value: at, arms } of command.opened) {
                const lists = isNow && command.lists
                    ? withinArms(command.lists, arms) : undefined;

                if (!flow.dead && (lists || !this.unclear.has(at))) {
                    this.report(
                        at, withinArms(command.texts, arms), lists, flow,
                        false, isOver && !!command.lists &&
                            !this.escaped.has(at)
                    );
                }

                if (!flow.dead && !lists) {
                    this.unclear.add(at);
                }
            }

            flow.values.set(name, { ...command, opened: [] });
        }
    }

    /**
     * Дальше кода нет, а набор так и не прочли: запрос не ушёл. Ошибки в нём
     * не увидят, но в отчёте это место с запросом.
     */
    protected settle(flow: IFlow): void {
        for (const [name, value] of [...flow.values]) {
            if (value.kind === "command" && value.opened.length > 0) {
                this.read([name], flow, false, this.isOwn(name, flow));
            }
        }
    }

    /** Видны ли команда и наборы по ней только текущей процедуре. */
    private isOwn(name: string, flow: IFlow): boolean {
        const holders = [...flow.values].filter(([, value]) =>
            value.kind === "reference" && value.names.includes(name));

        /* Без имени остался и `RsdRecordset(sql).MoveNext`. */
        return this.inMacro && holders.length > 0 &&
            (name.startsWith("#") || this.locals.has(name)) &&
            holders.every(([holder]) => this.locals.has(holder));
    }

    protected method(
        at: number, name: string, close: number, flow: IFlow
    ): void {
        const owner = this.symbol(at - 3, ".") ? "" : this.word(at - 2);

        if (name !== "value" && name !== "param" &&
            flow.values.get(owner)?.kind === "list") {
            flow.values.delete(owner);
        }

        this.passed(at + 2, close, flow);
    }

    /** Массив и команду чужая процедура может изменить, строку — через `@`. */
    protected passed(from: number, to: number, flow: IFlow): void {
        for (const [first, last] of this.split(from, to)) {
            /* Запрос собран прямо в аргументе чужой процедуры. */
            if (this.tokens[first].kind === "string" && last > first + 1 &&
                !this.uses.isShownAt(this.tokens[first])) {
                this.use(this.text(first, last, flow));
            }

            const reference = this.symbol(first, "@");
            const place = reference ? first + 1 : first;
            const name = last - first <= 2 ? this.word(place) : "";
            const value = name ? flow.values.get(name) : undefined;

            if (value?.kind === "text" &&
                value.texts.some(({ seams }) => seams) &&
                !this.isOnlyShown(place)) {
                this.use(value.texts);
            }

            if (value?.kind === "list" || value && reference) {
                this.store(flow, name, undefined);
                continue;
            }

            /* Добавят ли там параметры, не видно; текст запроса не меняют. */
            this.change(
                this.commandIn([place, last], flow), flow, withUnknownList
            );

            const recordset = last === place + 1
                ? this.recordsetAt(place, flow) : undefined;

            this.read(
                recordset, flow, SHOWS_RECORDSET.has(this.word(from - 2))
            );
        }
    }

    /** Запрос с этим текстом уйдёт в базу. */
    protected launched(texts: Texts): void {
        this.findGlued(texts);
    }

    protected report(
        at: number,
        texts: Texts,
        lists: Lists | undefined,
        flow: IFlow,
        silent = false,
        isUnread = false
    ): void {
        if (flow.dead) {
            return;
        }

        for (const { value } of lists || []) {
            value.forEach(parameter => this.pending.delete(parameter));
        }

        this.launched(texts);

        this.calls.push({
            token: this.tokens[at],
            texts: texts.map(text => text.value),
            cases: texts.flatMap(text => (lists || [])
                .filter(list => together(text.arms, list.arms))
                .map(list => ({ text: text.value, list: list.value }))),
            silent,
            isUnread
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
        /** Имя переменной, которой достанется значение. */
        owner = -1
    ): Value | undefined {
        const name = this.word(from);

        if (SQL_COMMANDS.has(name) && this.isCall(from, to)) {
            /* `RsdCommand(текст)` или `RsdCommand(соединение, текст)`. */
            const text = this.split(from + 2, to - 1).pop();
            const texts = text
                ? this.text(text[0], text[1], flow)
                : always("");

            /* Выполнить её могут и там, где этого не видно. */
            this.launched(texts);

            return commandOf(texts, NO_PARAMETERS);
        }

        const recordset = this.isCall(from, to)
            ? this.recordsets.get(from) : undefined;
        const alias = recordset || this.commandIn([from, to], flow);

        if (alias) {
            return {
                kind: "reference", names: alias, isRecordset: !!recordset
            };
        }

        const known = to === from + 1 ? flow.values.get(name) : undefined;

        if (known?.kind === "reference") {
            return known;
        }

        const lists = name === "null" ? undefined : this.list(from, to, flow);

        if (lists) {
            return { kind: "list", lists };
        }

        const texts = this.text(from, to, flow);

        if (texts.some(({ seams }) => seams) &&
            (owner < 0 || !this.isOnlyShown(owner))) {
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
    protected text(from: number, to: number, flow: IFlow): Texts {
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
            : this.computed(from, to, flow);
    }

    /** Текст, который получится только при выполнении: `Trim(sql)`. */
    protected computed(_from: number, _to: number, _flow: IFlow): Texts {
        return UNKNOWN;
    }

    /** Занимает ли вызов весь промежуток. */
    private isCall(from: number, to: number): boolean {
        return this.symbol(from + 1, "(") &&
            matchingParenIndex(this.tokens, from + 1) === to - 1;
    }

    /** Части между запятыми верхнего уровня. */
    protected split(from: number, to: number): Span[] {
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
    protected find(raw: string, from: number, to: number): number {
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

    protected symbol(at: number, raw: string): boolean {
        const token = this.tokens[at];

        return token?.kind === "symbol" && token.raw === raw;
    }

    protected word(at: number): string {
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

/** Параметры команды могли измениться: какие они, больше не известно. */
export const withUnknownList = (command: ICommand): ICommand =>
    command.lists ? { ...command, lists: undefined } : command;

const hasParameters = ({ lists }: ICommand): boolean =>
    !lists || lists.some(({ value }) => value.length > 0);
