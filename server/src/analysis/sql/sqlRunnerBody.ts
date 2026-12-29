/**
 * Что делает со своим текстом процедура по имени `ExecSql` и ему подобным.
 *
 * Ответ выводится из тела один раз, при разборе объявления, и хранится вместе
 * с ним: о своей и о подключённой процедуре все проверки знают одно и то же.
 *
 * Тело проходит тот же обход, что ищет запуски SQL в файле, только параметры
 * процедуры в нём помечены. Метка дошла до команды — текст выполняется, метка
 * массива дошла до той же команды — он с ней связан. Пока вместо пути
 * значения искались знакомые слова, массив считался связанным уже потому, что
 * он есть, и готовая замена на SqlParam теряла значения.
 */

import {
    isSymbolToken,
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import {
    always,
    SqlFlow,
    type IFlow,
    type Lists,
    type Texts,
    type Value
} from "./sqlCalls";
import type { RslSqlRunner } from "./sqlNames";

/** Эти знаки в тексте макроса не встречаются. */
const TEXT = "\u0001";
const LIST = "\u0002";

/** undefined — до базы свой первый аргумент процедура не доводит. */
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

    const body = new RunnerBody(tokens.slice(nameAt - 1, to));

    while (body.step()) {
        /* Тело обходится целиком. */
    }

    return !body.runs ? undefined : body.binds ? "parameters" : "text";
}

class RunnerBody extends SqlFlow {
    /** Текст доходит до базы. */
    runs = false;
    /** Массив достаётся той же команде, что и текст. */
    binds = false;

    constructor(tokens: readonly IRslToken[]) {
        super(tokens, [1], () => "parameters");
    }

    protected override given(macro: number): Map<string, Value> {
        const open = macro + 2;
        const close = this.symbol(open, "(")
            ? matchingParenIndex(this.tokens, open) : -1;

        if (macro !== 0 || close < 0) {
            return new Map();
        }

        const [text, list] = this.split(open + 1, close);
        const result = new Map<string, Value>();

        if (text) {
            result.set(this.word(text[0]), { kind: "text", texts: always(TEXT) });
        }

        if (list && ["", "tarray", "variant"].includes(this.typeAt(list[0]))) {
            result.set(this.word(list[0]), {
                kind: "list", lists: always([{ value: LIST }])
            });
        }

        result.delete("");

        return result;
    }

    private typeAt(name: number): string {
        return isSymbolToken(this.tokens[name + 1], ":")
            ? wordOf(this.tokens[name + 2]) : "";
    }

    /** Первого прохода цикла достаточно: в нём значения ещё прежние. */
    protected override forgetChanged(): void {
        /* Ничего не забывать. */
    }

    protected override launched(texts: Texts): void {
        this.runs ||= hasText(texts);
    }

    protected override opened(texts: Texts): void {
        this.launched(texts);
    }

    protected override report(
        _at: number, texts: Texts, lists: Lists | undefined
    ): void {
        this.launched(texts);
        this.binds ||= hasText(texts) && hasList(lists);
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

    /** `cmd.AddParam(p.name, p.type, p.value)`. */
    protected override method(
        at: number, name: string, close: number, flow: IFlow
    ): void {
        const command = flow.values.get(this.word(at - 2));

        this.binds ||= name === "addparam" && isRunning(command) &&
            this.derived(at + 2, close, flow).includes(LIST);
    }

    /** `addParams(cmd, params)`: в теле он не меняет ни того, ни другого. */
    protected override passed(from: number, to: number, flow: IFlow): void {
        const values = this.split(from, to).map(([first, last]) =>
            last === first + 1 ? flow.values.get(this.word(first)) : undefined);

        this.binds ||= this.word(from - 2).endsWith("params") &&
            values.some(isRunning) &&
            values.some(value => value?.kind === "list" && hasList(value.lists));
    }

    /** Вычисленное из помеченного помечено тоже: `Trim(text)`, `params[i]`. */
    protected override computed(from: number, to: number, flow: IFlow): Texts {
        return always(this.derived(from, to, flow) || super.computed(
            from, to, flow
        )[0].value);
    }

    private derived(from: number, to: number, flow: IFlow): string {
        let marks = "";

        for (let at = from; at < to; at++) {
            const value = this.symbol(at - 1, ".")
                ? undefined : flow.values.get(this.word(at));

            if (value?.kind === "list" && hasList(value.lists) ||
                value?.kind === "text" && value.texts.some(isFromList)) {
                marks += LIST;
            }

            if (value?.kind === "text" && hasText(value.texts)) {
                marks += TEXT;
            }
        }

        return marks;
    }
}

const isFromList = ({ value }: Texts[number]): boolean => value.includes(LIST);

const hasText = (texts: Texts): boolean =>
    texts.some(({ value }) => value.includes(TEXT));

const hasList = (lists: Lists | undefined): boolean =>
    lists?.some(({ value }) => value.some(item => item.value === LIST)) === true;

const isRunning = (value: Value | undefined): boolean =>
    value?.kind === "command" && hasText(value.texts);
