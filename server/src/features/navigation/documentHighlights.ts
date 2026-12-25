/*
 * Подсветка всех мест имени под курсором.
 *
 * Каждое совпавшее имя проверяет resolver, поэтому одноимённое другое
 * объявление не подсвечивается.
 */

import {
    DocumentHighlight,
    DocumentHighlightKind
} from "vscode-languageserver/node";

import { collectFormatSpecifierTokenStarts } from "../../parsing/outputFormParser";
import {
    lowerBoundTokenIndex,
    normalizeIdentifier,
    normalizeReferenceIdentifier,
    tokenAtOffset,
    type IRslToken
} from "../../parsing/lexer";
import type { RslScopeResolver } from "../../scopeResolver";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";

export function buildRslDocumentHighlights(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    offset: number
): DocumentHighlight[] {
    const formatSpecifierStarts = collectFormatSpecifierTokenStarts(
        module.lex.tokens
    );
    const selectedToken = tokenAtOffset(module.syntax.tokens, offset);
    if (selectedToken && formatSpecifierStarts.has(selectedToken.start)) {
        return [];
    }

    const target = resolver.resolveAt(module.uri, module.symbolTree, offset);
    if (!target) {
        return [];
    }

    const targetName = normalizeIdentifier(target.symbol.name);
    const declarationStart = findDeclarationStart(
        index.getModule(target.uri),
        targetName,
        target.symbol.range.start,
        target.symbol.range.end
    );
    const result: DocumentHighlight[] = [];
    const tokens = module.syntax.tokens;

    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
        const token = tokens[tokenIndex];
        if (
            token.kind !== "identifier" ||
            normalizeReferenceIdentifier(token.value) !== targetName ||
            formatSpecifierStarts.has(token.start)
        ) {
            continue;
        }

        const resolved = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            token.start
        );
        if (
            !resolved ||
            resolved.uri !== target.uri ||
            resolved.symbol !== target.symbol
        ) {
            continue;
        }

        const declaration = target.uri === module.uri &&
            declarationStart === token.start;
        const write = declaration || isAssignmentTarget(tokens, tokenIndex);

        result.push({
            range: {
                start: { line: token.line, character: token.character },
                end: { line: token.endLine, character: token.endCharacter }
            },
            kind: write
                ? DocumentHighlightKind.Write
                : DocumentHighlightKind.Read
        });
    }

    return result;
}

function findDeclarationStart(
    module: IIndexedModule | undefined,
    normalizedName: string,
    start: number,
    end: number
): number | undefined {
    if (!module) {
        return undefined;
    }

    /* Обход участка от нижней границы, а не всего потока с начала. */
    const tokens = module.syntax.tokens;

    for (
        let at = lowerBoundTokenIndex(tokens, start);
        at < tokens.length && tokens[at].start <= end;
        at++
    ) {
        const token = tokens[at];

        if (
            token.kind === "identifier" &&
            token.end <= end &&
            normalizeReferenceIdentifier(token.value) === normalizedName
        ) {
            return token.start;
        }
    }

    return undefined;
}

function isAssignmentTarget(
    tokens: readonly IRslToken[],
    index: number
): boolean {
    const next = tokens[index + 1];
    return !!next && next.kind === "symbol" && next.raw === "=";
}
