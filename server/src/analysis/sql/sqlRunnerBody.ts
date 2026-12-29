/**
 * Что делает со своим текстом процедура по имени `ExecSql` и ему подобным, а
 * со своим массивом — `addParams`.
 *
 * Ответ выводится из тела один раз, при разборе объявления, и хранится вместе
 * с ним: о своей и о подключённой процедуре все проверки знают одно и то же.
 *
 * Тело проходит тот же обход, что ищет запуски SQL в файле, только параметры
 * процедуры в нём помечены. Метка текста дошла до запуска — он выполняется.
 * Метка массива лежит в параметрах команды при каждом её запуске, какой бы
 * веткой к нему ни пришли, — массив с ним связан. Хватит одного запуска без
 * массива, и готовая замена на SqlParam потеряла бы значения.
 *
 * Связать массив — значит отдать его команде целиком, по порядку и один раз.
 * Доказанных способов два: `addParams(cmd, params)` и цикл из sqlListLoop.
 * Условия считаются для переданного непустого массива: ветка `params == null`
 * тогда не выполняется.
 */

import {
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { PURE_CALLS } from "../pureCalls";
import { soundsLikeShowing } from "../shownText";
import type { RslStoredSqlRunner } from "../../symbols/rslSymbol";
import type { ISqlParameter } from "./sqlBinding";
import { SqlFlow, type Walk } from "./sqlCalls";
import { decideCondition, type Operand } from "./sqlCondition";
import { findListLoop, type IsListItem } from "./sqlListLoop";
import {
    FILLER,
    mayFillCommand,
    mayRunSql,
    SQL_DIRECT,
    SQL_RUNNERS,
    sqlRunnerByName,
    type RslSqlRunner
} from "./sqlNames";
import { withoutExtraParens } from "./sqlParens";
import {
    always,
    commandOf,
    NO_PARAMETERS,
    withParameter,
    type ICommand,
    type IFlow,
    type Lists,
    type Texts,
    type Value
} from "./sqlValues";

/** Метки значений: в тексте макроса таких знаков нет, 1 — это UNKNOWN_SQL. */
const TEXT = "\u0002";
const LIST = "\u0003";
/** Сколько в массиве элементов: `count = params.size`. */
const SIZE = "\u0004";
/** Весь массив вместо параметров, которые в нём лежат. */
const WHOLE_LIST: ISqlParameter = { value: LIST };

/** `file.WriteLn(text)`. */
const WRITES = /write|print/u;

/** undefined — до базы свой текст процедура не доводит. */
export function sqlRunnerOf(
    tokens: readonly IRslToken[],
    /** Имя в объявлении. */
    nameAt: number,
    /** Где кончается процедура. */
    end: number
): RslStoredSqlRunner | undefined {
    let to = nameAt;

    while (to < tokens.length && tokens[to].end <= end) {
        to++;
    }

    const name = wordOf(tokens[nameAt]);
    const code = tokens.slice(nameAt - 1, to);
    const body = SQL_RUNNERS.has(name) || SQL_DIRECT.has(name)
        ? new RunnerBody(code)
        : mayRunSql(name) ? new ShowingBody(code) : new FillingBody(code);

    while (body.step()) {
        /* Тело обходится целиком. */
    }

    const { answer } = body;

    if (!answer || answer === "handed") {
        return answer;
    }

    /* Что сделают процедуры, которым отдали текст и массив, скажут их тела. */
    const called = [
        ...body.runners,
        ...answer === "text"
            ? [] : [...body.fillers].map(filler => FILLER + filler)
    ];

    return called.some(other => other) ? `${answer}:${called.join()}` : answer;
}

/** Обход тела, в котором помечен текст, пришедший параметром. */
abstract class MarkedBody extends SqlFlow {
    /** Кому достался текст: имена процедур, пустое — своей команде. */
    readonly runners = new Set<string>();
    /** Кому достались команда и массив: `addParams(cmd, params)`. */
    readonly fillers = new Set<string>();

    constructor(tokens: readonly IRslToken[]) {
        /* О других процедурах отсюда известно только имя. */
        super(withoutExtraParens(tokens), [1], ({ raw }) =>
            sqlRunnerByName(raw.toLowerCase()));
    }

    /** Текст отдали процедуре, о которой отсюда ничего не известно. */
    protected isHanded = false;

    /** Текст доходит до базы. */
    protected get runs(): boolean {
        return this.runners.size > 0;
    }

    abstract get answer(): RslSqlRunner | "fills" | undefined;

    /** Значение параметра, пока тело не прочитано. */
    protected abstract parameterValue(
        position: number, type: string
    ): Value | undefined;

    protected abstract isMarked(texts: Texts): boolean;

    /** Может ли такая процедура выполнить полученный текст. */
    protected mayRun(at: number): boolean {
        const name = this.word(at);

        return !this.symbol(at - 1, ".") && !PURE_CALLS.has(name);
    }

    protected override passed(from: number, to: number, flow: IFlow): void {
        this.isHanded ||= !flow.dead && this.mayRun(from - 2) &&
            this.split(from, to).some(([first, last]) =>
                this.isMarked(this.text(first, last, flow)));
        super.passed(from, to, flow);
    }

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

    /** Дописанный в цикле текст остаётся тем же запросом. */
    protected override forgetChanged(from: number, flow: IFlow): void {
        const texts = [...flow.values]
            .filter(([, value]) => value.kind === "text");

        super.forgetChanged(from, flow);
        texts.forEach(([name, value]) => flow.values.set(name, value));
    }

    /** Команду с текстом создали: выполнить её могут и не здесь. */
    protected override launched(texts: Texts): void {
        if (this.isMarked(texts)) {
            this.runners.add("");
        }
    }

    protected override report(
        at: number,
        texts: Texts,
        _lists: Lists | undefined,
        flow: IFlow
    ): void {
        if (!flow.dead && this.isMarked(texts)) {
            const name = this.word(at);

            this.runners.add(
                SQL_RUNNERS.has(name) || SQL_DIRECT.has(name) ? name : ""
            );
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
    protected isUnbound = false;
    /** Внутри цикла по всему массиву — очередной ли это его элемент. */
    private isItem: IsListItem | undefined;
    /** Начало такого цикла. */
    private listLoop = -1;

    get answer(): RslSqlRunner | "fills" | undefined {
        return !this.runs
            ? this.isHanded ? "handed" : undefined
            : this.isLaunched && !this.isUnbound ? "parameters" : "text";
    }

    protected parameterValue(
        position: number, type: string
    ): Value | undefined {
        if (position === 0) {
            return { kind: "text", texts: always(TEXT) };
        }

        return position === 1 && ["", "tarray", "variant"].includes(type)
            ? { kind: "list", lists: always([WHOLE_LIST]) }
            : undefined;
    }

    protected isMarked(texts: Texts): boolean {
        return hasText(texts);
    }

    /** Процедуру назвали ExecSql: `Db.Run(text)` — скорее всего, запуск. */
    protected override mayRun(at: number): boolean {
        const name = this.word(at);

        return super.mayRun(at) || this.symbol(at - 1, ".") &&
            name !== "addparam" && !WRITES.test(name) &&
            !soundsLikeShowing(name);
    }

    protected override report(
        at: number, texts: Texts, lists: Lists | undefined, flow: IFlow
    ): void {
        super.report(at, texts, lists, flow);

        if (!flow.dead && hasText(texts)) {
            this.isLaunched = true;
            /* Текст, вставленный дважды, ждёт и параметры дважды. */
            this.isUnbound ||= !isWhole(lists) || texts.some(({ value }) =>
                value.split(TEXT).length !== 2);
        }
    }

    protected override *loop(
        from: number, start: IFlow
    ): Walk<{ at: number; flow: IFlow }> {
        const { isItem, listLoop } = this;
        const found = isItem ? undefined : this.findLoop(from, start);

        this.isItem = found;
        this.listLoop = found ? from : -1;

        const place = yield* super.loop(from, start);

        this.isItem = isItem;
        this.listLoop = listLoop;

        return place;
    }

    private findLoop(from: number, flow: IFlow): IsListItem | undefined {
        return findListLoop(
            this.tokens, from, this.ends.get(from) ?? this.tokens.length, {
                isList: name => isList(flow.values.get(name)),
                isFree: name => {
                    const value = flow.values.get(name);

                    return !value || value.kind === "text" &&
                        !hasText(value.texts) &&
                        value.texts.every(text => text.value !== SIZE);
                },
                isZero: name => {
                    const value = flow.values.get(name);

                    return value?.kind === "text" &&
                        value.texts.every(text => text.value === "0");
                },
                isSize: (first, last) =>
                    this.known(first, last, flow) === "size",
                isTrue: (first, last) =>
                    this.decide(first, last, flow) === true
            }
        );
    }

    /** Цикл по непустому массиву выполнится, и в нём меняется только своё. */
    protected override forgetChanged(from: number, flow: IFlow): void {
        if (from !== this.listLoop) {
            super.forgetChanged(from, flow);
        }
    }

    protected override merged(
        flows: readonly IFlow[], from: number, isLoop = false
    ): IFlow {
        return super.merged(
            isLoop && from === this.listLoop ? flows.slice(1) : flows,
            from,
            isLoop
        );
    }

    /** Верно ли условие, когда массив передан и не пуст. */
    protected override decide(
        from: number, to: number, flow: IFlow
    ): boolean | undefined {
        return decideCondition(this.tokens, from, to, (first, last) =>
            this.known(first, last, flow));
    }

    private knownOf(name: string, flow: IFlow): Operand {
        const value = flow.values.get(name);

        return isList(value)
            ? "list"
            : value?.kind === "text" &&
                value.texts.every(text => text.value === SIZE)
                ? "size" : undefined;
    }

    private known(from: number, to: number, flow: IFlow): Operand {
        const word = this.word(from);

        if (to === from + 1) {
            return VALUE_TYPES.get(word) ?? this.knownOf(word, flow) ??
                this.constant(from, flow);
        }

        /* `params.size`, `ASize(params)` и `ValType(params)`. */
        if (to === from + 3 && this.symbol(from + 1, ".") &&
            this.word(from + 2) === "size") {
            return this.knownOf(word, flow) === "list" ? "size" : undefined;
        }

        return to === from + 4 && this.symbol(from + 1, "(") &&
            this.symbol(from + 3, ")") &&
            this.knownOf(this.word(from + 2), flow) === "list"
            ? word === "asize" ? "size" : word === "valtype" ? "type" : undefined
            : undefined;
    }

    /** `cmd.AddParam(p.name, p.type, p.value)` в цикле по массиву. */
    protected override added(
        args: readonly (readonly [number, number])[], flow: IFlow
    ): ISqlParameter {
        const value = args[2];

        return value && this.isItem?.(value[0], value[1])
            ? WHOLE_LIST : super.added(args, flow);
    }

    /** `addParams(cmd, params)`: в теле он не меняет ни того, ни другого. */
    protected override passed(from: number, to: number, flow: IFlow): void {
        const [command, list, ...rest] = this.split(from, to);
        const name = this.word(from - 2);

        if (rest.length > 0 || list?.[1] !== list?.[0] + 1 ||
            !isList(flow.values.get(this.word(list[0]))) ||
            this.isItem || this.symbol(from - 3, ".") ||
            !mayFillCommand(name)) {
            super.passed(from, to, flow);
            return;
        }

        this.fillers.add(name);
        this.change(this.commandIn(command, flow), flow, known => ({
            ...known,
            lists: known.lists && withParameter(known.lists, WHOLE_LIST)
        }));
    }

    protected override keepsList(name: string): boolean {
        return mayFillCommand(name) || super.keepsList(name);
    }

    /** Вычисленное из помеченного помечено тоже: `Trim(text)`. */
    protected override computed(from: number, to: number, flow: IFlow): Texts {
        if (this.known(from, to, flow) === "size") {
            return always(SIZE);
        }

        const marks = this.tokens.slice(from, to).flatMap((_, at) => {
            const value = this.symbol(from + at - 1, ".")
                ? undefined : flow.values.get(this.word(from + at));

            return value?.kind === "text" && hasText(value.texts) ? TEXT : [];
        });

        return marks.length > 0
            ? always(marks.join("")) : super.computed(from, to, flow);
    }
}

/** Значения ValType, с которыми сравнивают массив. */
const VALUE_TYPES: ReadonlyMap<string, Operand> = new Map([
    ["v_undef", "undefined"], ["v_genobj", "object"], ["v_array", "object"]
]);

/** `addParams(cmd, params)`: отдаёт ли команде весь массив. */
class FillingBody extends RunnerBody {
    private isFilled: boolean | undefined;

    override get answer(): "fills" | undefined {
        return this.isFilled && !this.isUnbound ? "fills" : undefined;
    }

    protected override parameterValue(
        position: number, type: string
    ): Value | undefined {
        return position === 0
            ? commandOf(always(TEXT), NO_PARAMETERS)
            : super.parameterValue(position, type);
    }

    protected override settle(flow: IFlow): void {
        const command = [...flow.values.values()].find(
            (value): value is ICommand => value.kind === "command"
        );

        if (!flow.dead && command) {
            this.isFilled = this.isFilled !== false &&
                isWhole(command.lists) &&
                /* Команда всё та же, и запрос в ней не подменили. */
                command.texts.every(({ value }) => value === TEXT);
        }

        super.settle(flow);
    }
}

/**
 * Процедура, названная как протокол: `SaveLog`, но и `ReadMsgQueue`.
 *
 * Запрос здесь — только текст, который с параметра начинается: протокол пишут
 * и в таблицу, `"insert into log values ('" + text + "')"`.
 */
class ShowingBody extends MarkedBody {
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

    /** `Trim(text)`. */
    protected override computed(from: number, to: number, flow: IFlow): Texts {
        return PURE_CALLS.has(this.word(from)) && this.symbol(from + 1, "(") &&
            this.symbol(from + 3, ")") && to === from + 4
            ? this.text(from + 2, from + 3, flow)
            : super.computed(from, to, flow);
    }
}

const hasText = (texts: Texts): boolean =>
    texts.some(({ value }) => value.includes(TEXT));

/** В каждом из возможных наборов — весь массив, один раз и ничего кроме. */
const isWhole = (lists: Lists | undefined): boolean =>
    lists !== undefined && lists.length > 0 &&
    lists.every(({ value }) => value.length === 1 && value[0].value === LIST);

const isList = (value: Value | undefined): boolean =>
    value?.kind === "list" && isWhole(value.lists);
