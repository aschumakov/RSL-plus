/**
 * Не задела ли правка код рядом с собой.
 *
 * Вставленный текст может кончиться незакрытым комментарием, строкой или
 * лишним END — и соседняя команда пропадёт, хотя её никто не трогал. Проверка
 * сравнивает готовый текст с прежним: слова вокруг правок обязаны остаться
 * теми же, а новых ошибок разбора появиться не должно.
 *
 * Зовут её один раз, перед самой правкой: она разбирает файл заново.
 */

import type { IRslToken } from "./lexer";
import { parseRslSyntax } from "./syntaxParser";
import type { IRslParseResult } from "./syntaxTree";

export interface IRslTextEdit {
    start: number;
    end: number;
    text: string;
}

/** Что испортит правка: соседний код или разбор; undefined — ничего. */
export type RslEditHarm = "neighbours" | "syntax";

/** Текст после правок; они не пересекаются и идут по порядку. */
export function withRslEdits(
    source: string, edits: readonly IRslTextEdit[]
): string {
    let result = "";
    let from = 0;

    for (const { start, end, text } of edits) {
        result += source.slice(from, start) + text;
        from = end;
    }

    return result + source.slice(from);
}

export function harmOfRslEdits(
    source: string, edits: readonly IRslTextEdit[]
): RslEditHarm | undefined {
    const before = parse(source);
    const after = parse(withRslEdits(source, edits));
    const written: IRslTextEdit[] = [];
    let shift = 0;

    for (const { start, end, text } of edits) {
        written.push({ start: start + shift, end: start + shift + text.length, text });
        shift += text.length - (end - start);
    }

    if (outside(before, edits) !== outside(after, written)) {
        return "neighbours";
    }

    return after.diagnostics.length > before.diagnostics.length ||
        openBrackets(after) !== openBrackets(before) ? "syntax" : undefined;
}

/** Всё, что написано вокруг правок, вместе с комментариями. */
function outside(
    { lex }: IRslParseResult, edits: readonly IRslTextEdit[]
): string {
    const result: string[] = [];
    let at = 0;

    for (const token of lex.tokens) {
        if (isSpace(token)) {
            continue;
        }

        while (edits[at] && edits[at].end <= token.start) {
            at++;
            /* Слово вокруг правки не должно перебежать на другую сторону. */
            result.push("");
        }

        /* `// пояснение  `: пробелы до конца строки — не соседний код. */
        const raw = token.raw.trimEnd();
        const end = token.start + raw.length;

        if (!edits[at] || end <= edits[at].start) {
            result.push(raw);
        } else if (token.start < edits[at].start || end > edits[at].end) {
            /* Слово склеилось из правки и соседнего кода. */
            result.push("\u0000" + raw);
        }
    }

    return result.concat(new Array(edits.length - at).fill("")).join("\n");
}

function isSpace({ kind }: IRslToken): boolean {
    return kind === "whitespace" || kind === "newline" || kind === "bom";
}

/** О незакрытой скобке разбор не сообщает: он ждёт её до конца файла. */
function openBrackets({ tokens }: IRslParseResult): string {
    const depth = { round: 0, square: 0 };

    for (const { kind, raw } of tokens) {
        if (kind === "symbol") {
            depth.round += raw === "(" ? 1 : raw === ")" ? -1 : 0;
            depth.square += raw === "[" ? 1 : raw === "]" ? -1 : 0;
        }
    }

    return `${depth.round} ${depth.square}`;
}

function parse(source: string): IRslParseResult {
    return parseRslSyntax(source, undefined, { buildExpressionTree: false });
}
