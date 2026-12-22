import type { IRslToken } from "../parsing/lexer";
import { isSemicolon, tokenKey } from "../analysis/codeUnits";

/** Одинаковый код в двух и более местах файла. */
export interface IRepeatedCode {
    /** Участки по порядку: номера первого и последнего токена. */
    places: Array<readonly [number, number]>;
    lines: number;
}

/** Меньше этого повтор проще оставить, чем выносить. */
const MIN_REPEATED_LINES = 15;

/** Короче не ищем: столько лексем бывает и у случайного совпадения. */
const WINDOW = 60;
/** Меньше разных лексем в окне — таблица данных, а не код. */
const MIN_DISTINCT = 8;
const BASE = 16777619;

/**
 * Повторы внутри файла.
 *
 * Сравниваются лексемы, поэтому пробелы, переносы, комментарии и регистр имён
 * не мешают. Скользящий хеш по окну находит первое совпадение, дальше участок
 * продлевается сравнением самих лексем — ошибка хеша повтором не станет.
 */
export function findRepeatedCode(
    tokens: readonly IRslToken[]
): IRepeatedCode[] {
    const ids = numberTokens(tokens);
    const found: IRepeatedCode[] = [];
    const seen = new Map<number, number>();
    const hashes = windowHashes(ids);
    const varied = variedWindows(ids, hashes.length);
    const layout = describeLayout(tokens);
    /** Прошлое совпадение: на том же сдвиге его лексемы уже сверены. */
    let shift = 0;
    let checked = 0;
    let at = 0;

    while (at < hashes.length) {
        const first = varied[at] ? seen.get(hashes[at]) : at;

        if (first === undefined || first === at) {
            if (first === undefined) {
                seen.set(hashes[at], at);
            }

            at++;
            continue;
        }

        let end = at - first === shift ? Math.max(at, checked) : at;

        while (
            end < ids.length && end - at < at - first &&
            ids[end - at + first] === ids[end]
        ) {
            end++;
        }

        shift = at - first;
        checked = end;

        const from = statementStart(layout, at, end);
        const to = statementEnd(layout, from, end);
        const lines = to > from
            ? layout.lines[to - 1] - layout.lines[from] + 1
            : 0;

        if (end - at < WINDOW || lines < MIN_REPEATED_LINES) {
            at++;
            continue;
        }

        addPlace(found, from - shift, from, to - from, lines);
        at = to;
    }

    return found;
}

/**
 * Третье и следующие места — в ту же запись.
 *
 * Участки могут отличаться на строку-другую: копии правят по отдельности.
 */
function addPlace(
    found: IRepeatedCode[],
    original: number,
    copy: number,
    length: number,
    lines: number
): void {
    const place = [copy, copy + length - 1] as const;

    for (const item of found) {
        const [start, end] = item.places[0];
        const common = Math.min(end, original + length - 1) -
            Math.max(start, original) + 1;

        if (common * 5 >= Math.max(end - start + 1, length) * 4) {
            item.places.push(place);

            return;
        }
    }

    found.push({
        places: [[original, original + length - 1], place],
        lines
    });
}

function numberTokens(tokens: readonly IRslToken[]): Int32Array {
    const numbers = new Map<string, number>();
    const ids = new Int32Array(tokens.length);

    tokens.forEach((token, at) => {
        const key = tokenKey(token);
        let id = numbers.get(key);

        if (id === undefined) {
            id = numbers.size + 1;
            numbers.set(key, id);
        }

        ids[at] = id;
    });

    return ids;
}

function windowHashes(ids: Int32Array): Int32Array {
    const count = Math.max(0, ids.length - WINDOW + 1);
    const hashes = new Int32Array(count);
    let hash = 0;
    let oldest = 1;

    for (let at = 0; at < WINDOW; at++) {
        oldest = Math.imul(oldest, BASE);
    }

    for (let at = 0; at < ids.length; at++) {
        hash = (Math.imul(hash, BASE) + ids[at]) | 0;

        if (at >= WINDOW) {
            hash = (hash - Math.imul(ids[at - WINDOW], oldest)) | 0;
        }

        if (at >= WINDOW - 1) {
            hashes[at - WINDOW + 1] = hash;
        }
    }

    return hashes;
}

/**
 * Окна, в которых есть что сравнивать.
 *
 * Таблица чисел вроде `0, 0, 1, 0` совпадает сама с собой в каждой точке.
 * Повтором кода она не является, а сверялась бы дольше всего файла.
 */
function variedWindows(ids: Int32Array, count: number): Uint8Array {
    const varied = new Uint8Array(count);
    const uses = new Int32Array(ids.length + 1);
    let distinct = 0;

    for (let at = 0; at < ids.length; at++) {
        if (uses[ids[at]]++ === 0) {
            distinct++;
        }

        if (at >= WINDOW && --uses[ids[at - WINDOW]] === 0) {
            distinct--;
        }

        if (at >= WINDOW - 1 && distinct >= MIN_DISTINCT) {
            varied[at - WINDOW + 1] = 1;
        }
    }

    return varied;
}

/** Границы операторов и строк, чтобы не искать их для каждого совпадения. */
interface ILayout {
    /** Номер строки кода, на которой стоит лексема. */
    lines: Int32Array;
    /** Лексема начинает строку. */
    opens: Uint8Array;
    /** Ближайшая точка с запятой до лексемы включительно; -1 — нет. */
    semicolon: Int32Array;
    /** Ближайшая точка с запятой от лексемы; длина списка — нет. */
    nextSemicolon: Int32Array;
}

function describeLayout(tokens: readonly IRslToken[]): ILayout {
    const count = tokens.length;
    const lines = new Int32Array(count);
    const opens = new Uint8Array(count);
    const semicolon = new Int32Array(count);
    const nextSemicolon = new Int32Array(count);

    for (let at = 0; at < count; at++) {
        const previous = tokens[at - 1];

        lines[at] = previous
            ? lines[at - 1] + (tokens[at].line === previous.line ? 0 : 1)
            : 0;
        opens[at] = !previous || tokens[at].line !== previous.endLine ? 1 : 0;
        semicolon[at] = isSemicolon(tokens[at])
            ? at
            : previous ? semicolon[at - 1] : -1;
    }

    for (let at = count - 1; at >= 0; at--) {
        nextSemicolon[at] = semicolon[at] === at
            ? at
            : at + 1 < count ? nextSemicolon[at + 1] : count;
    }

    return { lines, opens, semicolon, nextSemicolon };
}

/** Повтор начинается с целого оператора, а не с его середины. */
function statementStart(layout: ILayout, from: number, to: number): number {
    return layout.opens[from]
        ? from
        : Math.min(to, layout.nextSemicolon[from] + 1);
}

function statementEnd(layout: ILayout, from: number, to: number): number {
    return to > from ? Math.max(from, layout.semicolon[to - 1] + 1) : from;
}
