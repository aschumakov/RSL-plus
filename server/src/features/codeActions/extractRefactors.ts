import {
    CodeActionKind,
    type TextEdit,
    type WorkspaceEdit
} from "vscode-languageserver";

import { LITERAL_KEYWORDS, WORD_OPERATORS } from "../../language/rslLanguageReference";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier,
    tokenIndexAtOffset
} from "../../parsing/lexer";
import { type IRslChanges, RslCallEffects } from "../../analysis/callEffects";
import { isWritten } from "../../analysis/flow/wordUse";
import { isSemicolon } from "../../analysis/codeUnits";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule } from "../../workspaceIndex";
import {
    freeRslName,
    keyword,
    replaceRslCode,
    singleFileEdit,
    type IRslRefactor,
    type IRslRefactorContext
} from "./refactorRegistry";
import {
    lineIndent,
    enclosingRslProcedure,
    enclosingRslWith,
    isWholeRslExpression,
    rslNamesInUse,
    rslReferencesTo,
    rslStatementAround,
    rslTokensIn,
    startsRslLine,
    RSL_HEADER_WORDS,
    RSL_STATEMENT_WORDS
} from "../../analysis/procedureScope";

import { lineBreakEnd, rangeInModule } from "../../core/documentPosition";
/**
 * Extract Variable и Inline Variable.
 *
 * Оба действия предлагаются только там, где перенос доказуемо ничего не
 * меняет. Что именно проверяется, написано у каждого правила; общее правило
 * одно: сомнение — повод не предлагать действие вовсе. Рефакторинг, который
 * иногда портит код, хуже отсутствующего: за отсутствующим человек идёт
 * править руками, а испорченное он находит на рабочем месте.
 */

const WORD_OPERATOR_SET = new Set<string>(WORD_OPERATORS);
const LITERAL_SET = new Set<string>(LITERAL_KEYWORDS);

/** Выделение без пробелов по краям. */
function trimmed(
    module: IIndexedModule,
    start: number,
    end: number
): { start: number; end: number } {
    const source = module.source;
    let from = Math.max(0, Math.min(start, source.length));
    let to = Math.max(from, Math.min(end, source.length));

    while (from < to && /\s/u.test(source.charAt(from))) {
        from++;
    }

    while (to > from && /\s/u.test(source.charAt(to - 1))) {
        to--;
    }

    return { start: from, end: to };
}

/**
 * Годится ли выделенное на роль выражения.
 *
 * Скобки обязаны быть закрыты внутри выделения, ключевых слов оператора быть
 * не должно, `;` — тоже. Отдельно запрещена передача по ссылке: `@value` —
 * это не значение, а адрес, и вычислить его заранее в переменную нельзя.
 */
function looksLikeExpression(tokens: readonly IRslToken[]): boolean {
    if (tokens.length === 0) {
        return false;
    }

    let depth = 0;

    for (const token of tokens) {
        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[") {
                depth++;
            } else if (token.raw === ")" || token.raw === "]") {
                depth--;

                if (depth < 0) {
                    return false;
                }
            } else if (token.raw === ";" || token.raw === "@") {
                return false;
            } else if (
                (token.raw === "=" || token.raw === ",") && depth === 0
            ) {
                /* Присваивание и список имён — не выражение. */
                return false;
            }

            continue;
        }

        if (
            token.kind === "identifier" &&
            RSL_STATEMENT_WORDS.has(normalizeIdentifier(token.value))
        ) {
            return false;
        }
    }

    if (depth !== 0) {
        return false;
    }

    const first = tokens[0];
    const last = tokens[tokens.length - 1];

    /* Выражение не начинается запятой и не кончается ею или оператором. */
    return !isDangling(first) && !isDangling(last);
}

function isDangling(token: IRslToken): boolean {
    if (token.kind === "symbol") {
        return token.raw !== "(" && token.raw !== ")" &&
            token.raw !== "[" && token.raw !== "]";
    }

    return token.kind === "identifier" &&
        WORD_OPERATOR_SET.has(normalizeIdentifier(token.value));
}

/** Одиночное имя или литерал: заводить под него переменную незачем. */
function isTrivial(tokens: readonly IRslToken[]): boolean {
    if (tokens.length > 2 && isSymbolToken(tokens[0], "(")) {
        /* Парность скобок уже проверена: `(a)` — то же имя. */
        return isTrivial(tokens.slice(1, -1));
    }

    if (tokens.length !== 1) {
        return false;
    }

    const token = tokens[0];

    return token.kind === "number" ||
        token.kind === "string" ||
        (token.kind === "identifier" &&
            !LITERAL_SET.has(normalizeIdentifier(token.value)));
}

export const extractVariableRefactor: IRslRefactor = {
    id: "extract.variable",
    kind: CodeActionKind.RefactorExtract,
    applies: context => prepareExtractVariable(context)
        ? [{ title: "RSL: вынести выражение в переменную", preferred: true }]
        : [],
    resolve: context => {
        const prepared = prepareExtractVariable(context);

        if (!prepared) {
            return undefined;
        }

        const { module } = context;
        const name = freeRslName(
            "value",
            rslNamesInUse(module, prepared.procedure)
        );
        const eol = module.lex.eol || "\n";
        const declaration = prepared.indent +
            keyword("Var", context.options) + " " + name + " = " +
            module.source.slice(prepared.start, prepared.end) + ";" + eol;
        const edits: TextEdit[] = [
            {
                range: rangeInModule(
                    module,
                    prepared.statementLine,
                    prepared.statementLine
                ),
                newText: declaration
            },
            replaceRslCode(module, prepared.start, prepared.end, name)
        ];

        return singleFileEdit(module, edits);
    }
};

interface IExtractVariablePlan {
    start: number;
    end: number;
    /** Начало строки оператора: перед ней встанет объявление. */
    statementLine: number;
    indent: string;
    procedure: ReturnType<typeof enclosingRslProcedure>;
}

function prepareExtractVariable(
    context: IRslRefactorContext
): IExtractVariablePlan | undefined {
    const { module } = context;
    const { start, end } = trimmed(context.module, context.start, context.end);

    if (end <= start) {
        return undefined;
    }

    const tokens = rslTokensIn(module.syntax.tokens, start, end);

    /* Выделение обязано совпасть с токенами целиком, а не разрезать их. */
    if (
        tokens.length === 0 ||
        tokens[0].start !== start ||
        tokens[tokens.length - 1].end !== end ||
        !looksLikeExpression(tokens) ||
        isTrivial(tokens)
    ) {
        return undefined;
    }

    const procedure = enclosingRslProcedure(module, start);

    if (!procedure) {
        /* Вне процедуры объявление ставить некуда. */
        return undefined;
    }

    const statement = rslStatementAround(module, start);

    if (!statement || statement.start > start || statement.end < end) {
        return undefined;
    }

    /*
     * Оператор обязан начинаться со своей строки.
     *
     * Иначе объявление, вставленное строкой выше, окажется не там: у
     * `if (flag) total = a + b;` строка выше — уже вне условия.
     */
    if (!startsRslLine(module, statement.start)) {
        return undefined;
    }

    const first = lowerBoundTokenIndex(module.syntax.tokens, start);

    /*
     * `Print(a);` — вызов ради действия: от него осталось бы `value;`.
     * Внутри With новое имя может оказаться именем члена его объекта.
     */
    if (
        rslTokensIn(module.syntax.tokens, statement.start, statement.end)
            .every(token => token.start >= start && token.end <= end ||
                isSymbolToken(token, "(") || isSymbolToken(token, ")") ||
                isSymbolToken(token, ";")) ||
        enclosingRslWith(module, statement.start, statement.end)
    ) {
        return undefined;
    }

    if (
        !isWholeRslExpression(
            module.syntax.tokens,
            first,
            first + tokens.length - 1,
            lowerBoundTokenIndex(module.syntax.tokens, statement.start)
        ) ||
        !isSameBefore(context, statement.start, tokens)
    ) {
        return undefined;
    }

    return {
        start,
        end,
        statementLine: statement.start - lineIndent(module, statement.start).length,
        indent: lineIndent(module, statement.start),
        procedure
    };
}

/**
 * Даст ли выражение то же самое, если посчитать его перед оператором.
 *
 * Нет, если до него оператор успевает объявить нужную переменную —
 * `Var tmp = 1, other = tmp + b`, — выполнить вызов, который что-то меняет,
 * прочитать то, что меняет само выражение, или решить, считать ли его вовсе:
 * `b != 0 and a / b > 1`.
 *
 * В `list[i] = v` RSL считает сначала `v`, а потом `i` (проверено на
 * интерпретаторе 30.12.2026).
 */
function isSameBefore(
    { module, index }: IRslRefactorContext,
    from: number,
    value: readonly IRslToken[]
): boolean {
    const tokens = module.syntax.tokens;
    const effects = new RslCallEffects(module, index);
    const at = lowerBoundTokenIndex(tokens, value[0].start);
    const last = at + value.length - 1;

    /* `Fill(doc.f)`: вызов записал бы уже в новую переменную, а не в поле. */
    if (
        !hasRslOperator(value) && effects.isPlace(at, last) &&
        effects.mayChange(at, last)
    ) {
        return false;
    }

    const names = valueNames(value);
    /* Ошибка в значении не должна обогнать ничего, что оставляет след. */
    const pure = !effects.mayFail(at, last);
    const procedure = enclosingRslProcedure(module, value[0].start);
    const steady = pure && procedure !== undefined &&
        [...names].every(name => effects.isLocal(procedure, name));
    const changes = effects.changesOf(at, last);
    const read = new Set<string>();
    const begin = lowerBoundTokenIndex(tokens, from);
    const equals = assignmentIndex(tokens, begin);
    /* Место `list[i]` считается после значения, а не до него. */
    const isIndexLater = equals > 0 && equals < at &&
        isSymbolToken(tokens[begin + 1], "[") &&
        closingIndex(tokens, begin + 1) === equals - 1;
    /*
     * Про вызов слева — `doc.Cells(1, 2).Value = …` — порядок не известен.
     * Это важно, если значение само меняет то, от чего зависит место:
     * `doc.Cells(Next(), 2).Value = Reset()`. Метод чужого объекта переменных
     * файла не трогает.
     */
    let started = false;
    let isTargetTraced = false;
    const targetReads = new Set<string>();
    let traced = false;
    /* Слева есть то, что может остановить программу раньше значения. */
    let fails = false;
    /* По открытым скобкам: где стоит скобка и было ли в ней and или or. */
    const levels = [{ open: -1, choice: false }];
    const earlier = indexesBetween(isIndexLater ? equals + 1 : begin, at);

    if (equals > at) {
        /* Выделено слева: всё значение справа посчитают раньше. */
        earlier.unshift(...indexesBetween(
            equals + 1, statementEndIndex(tokens, equals)
        ));
    }

    for (const current of earlier) {
        const token = tokens[current];

        if (current === begin) {
            /* `and` в значении справа на выделенное слева не влияет. */
            levels[0].choice = false;
        }

        const word = token.kind === "identifier"
            ? normalizeIdentifier(token.value)
            : "";

        if (isSymbolToken(token, "(") || isSymbolToken(token, "[")) {
            levels.push({ open: current, choice: false });
        } else if (isSymbolToken(token, ")") || isSymbolToken(token, "]")) {
            const closed = levels.pop();

            fails ||= closed !== undefined && closed.open > 0 &&
                effects.mayFail(closed.open - 1, closed.open - 1);

            isTargetTraced ||= !started && closed !== undefined &&
                isSymbolToken(tokens[closed.open], "(") &&
                effects.leavesTrace(closed.open - 1, true);

            if (!steady && closed && isSymbolToken(tokens[closed.open], "(") &&
                effects.leavesTrace(closed.open - 1, pure)) {
                traced = true;
            }
        } else if (
            isSymbolToken(token, "=") && levels.length === 1 && !started
        ) {
            started = true;
            traced = false;
            fails = false;
            read.clear();
        } else if (word === "and" || word === "or") {
            levels[levels.length - 1].choice = true;
        } else if (names.has(word) && !isAfterDot(tokens, current) && (
            isSymbolToken(tokens[current - 1], ",") && levels.length === 1 ||
            isDeclaredAt(tokens, current) || effects.mayChange(current) ||
            isSymbolToken(tokens[current - 1], "@")
        )) {
            return false;
        } else if (
            !steady && !isSymbolToken(tokens[current + 1], "(") &&
            effects.leavesTrace(current, pure)
        ) {
            traced = true;
        }

        if (isReadName(tokens, current)) {
            read.add(word);

            if (!started && levels.length > 1) {
                targetReads.add(word);
            }
        }

        /* Имя вызова не в счёт: вызов выполнится на закрывающей скобке. */
        fails ||= !isSymbolToken(tokens[current + 1], "(") &&
            effects.mayFail(current, current);
    }

    if (traced || (fails || isTargetTraced) && changes.traced ||
        isReadChanged(effects, procedure, changes, read) ||
        isReadChanged(effects, procedure, changes, targetReads)) {
        return false;
    }

    /* `a != null and a + 1 > 2`: условие слева проверяет ту же переменную. */
    return !levels.some(({ choice }) => choice) ||
        pure && ![...names].some(name => read.has(name));
}

/** Номера от первого до последнего, не включая его. */
function indexesBetween(from: number, to: number): number[] {
    return Array.from({ length: Math.max(0, to - from) }, (_, at) => from + at);
}

/** Где кончается оператор: его `;` или конец файла. */
function statementEndIndex(tokens: readonly IRslToken[], from: number): number {
    let at = from;

    while (at < tokens.length && !isSemicolon(tokens[at])) {
        at++;
    }

    return at;
}

/** Знак `=` присваивания; -1 — оператор не присваивает или объявляет. */
function assignmentIndex(tokens: readonly IRslToken[], begin: number): number {
    if (RSL_STATEMENT_WORDS.has(normalizeIdentifier(tokens[begin].value))) {
        return -1;
    }

    const end = statementEndIndex(tokens, begin);

    for (let at = begin; at < end; at++) {
        if (isSymbolToken(tokens[at], "(") || isSymbolToken(tokens[at], "[")) {
            at = closingIndex(tokens, at);
        } else if (isSymbolToken(tokens[at], "=")) {
            return at;
        }
    }

    return -1;
}

/** Парная скобка; непарная тянется до конца файла. */
function closingIndex(tokens: readonly IRslToken[], open: number): number {
    let depth = 0;

    for (let at = open; at < tokens.length; at++) {
        if (isSymbolToken(tokens[at], "(") || isSymbolToken(tokens[at], "[")) {
            depth++;
        } else if (
            (isSymbolToken(tokens[at], ")") || isSymbolToken(tokens[at], "]")) &&
            --depth === 0
        ) {
            return at;
        }
    }

    return tokens.length;
}

/** Имя переменной или поле, которое здесь читают. */
function isReadName(tokens: readonly IRslToken[], at: number): boolean {
    return tokens[at].kind === "identifier" &&
        !isSymbolToken(tokens[at + 1], "=") &&
        !isSymbolToken(tokens[at + 1], "(") &&
        !RSL_STATEMENT_WORDS.has(normalizeIdentifier(tokens[at].value)) &&
        !WORD_OPERATOR_SET.has(normalizeIdentifier(tokens[at].value)) &&
        !LITERAL_SET.has(normalizeIdentifier(tokens[at].value));
}

/** Меняет ли вычисление то, что рядом читают: порядок тогда важен. */
function isReadChanged(
    effects: RslCallEffects,
    procedure: RslSymbol | undefined,
    changes: IRslChanges,
    read: ReadonlySet<string>
): boolean {
    return [...read].some(name => changes.names.has(name) ||
        changes.outside &&
            !(procedure && effects.isLocal(procedure, name)));
}

function isDeclaredAt(tokens: readonly IRslToken[], at: number): boolean {
    return tokens[at - 1]?.kind === "identifier" &&
        normalizeIdentifier(tokens[at - 1].value) === "var";
}

/* ── Inline Variable ────────────────────────────────────────────────────── */

interface IInlineVariablePlan {
    /** Границы объявления вместе с точкой с запятой. */
    statement: { start: number; end: number };
    /** Границы значения. */
    value: { start: number; end: number };
    /** Нужны ли скобки вокруг подставляемого значения. */
    parenthesize: boolean;
    references: IRslToken[];
    name: string;
}

export const inlineVariableRefactor: IRslRefactor = {
    id: "inline.variable",
    kind: CodeActionKind.RefactorInline,
    applies: context => {
        const prepared = prepareInlineVariable(context);

        return prepared
            ? [{
                title: "RSL: подставить значение переменной " + prepared.name
            }]
            : [];
    },
    resolve: context => {
        const prepared = prepareInlineVariable(context);

        if (!prepared) {
            return undefined;
        }

        const { module } = context;
        const value = module.source.slice(
            prepared.value.start,
            prepared.value.end
        );
        const text = prepared.parenthesize ? "(" + value + ")" : value;
        const edits: TextEdit[] = prepared.references.map(token =>
            replaceRslCode(module, token.start, token.end, text));

        edits.push({
            range: rangeInModule(
                module,
                prepared.statement.start -
                    lineIndent(module, prepared.statement.start).length,
                lineBreakEnd(module.source, prepared.statement.end)
            ),
            newText: ""
        });

        return singleFileEdit(module, edits) as WorkspaceEdit;
    }
};

function prepareInlineVariable(
    context: IRslRefactorContext
): IInlineVariablePlan | undefined {
    const { module } = context;
    const tokens = module.syntax.tokens;
    /* Бинарный поиск токена под курсором вместо прохода по всему потоку. */
    const found = tokenIndexAtOffset(tokens, context.start);
    const at = found >= 0 && tokens[found].kind === "identifier" ? found : -1;

    if (at < 0) {
        return undefined;
    }

    const name = tokens[at].value;
    const procedure = enclosingRslProcedure(module, tokens[at].start);

    if (!procedure) {
        return undefined;
    }

    const declaration = findDeclaration(module, procedure, name);

    if (!declaration) {
        return undefined;
    }

    const references = rslReferencesTo(module, procedure, name).filter(index =>
        tokens[index].start < declaration.statement.start ||
        tokens[index].start >= declaration.statement.end);

    if (references.length === 0) {
        return undefined;
    }

    const valueTokens = rslTokensIn(
        tokens,
        declaration.value.start,
        declaration.value.end
    );

    if (valueTokens.length === 0 || !looksLikeExpression(valueTokens)) {
        return undefined;
    }

    /* Внутри With те же имена могут быть уже членами его объекта. */
    if (valueNames(valueTokens).size > 0 && references.some(index =>
        enclosingRslWith(module, tokens[index].start) !==
            enclosingRslWith(module, declaration.statement.start))) {
        return undefined;
    }

    const effects = new RslCallEffects(module, context.index);
    const first = lowerBoundTokenIndex(tokens, declaration.value.start);
    const place = !hasRslOperator(valueTokens) &&
        effects.isPlace(first, first + valueTokens.length - 1);

    /*
     * Запись в переменную где-то ещё: к моменту чтения значение уже другое.
     *
     * Последнее чтение вправе стоять в вызове, о котором ничего не известно:
     * после него переменная не нужна. Но не если вызов её точно меняет и не
     * если на её место встанет другая переменная — `Fill(x)` стал бы
     * `Fill(a)` и поменял бы `a`.
     */
    if (references.some((index, order) =>
        isWritten(tokens, index) || effects.mayChange(index) && (
            order < references.length - 1 ||
            place || effects.changesForSure(index) ||
            hasLoopBetween(tokens, declaration.statement.end, index)
        ))) {
        return undefined;
    }

    if (!keepsValue(
        module, procedure, effects, valueTokens, declaration.statement.end,
        references
    )) {
        return undefined;
    }

    return {
        statement: declaration.statement,
        value: declaration.value,
        parenthesize: hasRslOperator(valueTokens),
        references: references.map(index => tokens[index]),
        name
    };
}

/** Есть ли операция вне скобок: `a.b(c + 1)` скобок вокруг не требует. */
export function hasRslOperator(tokens: readonly IRslToken[]): boolean {
    let depth = 0;

    return tokens.some(token => {
        if (token.kind === "identifier") {
            return depth === 0 &&
                WORD_OPERATOR_SET.has(normalizeIdentifier(token.value));
        }

        if (token.kind !== "symbol") {
            return false;
        }

        if (token.raw === "(" || token.raw === "[") {
            depth++;
        } else if (token.raw === ")" || token.raw === "]") {
            depth--;
        } else {
            return depth === 0 && token.raw !== ".";
        }

        return false;
    });
}

/**
 * Объявление `Var name = значение;` — единственное и с одним именем.
 *
 * `Var a, b;` и `Var a;` без значения не подходят: подставлять нечего, а
 * вырезать одно имя из списка — уже другая правка.
 */
function findDeclaration(
    module: IIndexedModule,
    procedure: RslSymbol,
    name: string
): { statement: { start: number; end: number }; value: { start: number; end: number } } | undefined {
    const tokens = module.syntax.tokens;
    const wanted = normalizeIdentifier(name);
    let found;

    for (
        let index = lowerBoundTokenIndex(tokens, procedure.range.start);
        index + 3 < tokens.length && tokens[index].end <= procedure.range.end;
        index++
    ) {
        const word = tokens[index];

        if (
            word.kind !== "identifier" ||
            normalizeIdentifier(word.value) !== "var" ||
            tokens[index + 1].kind !== "identifier" ||
            normalizeIdentifier(tokens[index + 1].value) !== wanted ||
            tokens[index + 2].kind !== "symbol" ||
            tokens[index + 2].raw !== "="
        ) {
            continue;
        }

        const statement = rslStatementAround(module, word.start);

        if (
            !statement ||
            statement.start !== word.start ||
            !startsRslLine(module, statement.start)
        ) {
            return undefined;
        }

        /* Точка с запятой в значение не входит: statement.end стоит за ней. */
        const value = rslTokensIn(
            tokens,
            tokens[index + 3].start,
            statement.end - 1
        );

        if (value.length === 0) {
            return undefined;
        }

        if (found) {
            /* Два объявления одного имени: какое из них подставлять — неясно. */
            return undefined;
        }

        /* `Var a = 1;;` убирается целиком: одинокая `;` ни к чему. */
        let last = lowerBoundTokenIndex(tokens, statement.end);

        while (
            isSymbolToken(tokens[last], ";") &&
            tokens[last].line === tokens[last - 1].line
        ) {
            last++;
        }

        found = {
            statement: { start: statement.start, end: tokens[last - 1].end },
            value: {
                start: value[0].start,
                end: value[value.length - 1].end
            }
        };
    }

    return found;
}

/**
 * Будет ли значение, посчитанное в месте чтения, тем же самым.
 *
 * Просматривается код от объявления до последнего чтения, а если между ними
 * начался цикл — до конца процедуры: изменение ниже по тексту в цикле
 * случается и до чтения. Отказ — при любом из этих:
 *
 *   чтение вне блока объявления, выше него или во вложенной процедуре;
 *   запись в переменную, из которой посчитано значение, — в том числе под
 *   другим именем: `Test(p, p)` с параметрами по ссылке;
 *   вызов, который мог изменить не местную переменную;
 *   значение с вызовом или то, что может остановить программу, — если
 *   чтение не одно или до него успевает выполниться что-то ещё.
 */
function keepsValue(
    module: IIndexedModule,
    procedure: RslSymbol,
    effects: RslCallEffects,
    value: readonly IRslToken[],
    from: number,
    references: readonly number[]
): boolean {
    const tokens = module.syntax.tokens;
    const first = lowerBoundTokenIndex(tokens, from);
    const last = references[references.length - 1];
    const names = valueNames(value);
    const pure = isPureValue(
        effects, lowerBoundTokenIndex(tokens, value[0].start), value
    );
    const callsMatter = !pure || [...names].some(name =>
        !effects.isLocal(procedure, name));
    const start = lowerBoundTokenIndex(tokens, value[0].start);
    const changes = effects.changesOf(start, start + value.length - 1);

    if (references[0] < first || (!pure && references.length > 1)) {
        return false;
    }

    /*
     * Остаток оператора после последнего чтения: переменную в аргументе
     * вызов читает не сразу, и соседний аргумент успеет её поменять —
     * `Look(x, Change(a))`.
     */
    let tail = last;

    while (
        tail + 1 < tokens.length && !isSemicolon(tokens[tail]) &&
        tokens[tail + 1].end <= procedure.range.end
    ) {
        tail++;
    }

    /* `Load(a)` посчитают на месте, а переменную вызов прочтёт позже. */
    const place = !hasRslOperator(value) &&
        effects.isPlace(start, start + value.length - 1);
    /* Меняет ли это место остатка оператора то, из чего посчитано значение. */
    const changesInTail = (at: number): boolean => {
        const token = tokens[at];

        if (token.kind !== "identifier") {
            return false;
        }

        /* `d.ChangeIt()` — метод: он меняет и переменные файла. */
        if (isAfterDot(tokens, at)) {
            return callsMatter && place && effects.leavesTrace(at, pure);
        }

        const word = normalizeIdentifier(token.value);

        return names.has(word) &&
                (isWritten(tokens, at) || effects.mayChange(at)) ||
            isWritten(tokens, at) && [...names].some(name =>
                effects.mayBeSame(procedure, name, word)) ||
            callsMatter && effects.mayCall(at);
    };
    /* Открытые скобки: true — скобка вызова, он выполнится на закрывающей. */
    const brackets: boolean[] = [];
    let depth = 0;
    let loop = false;
    /* Перед чтением есть то, что может остановить программу раньше вызова. */
    let fails = false;

    for (
        let at = first;
        at < tokens.length && tokens[at].end <= procedure.range.end &&
            (at <= tail || loop);
        at++
    ) {
        const token = tokens[at];

        if (at > last && !loop) {
            if (at > tail) {
                break;
            }

            if (changesInTail(at)) {
                return false;
            }

            continue;
        }

        if (at < last) {
            /* Куда присваивают, с порядком вызовов в значении не связано. */
            fails = !(isSymbolToken(token, "=") && brackets.length === 0) &&
                (fails || !isSymbolToken(tokens[at + 1], "(") &&
                    effects.mayFail(at, at));
        }

        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[") {
                const before = tokens[at - 1];

                brackets.push(
                    token.raw === "(" && before?.kind === "identifier" &&
                    !WORD_OPERATOR_SET.has(normalizeIdentifier(before.value)) &&
                    !RSL_STATEMENT_WORDS.has(normalizeIdentifier(before.value))
                );
            } else if (token.raw === ")" || token.raw === "]") {
                if (brackets.pop() && callsMatter) {
                    return false;
                }

                if (!pure) {
                    return false;
                }
            } else if (token.raw === ";" && !pure) {
                return false;
            }

            continue;
        }

        if (token.kind !== "identifier") {
            continue;
        }

        if (isAfterDot(tokens, at)) {
            /* `d.ChangeIt;` без скобок — тоже вызов. */
            if (callsMatter && !isSymbolToken(tokens[at + 1], "(") &&
                effects.leavesTrace(at, true)) {
                return false;
            }

            continue;
        }

        const word = normalizeIdentifier(token.value);

        if (names.has(word) &&
            (isWritten(tokens, at) || effects.mayChange(at))) {
            return false;
        }

        /* `b = 7` меняет и `a`, если процедуру вызвали как `Test(p, p)`. */
        if (isWritten(tokens, at) && [...names].some(name =>
            effects.mayBeSame(procedure, name, word))) {
            return false;
        }

        /* Вызов без скобок; со скобками выполнится на закрывающей. */
        if (callsMatter && !isSymbolToken(tokens[at + 1], "(") &&
            effects.mayCall(at)) {
            return false;
        }

        if (word === "while" || word === "for") {
            loop = true;
        }

        /* Значение меняет то, что теперь прочитают раньше него. */
        if (at < last && isReadName(tokens, at) &&
            isReadChanged(effects, procedure, changes, new Set([word]))) {
            return false;
        }

        if (at > last) {
            continue;
        }

        if (word === "macro" || word === "class" || word === "onerror") {
            return false;
        }

        if (RSL_HEADER_WORDS.has(word) && word !== "elif") {
            depth++;
        } else if (word === "end") {
            depth--;
        }

        if (
            depth < 0 ||
            (depth === 0 && (word === "else" || word === "elif")) ||
            /* Чтение в цикле или за `and`: выполнится не ровно один раз. */
            (!pure && (loop || word === "and" || word === "or"))
        ) {
            return false;
        }
    }

    return !fails || pure || !changes.traced;
}

/** Имена, которые читает выражение: без операторов и членов объектов. */
function valueNames(value: readonly IRslToken[]): Set<string> {
    return new Set(value
        .filter((token, at) => token.kind === "identifier" &&
            !WORD_OPERATOR_SET.has(normalizeIdentifier(token.value)) &&
            !isAfterDot(value, at))
        .map(token => normalizeIdentifier(token.value)));
}

/** Значение без вызовов, и программу оно не остановит. */
function isPureValue(
    effects: RslCallEffects,
    /** Номер первого токена значения в файле. */
    first: number,
    value: readonly IRslToken[]
): boolean {
    return !effects.mayFail(first, first + value.length - 1) &&
        !value.some((_token, at) => effects.mayCall(first + at));
}

/** Начался ли между объявлением и чтением цикл, который ещё не кончился. */
function hasLoopBetween(
    tokens: readonly IRslToken[],
    from: number,
    to: number
): boolean {
    const blocks: boolean[] = [];

    for (let at = lowerBoundTokenIndex(tokens, from); at < to; at++) {
        const word = tokens[at].kind === "identifier" && !isAfterDot(tokens, at)
            ? normalizeIdentifier(tokens[at].value)
            : "";

        if (RSL_HEADER_WORDS.has(word) && word !== "elif" &&
            word !== "onerror") {
            blocks.push(word === "while" || word === "for");
        } else if (word === "end") {
            blocks.pop();
        }
    }

    return blocks.includes(true);
}
