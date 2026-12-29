/**
 * Значения, которые помнит обход SQL: тексты, массивы параметров, команды и
 * наборы по ним.
 *
 * Ветки дают несколько вариантов значения, и каждый помнит, из какой он ветки:
 * текст из IF с параметрами из ELSE не встретится. Команда хранит и то, что с
 * ней уже сделали: какие параметры добавили, выполнили ли её и какой набор по
 * ней ещё не читали.
 */

import type { IRslToken } from "../../parsing/lexer";
import { UNKNOWN_SQL, type ISqlParameter } from "./sqlBinding";
import { gluedWord } from "./sqlMistakes";

export type SqlParameterList = readonly ISqlParameter[];

/** Через какую ветку каждого IF прошло выполнение: начало IF → номер. */
type Arms = ReadonlyMap<number, number>;

export interface IVariant<T> {
    value: T;
    arms: Arms;
    /** У текста — где слова могли слипнуться; см. Seams. */
    seams?: Seams;
    /** У текста — последний кусок: следующий может к нему прилипнуть. */
    tail?: string;
}

/** Стык в тексте, судьба которого ещё не известна. */
interface ISeam {
    /** Строка, перед которой потерян пробел. */
    token: IRslToken;
    /** Что получилось: `t_legalformfrom`. */
    word: string;
    at: number;
}

/**
 * Подозрительные стыки внутри значения строки.
 *
 * Стык принадлежит тексту, который из него получился, а не файлу: такая же
 * пара слов бывает и в другом запросе. Дерево, а не список: склейка из тысячи
 * кусков не копирует его тысячу раз.
 */
export type Seams =
    | ISeam
    | { left?: Seams; right?: Seams; shift: number };

export type Texts = readonly IVariant<string>[];
export type Lists = readonly IVariant<SqlParameterList>[];

export interface ICommand {
    kind: "command";
    texts: Texts;
    /** undefined — параметры добавлялись неизвестно как. */
    lists: Lists | undefined;
    /**
     * Наборы, которые по команде создали, но ещё не читали: место каждого.
     * Запрос уйдёт при первом чтении, а до него параметры ещё добавят.
     */
    opened: readonly IVariant<number>[];
    /** Уже выполнена: набор по ней — не второй запрос. */
    executed: boolean;
}

/** Другое имя команды или набор по ней: `c = cmd`, `RsdRecordset(cmd)`. */
export interface IReference {
    kind: "reference";
    /** Под какими именами команда лежит в IFlow; в разных ветках — разными. */
    names: readonly string[];
    isRecordset: boolean;
}

export type Value =
    | { kind: "text"; texts: Texts }
    | { kind: "list"; lists: Lists }
    | ICommand
    | IReference;

export interface IFlow {
    values: Map<string, Value>;
    /** Сюда выполнение не доходит: ветка закончилась RETURN или EXIT. */
    dead: boolean;
}

/** Вариантов больше — считаем значение неизвестным. */
const MAX_VARIANTS = 24;
export const NO_ARMS: Arms = new Map();
export const UNKNOWN: Texts = always(UNKNOWN_SQL);
export const NO_PARAMETERS: Lists = always([]);

export function commandOf(
    texts: Texts, lists: Lists | undefined
): ICommand {
    return { kind: "command", texts, lists, opened: [], executed: false };
}

/** Варианты, возможные вместе с этими ветками. */
export function withinArms<T>(
    items: readonly IVariant<T>[], arms: Arms
): readonly IVariant<T>[] {
    return arms.size === 0
        ? items : items.filter(item => together(item.arms, arms));
}

export function copyOf(flow: IFlow): IFlow {
    return { values: new Map(flow.values), dead: flow.dead };
}

/** Значение, которое от веток не зависит. */
export function always<T>(value: T): readonly IVariant<T>[] {
    return [{ value, arms: NO_ARMS }];
}

/** Могли ли оба значения получиться за один проход. */
export function together(left: Arms, right: Arms): boolean {
    for (const [branch, arm] of left) {
        if ((right.get(branch) ?? arm) !== arm) {
            return false;
        }
    }

    return true;
}

export function withParameter(lists: Lists, parameter: ISqlParameter): Lists {
    return lists.map(({ value, arms }) =>
        ({ value: [...value, parameter], arms }));
}

/** Подозрительные стыки по порядку, с местами в готовом тексте. */
export function placesOf(seams: Seams | undefined): ISeam[] {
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
export function joined(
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
export function merge(flows: readonly IFlow[], branch?: number): IFlow {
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
    /** Команды, чьё второе имя после веток значит неизвестно что. */
    const shared = new Set<string>();

    for (const name of new Set(live.flatMap(flow => [...flow.values.keys()]))) {
        const merged = mergeValues(live.map(flow =>
            [flow.values.get(name), flow.arm] as const), branch);

        if (merged) {
            values.set(name, merged);
            continue;
        }

        for (const { values: known } of live) {
            const value = known.get(name);

            if (value?.kind === "reference") {
                value.names.forEach(command => shared.add(command));
            }
        }
    }

    for (const name of shared) {
        const command = values.get(name);

        if (command?.kind === "command") {
            values.set(name, { ...command, lists: undefined });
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

    const kinds = new Set(values.flatMap(([value]) => value?.kind ?? []));

    if (kinds.size > 1) {
        return undefined;
    }

    if (kinds.has("reference")) {
        return mergeReferences(values.map(([value]) => value));
    }

    const isCommand = kinds.has("command");
    const texts: IVariant<string>[] = [];
    const lists: IVariant<SqlParameterList>[] = [];
    let listsKnown = true;
    const mark = <T>(
        { arms, ...item }: IVariant<T>, arm: number
    ): IVariant<T> => ({
        ...item,
        arms: branch === undefined ? arms : new Map([...arms, [branch, arm]])
    });

    for (const [value, arm] of values) {
        /* Нет значения — в этой ветке текст неизвестен. */
        texts.push(...(value && "texts" in value ? value.texts : UNKNOWN)
            .map(text => mark(text, arm)));

        if (value && "lists" in value && value.lists) {
            lists.push(...value.lists.map(list => mark(list, arm)));
        } else if (value || !isCommand) {
            /* Команды здесь могло и не быть: её параметры это не меняет. */
            listsKnown = false;
        }
    }

    const allTexts = variants(texts, text => text) || UNKNOWN;
    const allLists = listsKnown
        ? variants(lists, list => JSON.stringify(list))
        : undefined;

    if (!isCommand) {
        return kinds.has("text")
            ? { kind: "text", texts: allTexts }
            : allLists && { kind: "list", lists: allLists };
    }

    const commands = values.flatMap(([value, arm]) =>
        value?.kind === "command" ? [{ value, arm }] : []);

    return {
        kind: "command",
        texts: allTexts,
        lists: allLists,
        opened: mergeOpened(
            commands.map(({ value, arm }) =>
                value.opened.map(item => ({ item, marked: mark(item, arm) }))),
            values.length
        ),
        executed: commands.every(({ value }) => value.executed)
    };
}

/** На другой команде не выполнится: лишнее имя здесь безвредно. */
function mergeReferences(
    values: readonly (Value | undefined)[]
): IReference | undefined {
    const known = values.filter(value => value?.kind === "reference");
    const { isRecordset } = known[0];

    return known.every(value => value.isRecordset === isRecordset)
        ? {
            kind: "reference",
            names: [...new Set(known.flatMap(value => value.names))],
            isRecordset
        }
        : undefined;
}

/**
 * Набор, созданный до IF, от его веток не зависит: параметр, добавленный в
 * одной из них, — такой же вариант, как и у самой команды.
 */
function mergeOpened(
    branches: readonly (readonly {
        item: IVariant<number>;
        marked: IVariant<number>;
    }[])[],
    /** Сколько веток всего, вместе с теми, где команды нет. */
    count: number
): readonly IVariant<number>[] {
    const all = branches.flat();
    const places = new Map<number, typeof all>();

    for (const place of all) {
        const known = places.get(place.item.value);

        if (known) {
            known.push(place);
        } else {
            places.set(place.item.value, [place]);
        }
    }

    return [...places.values()].flatMap(same => same.length < count
        ? same.map(({ marked }) => marked)
        : [{ ...same[0].item, arms: commonArms(same.map(({ item }) => item)) }]);
}

/** Ветки, в которых варианты сходятся. */
function commonArms(items: readonly IVariant<unknown>[]): Arms {
    return new Map([...items[0].arms].filter(([branch, arm]) =>
        items.every(({ arms }) => arms.get(branch) === arm)));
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
            arms: known ? commonArms([{ value: key, arms }, known]) : arms
        });
    }

    return unique.size > MAX_VARIANTS ? undefined : [...unique.values()];
}

/**
 * Забыть ветки внутри цикла: на другом проходе ветка могла быть другой, и
 * текст с параметрами собираются из разных.
 */
export function withoutArmsAfter(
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
        if (value.kind === "reference") {
            result.set(name, value);
            continue;
        }

        const texts = "texts" in value ? value.texts : [];
        const lists = "lists" in value ? value.lists || [] : [];
        const opened = "opened" in value ? value.opened : [];

        if (!texts.some(inside) && !lists.some(inside) &&
            !opened.some(inside)) {
            result.set(name, value);
        } else if (value.kind === "text") {
            result.set(name, { kind: "text", texts: texts.map(strip) });
        } else if (value.kind === "list") {
            result.set(name, { kind: "list", lists: lists.map(strip) });
        } else {
            result.set(name, {
                ...value,
                texts: texts.map(strip),
                lists: value.lists?.map(strip),
                opened: opened.map(strip)
            });
        }
    }

    return result;
}
