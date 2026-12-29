/**
 * Что делает со своим текстом процедура по имени `ExecSql` и ему подобным.
 *
 * Ответ выводится из тела один раз, при разборе объявления, и хранится вместе
 * с ним: о своей и о подключённой процедуре все проверки знают одно и то же.
 *
 * Тело проходит тот же обход, что ищет запуски SQL в файле, только параметры
 * процедуры в нём помечены. Метка текста дошла до запуска — он выполняется.
 * Метка массива лежит в параметрах команды при каждом её запуске, какой бы
 * веткой к нему ни пришли, — массив с ним связан. Хватит одного запуска без
 * массива, и готовая замена на SqlParam потеряла бы значения.
 */

import {
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { PURE_CALLS } from "../pureCalls";
import {
    always,
    SqlFlow,
    type IFlow,
    type Lists,
    type Texts,
    type Value,
    type Walk
} from "./sqlCalls";
import {
    SQL_DIRECT,
    SQL_RUNNERS,
    sqlRunnerByName,
    type RslSqlRunner
} from "./sqlNames";

/** Метки значений: в тексте макроса таких знаков нет, 1 — это UNKNOWN_SQL. */
const TEXT = "\u0002";
const LIST = "\u0003";
/** Сколько в массиве элементов: `count = params.size`. */
const SIZE = "\u0004";

/** `addParams(cmd, params)`, `SetSqlParams(…)`, но не `PrintParams(…)`. */
const FILLS_COMMAND = /^_?(?:add|set|bind|fill|put|apply|append)\w*param/u;
/** Спрашивают о массиве, а не берут из него значения. */
const ASKS_LIST = new Set(["asize", "valtype"]);
/** Из этих слов состоит условие, которое говорит только о массиве. */
const ABOUT_LIST = new Set([
    "null", "not", "or", "and", "size", ...ASKS_LIST,
    "v_undef", "v_genobj", "v_array"
]);

/** undefined — до базы свой текст процедура не доводит. */
export function sqlRunnerOf(
    tokens: readonly IRslToken[],
    /** Имя в объявлении. */
    nameAt: number,
    /** Где кончается процедура. */
    end: number
): RslSqlRunner | undefined {
    let to = nameAt;

    while (to < tokens.length && tokens[to].end <= end) {
        to++;
    }

    const name = wordOf(tokens[nameAt]);
    const code = tokens.slice(nameAt - 1, to);
    const body = SQL_RUNNERS.has(name) || SQL_DIRECT.has(name)
        ? new RunnerBody(code) : new ShowingBody(code);

    while (body.step()) {
        /* Тело обходится целиком. */
    }

    return body.answer;
}

/** Обход тела, в котором помечен текст, пришедший параметром. */
abstract class MarkedBody extends SqlFlow {
    /** Текст доходит до базы. */
    protected runs = false;

    constructor(tokens: readonly IRslToken[]) {
        /* О других процедурах отсюда известно только имя. */
        super(tokens, [1], ({ raw }) => sqlRunnerByName(raw.toLowerCase()));
    }

    abstract get answer(): RslSqlRunner | undefined;

    /** Значение параметра, пока тело не прочитано. */
    protected abstract parameterValue(
        position: number, type: string
    ): Value | undefined;

    protected abstract isMarked(texts: Texts): boolean;

    protected override given(macro: number): Map<string, Value> {
        const open = macro + 2;
        const close = this.symbol(open, "(")
            ? matchingParenIndex(this.tokens, open) : -1;
        const result = new Map<string, Value>();

        /* Вложенные процедуры — уже не эта. */
        if (macro === 0 && close >= 0) {
            this.split(open + 1, close).forEach(([name], position) => {
                const value = this.parameterValue(
                    position,
                    this.symbol(name + 1, ":") ? this.word(name + 2) : ""
                );

                if (value) {
                    result.set(this.word(name), value);
                }
            });
        }

        return result;
    }

    /** Первого прохода цикла достаточно: в нём значения ещё прежние. */
    protected override forgetChanged(): void {
        /* Ничего не забывать. */
    }

    /** Команду с текстом создали: выполнить её могут и не здесь. */
    protected override launched(texts: Texts): void {
        this.runs ||= this.isMarked(texts);
    }

    protected override report(
        _at: number,
        texts: Texts,
        _lists: Lists | undefined,
        flow: IFlow
    ): void {
        if (!flow.dead) {
            this.launched(texts);
        }
    }

    protected override assign(
        span: readonly [number, number], flow: IFlow, declared: boolean
    ): void {
        const [from, to] = span;

        super.assign(span, flow, declared);

        /* Откуда бы команда ни взялась: `cmd.CmdText = text`. */
        if (this.symbol(from + 1, ".") && this.word(from + 2) === "cmdtext" &&
            this.symbol(from + 3, "=")) {
            this.launched(this.text(from + 4, to, flow));
        }
    }
}

/** `ExecSql(text, params)` и её копии. */
class RunnerBody extends MarkedBody {
    /** Команду с этим текстом запускают… */
    private isLaunched = false;
    /** …и хотя бы раз — без массива. */
    private isUnbound = false;
    /** Внутри цикла по всему массиву. */
    private inList = false;

    get answer(): RslSqlRunner | undefined {
        return !this.runs
            ? undefined
            : this.isLaunched && !this.isUnbound ? "parameters" : "text";
    }

    protected parameterValue(
        position: number, type: string
    ): Value | undefined {
        if (position === 0) {
            return { kind: "text", texts: always(TEXT) };
        }

        return position === 1 && ["", "tarray", "variant"].includes(type)
            ? { kind: "list", lists: always([{ value: LIST }]) }
            : undefined;
    }

    protected isMarked(texts: Texts): boolean {
        return hasText(texts);
    }

    protected override report(
        at: number, texts: Texts, lists: Lists | undefined, flow: IFlow
    ): void {
        super.report(at, texts, lists, flow);

        if (!flow.dead && hasText(texts)) {
            this.isLaunched = true;
            this.isUnbound ||= !isWhole(lists);
        }
    }

    protected override *loop(
        from: number, start: IFlow
    ): Walk<{ at: number; flow: IFlow }> {
        const outer = this.inList;

        this.inList = this.asksList(from, start);

        const place = yield* super.loop(from, start);

        this.inList = outer;

        return place;
    }

    /**
     * Пустой массив передавать незачем, поэтому `if (params) addParams(…)` и
     * цикл по массиву связывают его так же, как и без условия.
     */
    protected override merged(
        flows: readonly IFlow[], from: number, isLoop = false
    ): IFlow {
        const result = super.merged(flows, from, isLoop);

        /* В самой ветке массив мог стать другим: `p = TArray()`. */
        const known = flows.find(flow => this.asksList(from, flow));

        if (!known || (isLoop
            ? this.mayLeave(from) : !this.isAboutList(from, known))) {
            return result;
        }

        for (const { values, dead } of flows) {
            for (const [name, value] of dead ? [] : values) {
                if (value.kind !== "text" && isWhole(value.lists)) {
                    result.values.set(name, value);
                }
            }
        }

        return result;
    }

    /** Есть ли в цикле выход раньше конца: часть элементов пропустят. */
    private mayLeave(from: number): boolean {
        const end = this.ends.get(from) ?? this.tokens.length;

        return this.tokens.slice(from, end).some(token =>
            ["break", "continue"].includes(wordOf(token)));
    }

    /** Упомянут ли массив или его размер в скобках IF, WHILE и FOR. */
    private asksList(from: number, flow: IFlow): boolean {
        return /[\u0003\u0004]/u.test(this.marksIn(
            from + 1, matchingParenIndex(this.tokens, from + 1), flow, true
        ));
    }

    /**
     * Условие говорит только о массиве: `params`, `params != null`,
     * `params and (params.size > 0)`.
     */
    private isAboutList(from: number, flow: IFlow): boolean {
        const close = matchingParenIndex(this.tokens, from + 1);

        for (let at = from + 2; at < close; at++) {
            const token = this.tokens[at];
            const word = this.word(at);

            if (token.kind === "number" ? token.raw !== "0"
                : word && !ABOUT_LIST.has(word) &&
                    flow.values.get(word)?.kind !== "list") {
                return false;
            }
        }

        return true;
    }

    /** `cmd.AddParam(p.name, p.type, p.value)` в цикле по массиву. */
    protected override method(
        at: number, name: string, close: number, flow: IFlow
    ): void {
        const owner = this.word(at - 2);
        const command = flow.values.get(owner);

        if (name !== "addparam" || command?.kind !== "command") {
            super.method(at, name, close, flow);
            return;
        }

        const value = this.split(at + 2, close)[2];

        if (this.inList && value &&
            this.marksIn(value[0], value[1], flow).includes(LIST)) {
            bind(flow, owner, command);
        }
    }

    /** `addParams(cmd, params)`: в теле он не меняет ни того, ни другого. */
    protected override passed(from: number, to: number, flow: IFlow): void {
        const names = this.split(from, to).map(([first, last]) =>
            last === first + 1 ? this.word(first) : "");
        const list = names.map(name => flow.values.get(name))
            .some(value => value?.kind === "list" && isWhole(value.lists));

        for (const name of names) {
            const command = flow.values.get(name);

            if (list && command?.kind === "command" &&
                FILLS_COMMAND.test(this.word(from - 2))) {
                bind(flow, name, command);
            }
        }
    }

    /** Вычисленное из помеченного помечено тоже: `Trim(text)`, `params[i]`. */
    protected override computed(from: number, to: number, flow: IFlow): Texts {
        const marks = this.marksIn(from, to, flow, true);

        return marks ? always(marks) : super.computed(from, to, flow);
    }

    private marksIn(
        from: number,
        to: number,
        flow: IFlow,
        /** Отмечать и то, что о массиве только спросили. */
        withQuestions = false
    ): string {
        let marks = "";

        for (let at = from; at < to; at++) {
            const value = this.symbol(at - 1, ".")
                ? undefined : flow.values.get(this.word(at));

            if (value?.kind === "list" && isWhole(value.lists)) {
                const isAsked = ASKS_LIST.has(this.word(at - 2)) ||
                    this.symbol(at + 1, ".") && this.word(at + 2) === "size";

                marks += !isAsked ? LIST
                    /* `n = params.size` — уже не массив, но о нём. */
                    : withQuestions ? SIZE : "";
            } else if (value?.kind === "text") {
                marks += value.texts
                    .flatMap(text => text.value.match(MARKS) ?? []).join("");
            }
        }

        return marks;
    }

}

const MARKS = /[\u0002-\u0004]/gu;

/**
 * Процедура, названная как протокол: `SaveLog`, но и `ReadMsgQueue`.
 *
 * Запрос здесь — только текст, который с параметра начинается: протокол пишут
 * и в таблицу, `"insert into log values ('" + text + "')"`.
 */
class ShowingBody extends MarkedBody {
    /** Текст отдали процедуре, о которой отсюда ничего не известно. */
    private isHanded = false;

    get answer(): RslSqlRunner | undefined {
        return this.runs ? "text" : this.isHanded ? "handed" : undefined;
    }

    protected parameterValue(
        _position: number, type: string
    ): Value | undefined {
        return ["", "string", "variant"].includes(type)
            ? { kind: "text", texts: always(TEXT) } : undefined;
    }

    protected isMarked(texts: Texts): boolean {
        return texts.some(({ value }) => value.trimStart().startsWith(TEXT));
    }

    protected override passed(from: number, to: number, flow: IFlow): void {
        const isMethod = this.symbol(from - 3, ".");

        this.isHanded ||= !isMethod && !flow.dead &&
            !PURE_CALLS.has(this.word(from - 2)) &&
            this.split(from, to).some(([first, last]) =>
                this.isMarked(this.text(first, last, flow)));
        super.passed(from, to, flow);
    }

    /** `Trim(text)`. */
    protected override computed(from: number, to: number, flow: IFlow): Texts {
        return PURE_CALLS.has(this.word(from)) && this.symbol(from + 1, "(") &&
            this.symbol(from + 3, ")") && to === from + 4
            ? this.text(from + 2, from + 3, flow)
            : super.computed(from, to, flow);
    }
}

/** Отдать команде весь массив. */
function bind(
    flow: IFlow,
    name: string,
    command: Extract<Value, { kind: "command" }>
): void {
    flow.values.set(name, {
        ...command,
        lists: (command.lists ?? always([])).map(({ value, arms }) =>
            ({ value: [...value, { value: LIST }], arms }))
    });
}

const hasText = (texts: Texts): boolean =>
    texts.some(({ value }) => value.includes(TEXT));

/** Массив целиком есть в каждом из возможных наборов. */
const isWhole = (lists: Lists | undefined): boolean =>
    lists !== undefined && lists.length > 0 &&
    lists.every(({ value }) => value.some(item => item.value === LIST));
