import type { Range } from "vscode-languageserver";

import { rangeInModule } from "../../core/documentPosition";
import type { IIndexedModule } from "../../workspaceIndex";
import { excerpt, type ISourceNote } from "../codeUnits";
import type { ISqlTextUse, ISqlValue } from "./sqlText";

/**
 * Вклеенные в SQL значения одними и теми же словами.
 *
 * О них говорят и Problems, и отчёт о качестве: два разных ответа на один
 * вопрос путали бы. Насколько это важно, каждый решает сам.
 */
export interface ISqlSummary {
    range: Range;
    message: string;
    advice: string;
    /** Строки со значениями, если их несколько. */
    details?: ISourceNote[];
}

/** Столько значений называется по имени. */
const NAMED_VALUES = 4;

/** Значения в кавычках запроса: апостроф внутри его сломает. */
export function describeQuotedSql(
    module: IIndexedModule,
    uses: readonly ISqlTextUse[]
): ISqlSummary[] {
    return describe(
        module,
        /* Рядом с кавычками значения без них не главное. */
        uses.filter(isQuotedSql)
            .map(use => use.values.filter(value => value.text)),
        "В кавычки запроса вклеено: ",
        "Передайте через SqlParam: если внутри окажется апостроф, " +
            "запрос сломается."
    );
}

/** Значения без кавычек: запрос цел, но база разбирает его каждый раз. */
export function describeBareSql(
    module: IIndexedModule,
    uses: readonly ISqlTextUse[]
): ISqlSummary[] {
    return describe(
        module,
        uses.map(use => use.values),
        "В запрос вклеено: ",
        "Лучше передать через SqlParam: запрос не зависит от формата " +
            "чисел и дат, и базе не нужно разбирать его каждый раз."
    );
}

/** Стоит ли хоть одно значение в кавычках запроса. */
export function isQuotedSql(use: ISqlTextUse): boolean {
    return use.values.some(value => value.text);
}

function describe(
    module: IIndexedModule,
    uses: ReadonlyArray<readonly ISqlValue[]>,
    title: string,
    advice: string
): ISqlSummary[] {
    if (uses.length === 0) {
        return [];
    }

    const values = uses.flat();
    const lines = new Map<number, ISqlValue[]>();

    for (const value of values) {
        lines.set(value.first.line, [
            ...(lines.get(value.first.line) || []),
            value
        ]);
    }

    const range = ({ first }: ISqlValue, { last }: ISqlValue): Range =>
        rangeInModule(module, first.start, last.end);
    const [first] = values;

    return [{
        range: range(first, first),
        message: title + namesOf(module, values) +
            (uses.length > 1 ? ` (запросов: ${uses.length})` : ""),
        advice,
        /* Значения одной строки уже названы в сообщении. */
        details: lines.size > 1
            ? [...lines.values()].map(items => ({
                range: range(items[0], items[items.length - 1]),
                text: namesOf(module, items)
            }))
            : undefined
    }];
}

function namesOf(
    module: IIndexedModule,
    values: readonly ISqlValue[]
): string {
    const names = [...new Set(values.map(value => nameOf(module, value)))];

    return names.slice(0, NAMED_VALUES).join(", ") +
        (names.length > NAMED_VALUES
            ? ` и ещё ${names.length - NAMED_VALUES}`
            : "");
}

function nameOf(module: IIndexedModule, value: ISqlValue): string {
    return excerpt(module.source, value.first.start, value.last.end, 40);
}
