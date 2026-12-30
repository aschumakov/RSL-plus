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
import type { IRslParseResult, IRslSyntaxNode } from "./syntaxTree";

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
    const result = withRslEdits(source, edits);
    const before = parse(source);
    const after = parse(result);
    const written: IRslTextEdit[] = [];
    let shift = 0;

    for (const { start, end, text } of edits) {
        written.push({ start: start + shift, end: start + shift + text.length, text });
        shift += text.length - (end - start);
    }

    if (outside(before, edits) !== outside(after, written)) {
        return "neighbours";
    }

    const known = problemsOf(source, before, edits);

    return [...problemsOf(result, after, written)].some(([where, count]) =>
        count > (known.get(where) || 0)) ||
        declarations(before, edits) !== declarations(after, written)
        ? "syntax" : undefined;
}

/**
 * Ошибки разбора по местам: исправленная не должна скрыть новую.
 *
 * Вне правок ошибка узнаётся по месту в прежнем тексте, внутри — по самой
 * правке. Стоящая вплотную за правкой — тоже её: о пропущенной «;» разбор
 * говорит у следующего слова, а им может стать вставленное.
 */
function problemsOf(
    source: string,
    parsed: IRslParseResult, edits: readonly IRslTextEdit[]
): Map<string, number> {
    const result = new Map<string, number>();
    const places = [
        ...parsed.diagnostics, ...looseBrackets(parsed)
    ].sort((left, right) => left.start - right.start);
    let at = 0;
    let after = 0;

    for (const { code, start } of places) {
        while (edits[at] && edits[at].end <= start) {
            after = edits[at++].end;
        }

        const place = edits[at] && edits[at].start <= start
            ? "правка " + at
            : at > 0 && source.slice(after, start).trim() === ""
                ? "правка " + (at - 1)
                : `${at} ${start - after}`;
        const where = code + " " + place;

        result.set(where, (result.get(where) || 0) + 1);
    }

    return result;
}

/**
 * Скобки без пары. Разбор о них молчит: лишнюю пропускает, а незакрытую ждёт
 * до конца файла и теряет всё, что объявлено ниже. Команду «;» скобка не
 * переживает, поэтому `Bar(1)) + (2;` — две ошибки, хотя скобок поровну.
 */
function looseBrackets(
    { tokens }: IRslParseResult
): Array<{ code: string; start: number }> {
    const result: Array<{ code: string; start: number }> = [];
    let open: IRslToken[] = [];
    const lose = (token: IRslToken): void => {
        result.push({ code: "bracket", start: token.start });
    };

    for (const token of tokens) {
        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(" || token.raw === "[") {
            open.push(token);
        } else if (token.raw === ")" || token.raw === "]") {
            const last = open.at(-1);

            if (last && last.raw === (token.raw === ")" ? "(" : "[")) {
                open.pop();
            } else {
                lose(token);
            }
        } else if (token.raw === ";") {
            open.forEach(lose);
            open = [];
        }
    }

    open.forEach(lose);

    return result;
}

/** Процедуры и классы, которых правка не касалась. */
function declarations(
    { root }: IRslParseResult, edits: readonly IRslTextEdit[]
): string {
    const result: string[] = [];
    const visit = (node: IRslSyntaxNode): void => {
        if (
            (node.kind === "MacroDeclaration" ||
                node.kind === "ClassDeclaration") &&
            !edits.some(({ start, end }) =>
                node.start < end && start < node.end &&
                    (start <= node.start || end >= node.end))
        ) {
            result.push(node.kind + " " + node.name);
        }

        node.children.forEach(visit);
    };

    visit(root);

    return result.join();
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

function parse(source: string): IRslParseResult {
    return parseRslSyntax(source, undefined, { buildExpressionTree: false });
}
