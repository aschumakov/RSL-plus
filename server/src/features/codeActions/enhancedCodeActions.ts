/*
 * Сбор Quick Fix и рефакторингов для места в файле.
 *
 * Исправления выбираются по коду сообщения. Простые — в codeActions,
 * рефакторинги — в refactorRegistry.
 */

import {
    CodeAction,
    CodeActionKind,
    CodeActionParams,
    Diagnostic,
    Position,
    TextEdit,
    WorkspaceEdit
} from "vscode-languageserver";

import { buildRslCodeActions } from "./codeActions";
import type { IDiagnosticData } from "../../diagnostics/diagnosticFactory";
import {
    RslQuickFixRegistry,
    type IRslQuickFixOptions
} from "./quickFixRegistry";
import { RslCallEffects } from "../../analysis/callEffects";
import { hasRslOperator } from "./extractRefactors";
import type { IRslSyntaxNode } from "../../parsing/syntaxParser";
import type { IIndexedModule } from "../../workspaceIndex";
import { RSL_BLOCK_END } from "../../language/rslLanguageReference";
import { applyRslKeywordCase } from "../formatting/formatOptions";
import {
    lineBreakEnd,
    offsetInModule,
    rangeInModule
} from "../../core/documentPosition";
import {
    isSymbolToken,
    isTriviaToken,
    lowerBoundTokenIndex,
    nextCodeTokenIndex,
    previousCodeTokenIndex
} from "../../parsing/lexer";

interface IVariableDeclarationMatch {
    declaration: IRslSyntaxNode;
    declarator: IRslSyntaxNode;
    declarators: IRslSyntaxNode[];
    index: number;
}

/**
 * Единый реестр Quick Fix. Legacy-провайдер остаётся fallback, а новые
 * исправления регистрируются по diagnostic.code без второго switch.
 */
const quickFixRegistry = new RslQuickFixRegistry();
quickFixRegistry.register(
    "unused-declaration",
    (module, diagnostic, _params, { index }) =>
        createRemoveUnusedDeclarationAction(
            module,
            diagnostic,
            new RslCallEffects(module, index)
        )
);
quickFixRegistry.register(
    "string-literal-too-long",
    (module, diagnostic) => createSplitLongStringAction(module, diagnostic)
);
quickFixRegistry.register(
    "redundant-header-semicolon",
    (module, diagnostic) => createRemoveHeaderSemicolonAction(
        module,
        diagnostic
    )
);
quickFixRegistry.register(
    "missing-member-name",
    (module, diagnostic) => createRemoveExtraDotAction(module, diagnostic)
);
quickFixRegistry.register(
    "missing-end",
    (module, diagnostic, _params, options) => createCloseBlockAction(
        module,
        diagnostic,
        options.keywordCase
    )
);
quickFixRegistry.setFallback((module, diagnostic, params, options) =>
    buildRslCodeActions(
        module,
        {
            ...params,
            context: {
                ...params.context,
                diagnostics: [diagnostic]
            }
        },
        options
    )
);

export function buildEnhancedRslCodeActions(
    module: IIndexedModule,
    params: CodeActionParams,
    options: IRslQuickFixOptions = {}
): CodeAction[] {
    return quickFixRegistry.build(module, params, options);
}

/**
 * «Удалить лишнюю ";"» после заголовка блока.
 *
 * Диагностика указывает ровно на эту точку с запятой, поэтому правка
 * однозначна: убрать символ. Тело блока при этом начинает зависеть от
 * условия — именно этого обычно и хотели.
 */
function createRemoveHeaderSemicolonAction(
    module: IIndexedModule,
    diagnostic: Diagnostic
): CodeAction | undefined {
    const tokens = module.lex.tokens;
    const offset = offsetOfPosition(module, diagnostic.range.start);
    const semicolon = tokens.find(token =>
        token.start <= offset && offset < token.end
    );

    if (!semicolon || semicolon.kind !== "symbol" ||
        semicolon.raw !== ";") {
        return undefined;
    }

    const edit: TextEdit = TextEdit.del({
        start: positionOfOffset(module, semicolon.start),
        end: positionOfOffset(module, semicolon.end)
    });

    return {
        title: "Удалить лишнюю \";\"",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: true,
        edit: {
            changes: { [module.uri]: [edit] }
        } as WorkspaceEdit
    };
}

/**
 * «Удалить лишнюю точку» для `obj..field`.
 *
 * Предлагается только когда последовательность однозначна: ровно две точки
 * подряд между именами. Три точки или точка перед скобкой — это уже не
 * опечатка одного символа, и угадывать замысел нельзя.
 */
function createRemoveExtraDotAction(
    module: IIndexedModule,
    diagnostic: Diagnostic
): CodeAction | undefined {
    const tokens = module.lex.tokens;
    const offset = offsetOfPosition(module, diagnostic.range.start);
    const index = tokens.findIndex(token =>
        token.start <= offset && offset < token.end
    );

    if (index < 1) {
        return undefined;
    }

    const dot = tokens[index];

    if (dot.kind !== "symbol" || dot.raw !== ".") {
        return undefined;
    }

    /*
     * Диагностика указывает на первую точку пары, поэтому вторая ищется как
     * следующий значимый токен. Ровно две точки — опечатка одного символа;
     * три — уже нет, и угадывать замысел нельзя.
     */
    const next = nextCodeTokenIndex(tokens, index);
    const previous = previousCodeTokenIndex(tokens, index);
    const isDot = (at: number): boolean => at >= 0 &&
        tokens[at].kind === "symbol" && tokens[at].raw === ".";

    if (!isDot(next) && !isDot(previous)) {
        return undefined;
    }

    /* Пара найдена: лишняя точка — вторая из них. */
    const second = isDot(next) ? next : index;
    const first = isDot(next) ? index : previous;
    const beyond = nextCodeTokenIndex(tokens, second);

    if (isDot(beyond) || isDot(previousCodeTokenIndex(tokens, first))) {
        return undefined;
    }

    const extra = tokens[second];
    const edit: TextEdit = TextEdit.del({
        start: positionOfOffset(module, extra.start),
        end: positionOfOffset(module, extra.end)
    });

    return {
        title: "Удалить лишнюю точку",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: true,
        edit: {
            changes: { [module.uri]: [edit] }
        } as WorkspaceEdit
    };
}

/*
 * Слова, открывающие блок.
 *
 * Список тот же, что у проверки парности END: расходиться им нельзя, иначе
 * исправление предлагалось бы там, где сама проверка блока не видит.
 */
const BLOCK_OPENERS = new Set([
    "macro",
    "class",
    "if",
    "while",
    "for",
    "with"
]);

/**
 * «Добавить end;» для незакрытого блока.
 *
 * Предлагается ТОЛЬКО когда незакрыт ровно один блок: тогда и место вставки, и
 * отступ однозначны. При двух незакрытых блоках закрывать наугад нельзя —
 * получится код, который компилируется иначе, чем задумано.
 */
function createCloseBlockAction(
    module: IIndexedModule,
    diagnostic: Diagnostic,
    keywordCase?: string
): CodeAction | undefined {
    const unclosed = findUnclosedBlocks(module);

    if (unclosed.length !== 1) {
        return undefined;
    }

    const source = module.source;
    const opener = unclosed[0];
    const lineStart = source.lastIndexOf("\n", Math.max(0, opener - 1)) + 1;
    const indent = /^[ \t]*/.exec(source.slice(lineStart, opener))?.[0] || "";
    const eol = module.lex.eol || "\n";
    /* Вставка в конец текста: ниже незакрытого блока ничего нет по определению. */
    const tail = source.replace(/\s+$/, "").length;
    const position = positionOfOffset(module, tail);
    const blockEnd = applyRslKeywordCase(RSL_BLOCK_END, keywordCase);
    const closing = eol + indent + blockEnd + eol;

    return {
        title: "Добавить " + blockEnd,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: true,
        edit: {
            changes: {
                [module.uri]: [TextEdit.insert(position, closing)]
            }
        } as WorkspaceEdit
    };
}

/** Смещения открывающих слов, которым не хватило END. */
function findUnclosedBlocks(module: IIndexedModule): number[] {
    const stack: number[] = [];

    for (const token of module.lex.tokens) {
        if (token.kind !== "identifier") {
            continue;
        }

        const word = token.value.toLowerCase();

        if (BLOCK_OPENERS.has(word)) {
            stack.push(token.start);
            continue;
        }

        if (word === "end") {
            stack.pop();
        }
    }

    return stack;
}

function offsetOfPosition(
    module: IIndexedModule,
    position: Position
): number {
    const lineStarts = module.lex.lineStarts;
    const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));

    return lineStarts[line] + position.character;
}

function positionOfOffset(module: IIndexedModule, offset: number): Position {
    const lineStarts = module.lex.lineStarts;
    let line = 0;

    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= offset) {
        line++;
    }

    return Position.create(line, offset - lineStarts[line]);
}

function createSplitLongStringAction(
    module: IIndexedModule,
    diagnostic: Diagnostic
): CodeAction | undefined {
    const data = diagnostic.data as IDiagnosticData | undefined;
    if (!data?.replacement) {
        return undefined;
    }
    const start = typeof data.start === "number"
        ? data.start
        : offsetInModule(module, diagnostic.range.start);
    const end = typeof data.end === "number"
        ? data.end
        : offsetInModule(module, diagnostic.range.end);
    return {
        title: "Разбить строковый литерал на допустимые части",
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred: true,
        edit: {
            changes: {
                [module.uri]: [{
                    range: rangeInModule(module, start, end),
                    newText: data.replacement
                }]
            }
        }
    };
}

function createRemoveUnusedDeclarationAction(
    module: IIndexedModule,
    diagnostic: Diagnostic,
    effects: RslCallEffects
): CodeAction[] | undefined {
    if (String(diagnostic.code || "") !== "unused-declaration") {
        return undefined;
    }

    const data = diagnostic.data as IDiagnosticData | undefined;

    /* Параметры Macro автоматически не удаляем: сигнатура может быть внешней. */
    if (data?.parameter) {
        return undefined;
    }

    const start = typeof data?.start === "number"
        ? data.start
        : offsetInModule(module, diagnostic.range.start);
    const match = findVariableDeclaration(module.syntax.root, start);

    if (!match) {
        return undefined;
    }

    const edit = buildDeclarationRemovalEdit(module, match);

    if (!edit) {
        return undefined;
    }

    const action = (
        title: string,
        change: TextEdit,
        isPreferred: boolean
    ): CodeAction => ({
        title,
        kind: CodeActionKind.QuickFix,
        diagnostics: [diagnostic],
        isPreferred,
        edit: { changes: { [module.uri]: [change] } }
    });
    const single = match.declarators.length === 1;
    const { called, callStart, fails } = declaredCall(
        module, match.declarator, effects
    );

    if (!called) {
        /*
         * `Var lost = 100 / b`: деление на ноль остановит макрос до того, как
         * выполнится остальное. Без объявления макрос пойдёт дальше — само
         * удаление допустимо, но не по умолчанию.
         */
        return [action(single
            ? fails
                ? "Удалить объявление вместе с вычислением, которое может " +
                    "завершиться ошибкой"
                : "Удалить неиспользуемое объявление"
            : fails
                ? "Удалить переменную вместе с вычислением, которое может " +
                    "завершиться ошибкой"
                : "Удалить переменную из объявления", edit, !fails)];
    }

    /* Вызов мог что-то делать: молча его не убираем. */
    const removal = action(single
        ? "Удалить объявление вместе с вызовом"
        : "Удалить переменную вместе с вызовом", edit, false);

    return single && callStart !== undefined
        ? [action("Убрать переменную, вызов оставить", {
            range: rangeInModule(module, match.declaration.start, callStart),
            newText: ""
        }, true), removal]
        : [removal];
}

/** Есть ли вызов в значении переменной и где он начат, если он там один. */
function declaredCall(
    module: IIndexedModule,
    declarator: IRslSyntaxNode,
    effects: RslCallEffects
): { called: boolean; callStart?: number; fails: boolean } {
    const tokens = module.syntax.tokens;
    const last = lowerBoundTokenIndex(tokens, declarator.end);
    let at = lowerBoundTokenIndex(tokens, declarator.start);

    while (at < last && !isSymbolToken(tokens[at], "=")) {
        at++;
    }

    const value = tokens.slice(at + 1, last);
    const called = value.some((_, index) => effects.mayCall(at + 1 + index));

    return {
        called,
        fails: value.length > 0 && effects.mayFail(at + 1, last - 1),
        callStart: called && !hasRslOperator(value) ? value[0].start : undefined
    };
}

function buildDeclarationRemovalEdit(
    module: IIndexedModule,
    match: IVariableDeclarationMatch
): TextEdit | undefined {
    const semicolon = findDeclarationSemicolon(
        module,
        match.declaration.end
    );

    if (!semicolon) {
        return undefined;
    }

    if (match.declarators.length === 1) {
        const statementStart = includeLeadingIndent(
            module.source,
            match.declaration.start
        );
        const statementEnd = lineBreakEnd(
            module.source,
            semicolon.end
        );

        return {
            range: rangeInModule(module, statementStart, statementEnd),
            newText: ""
        };
    }

    let removalStart: number;
    let removalEnd: number;

    if (match.index < match.declarators.length - 1) {
        const next = match.declarators[match.index + 1];
        const separator = findComma(
            module,
            match.declarator.end,
            next.start
        );

        if (!separator) {
            return undefined;
        }

        /*
         * Оставляем запятую перед текущим элементом и удаляем запятую после
         * него. Поэтому одинаково корректно обрабатываются первый и средний
         * элементы списка: "a, b, c" -> "a, c" при удалении b.
         */
        removalStart = match.declarator.start;
        removalEnd = next.start;
    } else {
        const previous = match.declarators[match.index - 1];
        const separator = findComma(
            module,
            previous.end,
            match.declarator.start
        );

        if (!separator) {
            return undefined;
        }

        removalStart = separator.start;
        removalEnd = semicolon.start;
    }

    return {
        range: rangeInModule(module, removalStart, removalEnd),
        newText: ""
    };
}

function findVariableDeclaration(
    node: IRslSyntaxNode,
    offset: number
): IVariableDeclarationMatch | undefined {
    if (offset < node.start || offset > node.end) {
        return undefined;
    }

    if (node.kind === "VariableDeclaration") {
        const declarators = node.children.filter(child =>
            child.kind === "VariableDeclarator"
        );
        const index = declarators.findIndex(declarator =>
            declarator.start <= offset && offset < declarator.end
        );

        if (index >= 0) {
            return {
                declaration: node,
                declarator: declarators[index],
                declarators,
                index
            };
        }
    }

    for (const child of node.children) {
        const result = findVariableDeclaration(child, offset);

        if (result) {
            return result;
        }
    }

    return undefined;
}

function findDeclarationSemicolon(
    module: IIndexedModule,
    declarationEnd: number
): { start: number; end: number } | undefined {
    for (const token of module.lex.tokens) {
        if (token.end <= declarationEnd) {
            continue;
        }

        if (isTriviaToken(token)) {
            continue;
        }

        return token.kind === "symbol" && token.raw === ";"
            ? { start: token.start, end: token.end }
            : undefined;
    }

    return undefined;
}

function findComma(
    module: IIndexedModule,
    start: number,
    end: number
): { start: number; end: number } | undefined {
    /* Обход участка от нижней границы, а не всего потока с начала. */
    const tokens = module.lex.tokens;

    for (
        let at = lowerBoundTokenIndex(tokens, start);
        at < tokens.length && tokens[at].start <= end;
        at++
    ) {
        const item = tokens[at];

        if (item.end <= end && item.kind === "symbol" && item.raw === ",") {
            return { start: item.start, end: item.end };
        }
    }

    return undefined;
}

function includeLeadingIndent(source: string, start: number): number {
    const lineStart = Math.max(0, source.lastIndexOf("\n", start - 1) + 1);

    return source.substring(lineStart, start).trim().length === 0
        ? lineStart
        : start;
}
