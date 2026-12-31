import * as fs from "fs";

import { rslFileHeader } from "../analysis/fileHeader";
import { decodeRslSource } from "../core/textDecoding";

/**
 * Поиск текста по проекту в кодировке каждого файла.
 *
 * Вопросы вроде «где выводится сообщение "Документ не найден"» или «где
 * используется поле t_name» — про текст, а не про имена. grep их не решает:
 * кириллица в CP866 для него — другие байты, а файлы проекта в трёх
 * кодировках. Здесь искомое переводится в байты каждой кодировки заранее, с
 * обоими регистрами каждой буквы, и файл проверяется без декодирования:
 * 5831 файл (104 МБ) — около 0,1 с сверх чтения. Декодируются только файлы,
 * где нашлось, — чтобы отдать строки и номера.
 */

export interface IRslTextHit {
    file: string;
    /** С единицы. */
    line: number;
    text: string;
    /** Сколько пробелов стояло перед text. */
    indent: number;
    /** Строка — из шапки файла: по ней видно, о чём он. */
    header: boolean;
    /** Где в строке файла начинаются совпадения, с нуля. */
    places: number[];
}

export interface IRslTextSearchResult {
    hits: IRslTextHit[];
    /** Совпадений по файлам, включая не попавшие в hits. */
    perFile: Map<string, number>;
    total: number;
}

const CP866 = new TextDecoder("ibm866");

/** Байт CP866 по символу: таблица один раз на процесс. */
const CP866_BYTE = (() => {
    const map = new Map<string, number>();

    for (let byte = 0; byte < 256; byte++) {
        const char = CP866.decode(Uint8Array.of(byte));

        if (!map.has(char)) {
            map.set(char, byte);
        }
    }

    return map;
})();

const hex = (byte: number): string => "\\x" + byte.toString(16).padStart(2, "0");

function caseVariants(char: string): string[] {
    return [...new Set([char, char.toLowerCase(), char.toUpperCase()])]
        .filter(item => [...item].length === 1);
}

/**
 * Шаблон по байтам CP866 для строки latin1: по классу байтов на символ.
 *
 * Символ, которого в CP866 нет, делает поиск в таких файлах невозможным —
 * тогда шаблона нет.
 */
function cp866Pattern(query: string): RegExp | undefined {
    const parts: string[] = [];

    for (const char of query) {
        const bytes = caseVariants(char)
            .map(item => CP866_BYTE.get(item))
            .filter((item): item is number => item !== undefined);

        if (bytes.length === 0) {
            return undefined;
        }

        parts.push("[" + [...new Set(bytes)].map(hex).join("") + "]");
    }

    return new RegExp(parts.join(""), "u");
}

function anyOf(patterns: ReadonlyArray<RegExp | undefined>): RegExp | undefined {
    const known = patterns.flatMap(item => item ? [item.source] : []);

    return known.length > 0 ? new RegExp(known.join("|"), "u") : undefined;
}

/** То же для байтов UTF-8. */
function utf8Pattern(query: string): RegExp {
    return new RegExp([...query].map(char => "(?:" + caseVariants(char)
        .map(item => [...Buffer.from(item, "utf8")].map(hex).join(""))
        .join("|") + ")").join(""), "u");
}

type Encoding = "utf8" | "utf16" | "cp866";

function encodingOf(bytes: Buffer): Encoding {
    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return "utf8";
    }

    if (
        (bytes[0] === 0xFF && bytes[1] === 0xFE) ||
        (bytes[0] === 0xFE && bytes[1] === 0xFF)
    ) {
        return "utf16";
    }

    return "cp866";
}

/**
 * Найти текст во всех файлах, без учёта регистра.
 *
 * @param query несколько вариантов — подойдёт любой.
 * @param limit сколько строк отдать; счёт по файлам — всегда полный.
 * @param word только целым словом: `t_name` без `t_nameaccount`.
 */
export function searchRslText(
    files: readonly string[],
    query: string | readonly string[],
    limit: number,
    word = false,
    /** Сколько первых строк пропустить: они были на прежних страницах. */
    skip = 0
): IRslTextSearchResult {
    const queries = typeof query === "string" ? [query] : query;
    const needles = queries.map(item => item.toLowerCase());
    const whole = word
        ? new RegExp(wholeWord(queries.map(item =>
            item.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")), "giu")
        : undefined;
    const matches = (line: string): number[] => whole
        ? placesOf(whole, line)
        : needles.flatMap(needle => placesOfText(needle, line.toLowerCase()));
    const patterns = {
        cp866: anyOf(queries.map(cp866Pattern)),
        utf8: anyOf(queries.map(utf8Pattern))
    };

    return searchLines(files, limit, skip, matches, bytes => {
        const encoding = encodingOf(bytes);

        return encoding === "utf16" ||
            !!patterns[encoding]?.test(bytes.toString("latin1"));
    });
}

/**
 * Найти строки по регулярному выражению; undefined — в нём ошибка.
 *
 * Отсеять файл по байтам нельзя, поэтому декодируется каждый. Строки сперва
 * проходят выражение попроще: точное с `\b` на русских буквах шло по
 * рабочему проекту 8,5 с, а вместе с отсевом — 0,3 с.
 */
export function searchRslPattern(
    files: readonly string[],
    query: string,
    limit: number,
    word = false,
    skip = 0
): IRslTextSearchResult | undefined {
    /* Привычка из grep -P: регистр и так не различается. */
    const pattern = query.replace(/^\(\?i\)/u, "");
    const source = withRslLetters(pattern, RSL_LETTERS);
    let expression: RegExp;

    try {
        expression = new RegExp(word ? wholeWord(source) : source, "giu");
    } catch (_error) {
        return undefined;
    }

    const loose = looseExpression(pattern);

    return searchLines(files, limit, skip, line =>
        !loose || loose.test(line) ? placesOf(expression, line) : []);
}

/** Начала совпадений; у выражения — флаг «g». */
function placesOf(expression: RegExp, line: string): number[] {
    /* Обычно совпадений нет: test дешевле перебора. */
    expression.lastIndex = 0;

    if (!expression.test(line)) {
        return [];
    }

    expression.lastIndex = 0;

    return [...line.matchAll(expression)].map(({ index }) => index);
}

function placesOfText(needle: string, line: string): number[] {
    const result: number[] = [];

    for (
        let at = line.indexOf(needle);
        at >= 0;
        at = line.indexOf(needle, at + needle.length)
    ) {
        result.push(at);
    }

    return result;
}

/**
 * Быстрое выражение, которое пропускает всё, что пропустит точное.
 *
 * Границы слов убраны, а «буква» — любой знак вне ASCII. Внутри проверки
 * вперёд или назад послабление могло бы обернуться запретом, поэтому с ними
 * отсева нет.
 */
function looseExpression(pattern: string): RegExp | undefined {
    if (/\(\?<?[=!]/u.test(pattern) || !/\\[wWbB]/u.test(pattern)) {
        return undefined;
    }

    try {
        return new RegExp(withRslLetters(pattern, LOOSE_LETTERS), "iu");
    } catch (_error) {
        return undefined;
    }
}

/** Чем заменить `\w`, `\W`, `\b` и `\B`. */
interface ILetters {
    word: string;
    /** То же внутри `[^…]`: послабление там — набор поменьше. */
    wordInNegated: string;
    notWord: string;
    boundary: string;
    notBoundary: string;
}

/** Знаки имени в RSL: с русскими буквами. */
const WORD_CHARS = "\\p{L}\\p{N}_";
const LETTER = "[" + WORD_CHARS + "]";
const RSL_LETTERS: ILetters = {
    word: WORD_CHARS,
    wordInNegated: WORD_CHARS,
    notWord: "^" + WORD_CHARS,
    boundary: `(?:(?<=${LETTER})(?!${LETTER})|(?<!${LETTER})(?=${LETTER}))`,
    notBoundary: `(?:(?<=${LETTER})(?=${LETTER})|(?<!${LETTER})(?!${LETTER}))`
};
/** См. looseExpression. */
const LOOSE_LETTERS: ILetters = {
    word: "A-Za-z0-9_\\u0080-\\u{10FFFF}",
    wordInNegated: "A-Za-z0-9_",
    notWord: "^A-Za-z0-9_",
    boundary: "(?:)",
    notBoundary: "(?:)"
};

/**
 * То же выражение, но буквы — и русские.
 *
 * Для JavaScript `\w` и `\b` знают только латиницу: `macro\s+\w+` молча
 * пропускал бы `Macro Получить_Адрес`. Заодно снимаются лишние «\» (`\"`,
 * `\=`): с флагом «u» они запрещены, а пишут их по привычке.
 */
function withRslLetters(pattern: string, letters: ILetters): string {
    const replaced: Record<string, string> = {
        w: "[" + letters.word + "]",
        W: "[" + letters.notWord + "]",
        b: letters.boundary,
        B: letters.notBoundary
    };
    let result = "";
    /** Начатый набор `[…]`; undefined — вне набора. */
    let set: { negated: boolean; chars: string; notWord: boolean } | undefined;

    for (let at = 0; at < pattern.length; at++) {
        const char = pattern[at];
        const next = pattern[at + 1];

        if (char === "\\" && next !== undefined) {
            at++;

            const kept = /[\p{L}\p{N}^$\\.*+?()[\]{}|/]/u.test(next) ||
                !!set && next === "-" ? char + next : next;

            if (!set) {
                result += replaced[next] || kept;
            } else if (next === "W") {
                set.notWord = true;
            } else {
                set.chars += next !== "w"
                    ? kept
                    : set.negated ? letters.wordInNegated : letters.word;
            }
        } else if (set && char === "]") {
            result += closedSet(set, letters);
            set = undefined;
        } else if (set) {
            set.chars += char;
        } else if (char === "[") {
            const negated = next === "^";

            set = { negated, chars: "", notWord: false };
            at += negated ? 1 : 0;
        } else {
            result += char;
        }
    }

    /* Незакрытый набор остаётся ошибкой: о ней скажет сам RegExp. */
    return set ? result + "[" + set.chars : result;
}

/**
 * Набор `[…]`. «Не буква» внутри него одним знаком не пишется, поэтому
 * `[\W…]` — это выбор из двух наборов, а `[^\W…]` — буква не из остальных.
 */
function closedSet(
    { negated, chars, notWord }: {
        negated: boolean; chars: string; notWord: boolean;
    },
    letters: ILetters
): string {
    if (!notWord) {
        return "[" + (negated ? "^" : "") + chars + "]";
    }

    return negated
        ? "(?:(?![" + chars + "])[" + letters.word + "])"
        : "(?:[" + letters.notWord + "]|[" + chars + "])";
}

function wholeWord(source: string): string {
    return "(?<![\\p{L}\\p{N}_])(?:" + source + ")(?![\\p{L}\\p{N}_])";
}

function searchLines(
    files: readonly string[],
    limit: number,
    skip: number,
    matches: (line: string) => number[],
    /** Может ли в файле что-то найтись: решается без декодирования. */
    mayContain: (bytes: Buffer) => boolean = () => true
): IRslTextSearchResult {
    const result: IRslTextSearchResult = { hits: [], perFile: new Map(), total: 0 };

    for (const file of files) {
        let bytes: Buffer;

        try {
            bytes = fs.readFileSync(file);
        } catch (_error) {
            continue;
        }

        if (!mayContain(bytes)) {
            continue;
        }

        const source = decodeRslSource(bytes).text;
        const lines = source.split(/\r\n|\r|\n/u);
        let header: readonly number[] | undefined;
        let count = 0;

        for (let at = 0; at < lines.length; at++) {
            const places = matches(lines[at]);

            if (places.length === 0) {
                continue;
            }

            count++;

            if (result.total + count > skip && result.hits.length < limit) {
                header ??= rslFileHeader(source)?.lines || [];
                result.hits.push({
                    file,
                    line: at + 1,
                    text: lines[at].trim(),
                    indent: lines[at].length - lines[at].trimStart().length,
                    header: header.includes(at),
                    places
                });
            }
        }

        if (count > 0) {
            result.perFile.set(file, count);
            result.total += count;
        }
    }

    return result;
}
