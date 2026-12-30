/**
 * Процедура целиком в тексте файла: какая это из одноимённых, где она
 * начинается и кончается и годится ли текст, который ставят на её место.
 *
 * Отвечает разбор, а не поиск «Macro … End» по тексту: END бывает и в
 * комментарии, и у IF, а на одной строке с процедурой — соседняя.
 */

import {
    collectUnitNodes,
    fullUnitName,
    unitsNamed,
    wordOf
} from "../analysis/codeUnits";
import {
    isSymbolToken,
    lexRsl,
    lowerBoundTokenIndex,
    type IRslToken
} from "../parsing/lexer";
import { harmOfRslEdits } from "../parsing/editSafety";
import { parseRslSyntax } from "../parsing/syntaxParser";
import type {
    IRslParseResult,
    IRslSyntaxNode
} from "../parsing/syntaxTree";

const UNCHANGED = ". Файл не изменён";
/** Такой текст не кончается там, где кончается процедура. */
const OPEN_ENDED = new Set([
    "missing-end", "unclosed-string", "unclosed-comment",
    "unclosed-square-block"
]);

/** Участок файла и что будет вместо него. */
interface IMacroReplacement {
    start: number;
    end: number;
    text: string;
}

/** Процедура среди токенов: комментарии в них тоже есть. */
interface IMacroTokens {
    node: IRslSyntaxNode;
    modifier?: IRslToken;
    macro: IRslToken;
    end: IRslToken;
    semicolon?: IRslToken;
    /** Комментарий за END; дальше на этой строке ничего нет. */
    comment?: IRslToken;
}

/** undefined — такого объявления нет; несколько — отказ со списком. */
export function findRslUnit(
    source: string, name: string, onlyMacro: boolean
): IRslSyntaxNode | undefined {
    return unitIn(parse(source), source, name, onlyMacro);
}

export function replaceRslMacro(
    source: string,
    name: string,
    /** Файл, как его назвать в отказе. */
    file: string,
    written: string
): IMacroReplacement {
    const parsed = parse(source);
    const node = unitIn(parsed, source, name, true);

    if (!node) {
        throw new Error(`в ${file} нет процедуры ${name}${UNCHANGED}`);
    }

    const old = tokensOf(parsed, node);

    if (!old) {
        throw new Error(
            `у ${name} в ${file} не найден свой End: где она кончается, ` +
            "неясно. Правьте через old" + UNCHANGED
        );
    }

    const next = written.trim();
    const added = wholeMacro(next);

    if (!added) {
        throw new Error(
            "с macro параметр new — одна процедура целиком, от Macro до " +
            "своего End" + UNCHANGED
        );
    }

    /* Забытое в новом тексте private остаётся, как и «;» в файле. */
    const start = (added.modifier && old.modifier || old.macro).start;
    const end = (added.comment && old.comment || old.semicolon || old.end).end;
    const text = old.semicolon && !added.semicolon
        ? next.slice(0, added.end.end) + ";" + next.slice(added.end.end)
        : next;
    const rest = /^[^\r\n]*/u.exec(source.slice(end))?.[0].trim();
    /* `End; // новое` закомментировало бы то, что стоит дальше на строке. */
    const isOpen = lexRsl(next).tokens.at(-1)?.raw.startsWith("//") && rest;
    const replacement = { start, end, text: isOpen ? text + "\n" : text };

    if (harmOfRslEdits(source, [replacement]) === "neighbours" ||
        !keepsOthers(parsed, node, source, replacement)) {
        throw new Error(
            "после такой замены изменились бы и соседние объявления или код" +
            UNCHANGED
        );
    }

    return replacement;
}

function parse(source: string): IRslParseResult {
    return parseRslSyntax(source, undefined, { buildExpressionTree: false });
}

function unitIn(
    { root }: IRslParseResult,
    source: string,
    name: string,
    onlyMacro: boolean
): IRslSyntaxNode | undefined {
    const isWanted = (node: IRslSyntaxNode): boolean =>
        !onlyMacro || node.kind === "MacroDeclaration";
    const found = unitsNamed(root, name).filter(({ node }) => isWanted(node));

    if (found.length === 1) {
        /* Полное имя бывает и у двух объявлений сразу. */
        const same = found[0].name.toLowerCase();

        found.push(...collectUnitNodes(root)
            .filter(node => node !== found[0].node && isWanted(node))
            .map(node => ({ name: fullUnitName(root, node), node }))
            .filter(item => item.name.toLowerCase() === same));
    }

    if (found.length > 1) {
        throw new Error(
            `«${name}» здесь несколько: ` + found.map(item =>
                `${item.name} (строка ${
                    source.slice(0, item.node.start).split("\n").length
                })`).join(", ") +
            (new Set(found.map(item => item.name.toLowerCase())).size > 1
                ? ". Укажите полное имя"
                : onlyMacro ? ". Правьте через old" : ". Читайте через from/to") +
            (onlyMacro ? UNCHANGED : "")
        );
    }

    return found[0]?.node;
}

/** undefined — своего END у процедуры нет. */
function tokensOf(
    { lex }: IRslParseResult, node: IRslSyntaxNode
): IMacroTokens | undefined {
    const tokens = lex.tokens.filter(token =>
        token.kind !== "whitespace" && token.kind !== "newline" &&
        token.kind !== "bom");
    let first = lowerBoundTokenIndex(tokens, node.start);
    const modifier = node.modifier ? tokens[first] : undefined;

    while (tokens[first] && wordOf(tokens[first]) !== "macro") {
        first++;
    }

    let last = lowerBoundTokenIndex(tokens, node.end) - 1;
    const macro = tokens[first];
    const end = tokens[last];

    if (!macro || wordOf(end) !== "end") {
        return undefined;
    }

    const semicolon = isSymbolToken(tokens[last + 1], ";")
        ? tokens[++last] : undefined;
    const comment = tokens[last + 1];
    const { endLine } = tokens[last];

    return {
        node, modifier, macro, end, semicolon,
        comment: comment?.kind === "comment" &&
            comment.line === endLine && comment.endLine === endLine &&
            tokens[last + 2]?.line !== endLine
            ? comment : undefined
    };
}

/** undefined — это не одна законченная процедура. */
function wholeMacro(text: string): IMacroTokens | undefined {
    const parsed = parse(text);
    const node = parsed.root.children.find(({ kind }) =>
        kind === "MacroDeclaration");
    const found = node && tokensOf(parsed, node);

    return found &&
        !parsed.diagnostics.some(({ code }) => OPEN_ENDED.has(code)) &&
        parsed.tokens.every(token =>
            token.start >= found.node.start && token.end <= found.node.end ||
            token === found.semicolon)
        ? found : undefined;
}

/** Остались ли все остальные макросы и классы файла на своих местах. */
function keepsOthers(
    { root }: IRslParseResult,
    replaced: IRslSyntaxNode,
    source: string,
    { start, end, text }: IMacroReplacement
): boolean {
    const next = parse(source.slice(0, start) + text + source.slice(end)).root;
    const written = (where: IRslSyntaxNode, from: number, to: number): string =>
        collectUnitNodes(where)
            .filter(node => node.start < from || node.start >= to)
            .map(node => `${node.kind} ${fullUnitName(where, node)}`)
            .join("\n");

    return written(root, replaced.start, replaced.end) ===
        written(next, replaced.start, start + text.length);
}
