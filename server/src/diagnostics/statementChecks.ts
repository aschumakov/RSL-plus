import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import {
    BRANCH_KEYWORDS,
    END_KEYWORD,
    LITERAL_KEYWORDS,
    STATEMENT_KEYWORDS,
    WORD_OPERATORS
} from "../language/rslLanguageReference";
import { normalizeIdentifier, type IRslToken } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";
import { createOffsetDiagnostic } from "./diagnosticFactory";

/**
 * Проверки одного оператора: то, что видно без вывода типов и без резолвера.
 *
 * Пять правил, у которых общее одно: они срабатывают только там, где вывод
 * доказуем по тексту. Присваивание переменной самой себе, сравнение значения с
 * самим собой, заведомо постоянное условие, повторное условие в цепочке
 * if/elif, выражение без эффекта — каждое из них почти всегда описка, но
 * каждое легко превратить в ложную тревогу, стоит начать угадывать.
 *
 * Отсюда общее правило: любой вызов, индекс или неизвестная конструкция —
 * повод промолчать. `Next() == Next()` может быть верным кодом, `a[i] = a[i]`
 * — тоже: индексатор бывает свойством с побочным эффектом. Молчание в спорном
 * случае дешевле, чем предупреждение, которое приходится объяснять.
 *
 * Все пять живут в одном проходе по токенам: он разбирает поток на операторы и
 * условия, а правила смотрят на готовые куски. Отдельного обхода файла ни у
 * одного правила нет.
 */

export interface IRslStatementCheckOptions {
    /** Значение записано и перезаписано без чтения. */
    overwrittenValue?: boolean;
    selfAssignment: boolean;
    selfComparison: boolean;
    constantCondition: boolean;
    duplicateBranchCondition: boolean;
    unusedExpression: boolean;
    maxProblems: number;
}

const COMPARISON_OPERATORS = new Set(["==", "!=", "<", ">", "<=", ">="]);
const ARITHMETIC_OPERATORS = new Set(["+", "-", "*", "/", "%"]);
const OPENING = new Set(["(", "[", "{"]);
const CLOSING = new Set([")", "]", "}"]);
const STATEMENT_START_KEYWORDS = new Set([
    ...STATEMENT_KEYWORDS,
    ...BRANCH_KEYWORDS,
    END_KEYWORD
]);
const WORD_OPERATOR_SET = new Set(WORD_OPERATORS);
const LITERAL_WORDS = new Set(LITERAL_KEYWORDS);
/* Длина самого длинного ключевого слова: «continue». */
const LONGEST_KEYWORD = 8;
/** Слова, после которых идёт заголовок, а не обычный оператор. */
const HEADER_KEYWORDS = new Set([
    "macro",
    "class",
    "if",
    "elif",
    "while",
    "for",
    "with",
    "onerror"
]);

/**
 * Роль ключевого слова одним поиском.
 *
 * Раньше на каждый короткий идентификатор приходилось два поиска по
 * множествам; на настоящем проекте это половина стоимости обхода, а
 * идентификаторов в нём сотни тысяч.
 */
type RslStatementWordRole = "end" | "header" | "start";

const WORD_ROLES = new Map<string, RslStatementWordRole>();

for (const word of STATEMENT_START_KEYWORDS) {
    WORD_ROLES.set(
        word,
        HEADER_KEYWORDS.has(word) ? "header" : "start"
    );
}

WORD_ROLES.set(END_KEYWORD, "end");
WORD_ROLES.set("else", "end");

/**
 * Разбор потока на операторы и условия.
 *
 * Состояние живёт между вызовами: обход возобновляемый, и порция может
 * кончиться посреди оператора.
 */
export interface IRslStatementScanner {
    /** Очередной токен потока и его номер в нём. */
    accept(token: IRslToken, index: number): void;
}

export function createRslStatementScanner(
    module: IIndexedModule,
    options: IRslStatementCheckOptions,
    result: Diagnostic[],
    /**
     * Поток, по которому идёт обход; по умолчанию весь файл.
     *
     * При точечном пересчёте это токены изменившихся единиц: оператор
     * целиком лежит в своей единице, и соседние ему не нужны.
     */
    scanned?: readonly IRslToken[],
    /**
     * Номера токенов, перед которыми пропущена неизменившаяся единица.
     *
     * Процедура или класс между операторами файла обрывает участок, и без
     * неё `late = 1;` до класса и после него казались бы соседними.
     */
    gaps?: ReadonlySet<number>
): IRslStatementScanner {
    const tokens = scanned || module.syntax.tokens;
    /*
     * Оператор хранится границами в общем потоке, а не своим массивом, и
     * его приметы считаются тем же проходом.
     *
     * Копия каждого оператора и второй проход по нему обходились дороже
     * всей проверки: операторов в проекте десятки тысяч, а находок единицы.
     * Срез делается только для того оператора, который и правда кандидат.
     */
    let start = 0;
    let depth = 0;
    /*
     * Заголовок блока: точки с запятой у него нет, и без отдельной границы
     * он слипался бы с первым оператором тела.
     */
    let header = false;
    /* Приметы текущего оператора: см. IRslStatementShape. */
    let assignment = -1;
    let comparisons = 0;
    let hasCall = false;
    let hasMember = false;
    let hasOperator = false;
    /*
     * Записанные значения, которые ещё никто не прочитал.
     *
     * Имя -> токен присваивания. Живут только внутри прямолинейного участка:
     * любое ветвление, цикл, выход и любой вызов участок обрывают, и всё
     * накопленное забывается. Забыть лишнее — промолчать; не забыть — соврать.
     */
    const pending = new Map<string, IRslToken>();
    /* Есть ли в операторе передача по ссылке: она читает и пишет мимо нас. */
    let hasReference = false;
    /* Имена процедур файла: считаются лениво, нужны только этому правилу. */
    let procedures: Set<string> | undefined;
    const procedureNames = (): Set<string> => {
        procedures = procedures || collectProcedureNames(module);

        return procedures;
    };

    const report = (diagnostic: Diagnostic): void => {
        if (result.length < options.maxProblems) {
            result.push(diagnostic);
        }
    };
    /**
     * Закончить оператор.
     *
     * end — за последним его токеном, next — первый токен следующего.
     * Разница важна: «;» в оператор не входит и следующему не достаётся, а
     * ключевое слово, начавшее новый оператор, достаётся именно ему.
     */
    const flush = (end: number, next: number): void => {
        if (end > start) {
            const length = end - start;
            const first = tokens[start];
            const expression = !hasCall && !hasMember && assignment < 0 && (
                (length === 1 && (
                    first.kind === "string" || first.kind === "number"
                )) ||
                (length >= 3 && hasOperator)
            );
            const interesting = expression ||
                (!hasCall && (assignment >= 0 || comparisons === 1));

            if (interesting) {
                checkStatement(
                    module,
                    options,
                    tokens,
                    start,
                    end,
                    { assignment, comparisons, expression },
                    report
                );
            }

            if (options.overwrittenValue) {
                trackOverwrittenValue(
                    module,
                    tokens,
                    start,
                    end,
                    {
                        assignment,
                        header,
                        hasCall,
                        hasMember,
                        hasReference
                    },
                    pending,
                    procedureNames,
                    report
                );
            }
        }

        start = next;
        header = false;
        assignment = -1;
        comparisons = 0;
        hasCall = false;
        hasMember = false;
        hasOperator = false;
        hasReference = false;
    };

    return {
        accept(token: IRslToken, index: number): void {
            const kind = token.kind;

            if (gaps?.has(index)) {
                flush(index, index);
                pending.clear();
            }

            if (kind === "symbol") {
                const raw = token.raw;

                if (raw === "(" || raw === "[" || raw === "{") {
                    depth++;

                    if (index > start && isCallOpening(tokens, index)) {
                        hasCall = true;
                    }

                    return;
                }

                if (raw === ")" || raw === "]" || raw === "}") {
                    depth = depth > 0 ? depth - 1 : 0;

                    /* Закрылся список параметров заголовка. */
                    if (depth === 0 && header && raw === ")") {
                        flush(index + 1, index + 1);
                    }

                    return;
                }

                if (raw === ".") {
                    hasMember = true;

                    return;
                }

                if (raw === "@") {
                    hasReference = true;

                    return;
                }

                if (depth !== 0) {
                    return;
                }

                if (raw === ";") {
                    flush(index, index + 1);

                    return;
                }

                if (raw === "=") {
                    if (assignment < 0) {
                        assignment = index - start;
                    }

                    return;
                }

                if (COMPARISON_OPERATORS.has(raw)) {
                    comparisons++;
                    hasOperator = true;

                    return;
                }

                if (ARITHMETIC_OPERATORS.has(raw)) {
                    hasOperator = true;
                }

                return;
            }

            if (depth !== 0 || kind !== "identifier") {
                return;
            }

            /*
             * Нормализация — не бесплатная операция, а ключевые слова
             * короткие: длинное имя заведомо не ключевое слово.
             */
            if (token.value.length > LONGEST_KEYWORD) {
                return;
            }

            const word = normalizeIdentifier(token.value);
            const role = WORD_ROLES.get(word);

            if (role === undefined) {
                if (WORD_OPERATOR_SET.has(word)) {
                    hasOperator = true;

                    return;
                }

                /* Заголовок без скобок кончается переводом строки. */
                if (
                    header &&
                    index > start &&
                    token.line > tokens[index - 1].endLine
                ) {
                    flush(index, index);
                }

                return;
            }

            if (role === "end") {
                /* END и ELSE заканчивают оператор и своего не начинают. */
                flush(index, index + 1);
                pending.clear();

                return;
            }

            flush(index, index);
            /*
             * Участок кончился на самом слове, а не на операторе с ним.
             *
             * У END, ELSE и голого CONTINUE оператора нет вовсе: flush по
             * пустому промежутку ничего не делает, и ждать очистки от него
             * значит не заметить ни одной ветви.
             */
            pending.clear();
            header = role === "header";
        }
    };
}

/**
 * Условия ветвлений: по дереву, а не по потоку токенов.
 *
 * У IfStatement, ElseIfClause и WhileStatement заголовок лежит в узле целиком,
 * и цепочка if/elif — это узел вместе со своими ветвями. Собирать то же самое
 * из потока значило бы повторять разбор и ошибаться на недописанном тексте.
 */
export function checkRslConditions(
    module: IIndexedModule,
    options: IRslStatementCheckOptions,
    result: Diagnostic[],
    /**
     * Границы, внутри которых считать; undefined — весь файл.
     *
     * Результат правил условия зависит только от текста своей единицы,
     * поэтому при точечном пересчёте обходить остальные незачем.
     */
    ranges?: readonly { start: number; end: number }[]
): void {
    if (
        !options.selfComparison &&
        !options.constantCondition &&
        !options.duplicateBranchCondition
    ) {
        return;
    }

    const report = (diagnostic: Diagnostic): void => {
        if (result.length < options.maxProblems) {
            result.push(diagnostic);
        }
    };

    const insideRanges = (node: IRslSyntaxNode): boolean =>
        ranges === undefined ||
        ranges.some(range =>
            node.end >= range.start && node.start <= range.end);

    const visit = (node: IRslSyntaxNode): void => {
        /*
         * Внутрь объявлений переменных и параметров ветвления не
         * попадают, а узлов таких в файле больше всего.
         */
        if (!CONTAINER_KINDS.has(node.kind) || !insideRanges(node)) {
            return;
        }

        if (node.kind === "IfStatement") {
            const chain: IRslChainCondition[] = [];

            checkOneCondition(module, options, node, chain, report);

            for (const child of node.children) {
                if (child.kind === "ElseIfClause") {
                    checkOneCondition(module, options, child, chain, report);
                }
            }
        } else if (node.kind === "WhileStatement") {
            checkOneCondition(module, options, node, undefined, report);
        }

        for (const child of node.children) {
            visit(child);
        }
    };

    visit(module.syntax.root);
}

/**
 * Узлы, внутри которых бывают ветвления.
 *
 * Обход условий заходит только в них: у объявления переменной или
 * параметра детей-ветвлений не бывает, а таких узлов в файле большинство.
 */
const CONTAINER_KINDS = new Set([
    "CompilationUnit",
    "MacroDeclaration",
    "ClassDeclaration",
    "IfStatement",
    "ElseIfClause",
    "ElseClause",
    "WhileStatement",
    "ForStatement",
    "WithStatement",
    "OnErrorClause",
    "Block"
]);

interface IRslChainCondition {
    text: string;
    line: number;
}

function checkOneCondition(
    module: IIndexedModule,
    options: IRslStatementCheckOptions,
    node: IRslSyntaxNode,
    chain: IRslChainCondition[] | undefined,
    report: (diagnostic: Diagnostic) => void
): void {
    const tokens = conditionTokens(node.tokens);

    if (tokens.length === 0) {
        return;
    }

    /*
     * Приметы условия считаются одним обходом и решают, какое правило вообще
     * может здесь сработать. Без этого каждое правило обходило условие само —
     * шесть проходов и столько же копий на каждое ветвление файла.
     */
    const shape = describeCondition(tokens);

    if (options.selfComparison && shape.comparisons === 1 && !shape.hasCall) {
        checkSelfComparison(module, tokens, report);
    }

    /*
     * `while (true)` — обычный способ записать бесконечный цикл, а не
     * описка: выход из него делают BREAK или RETURN. На настоящем
     * проекте это была вся находка правила, и она была ложной.
     */
    const infiniteLoop = node.kind === "WhileStatement" &&
        isTrueLiteral(tokens);

    if (
        options.constantCondition &&
        shape.constantOnly &&
        !infiniteLoop
    ) {
        checkConstantCondition(module, tokens, report);
    }

    if (shape.joined && !shape.constantOnly) {
        checkOperands(module, tokens, options, report);
    }

    if (chain && options.duplicateBranchCondition && !shape.hasCall) {
        checkDuplicateBranch(module, tokens, chain, report);
    }
}

/** Приметы условия: что в нём есть, чтобы не обходить его каждым правилом. */
interface IRslConditionShape {
    hasCall: boolean;
    /** Сколько сравнений верхнего уровня. */
    comparisons: number;
    /** Ни одного имени, кроме литералов и связок: значение вычислимо. */
    constantOnly: boolean;
    /** Есть AND или OR, на любой глубине. */
    joined: boolean;
}

function describeCondition(
    tokens: readonly IRslToken[]
): IRslConditionShape {
    let depth = 0;
    let hasCall = false;
    let comparisons = 0;
    let constantOnly = true;
    let joined = false;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            const raw = token.raw;

            if (raw === "(" || raw === "[" || raw === "{") {
                depth++;
                hasCall = hasCall || isCallOpening(tokens, index);
                continue;
            }

            if (raw === ")" || raw === "]" || raw === "}") {
                depth--;
                continue;
            }

            if (depth === 0 && COMPARISON_OPERATORS.has(raw)) {
                comparisons++;
            }

            continue;
        }

        if (token.kind !== "identifier") {
            continue;
        }

        const word = token.value.length <= LONGEST_KEYWORD
            ? normalizeIdentifier(token.value)
            : "";

        if (!LITERAL_WORDS.has(word) && !WORD_OPERATOR_SET.has(word)) {
            constantOnly = false;
        }

        joined ||= word === "and" || word === "or";
    }

    return { hasCall, comparisons, constantOnly, joined };
}

/**
 * Открывающая скобка после имени процедуры, а не после слова языка.
 *
 * `not (kind == 1)`, `and (a == b)`, `or (...)` — это оператор и
 * скобка группировки, а не вызов. Пока они считались вызовом, поиск
 * повторных условий молча пропускал одинаковые ветки: любое условие со
 * словесным оператором и скобками объявлялось «содержащим вызов».
 */
function isCallOpening(
    tokens: readonly IRslToken[],
    index: number
): boolean {
    if (index <= 0) {
        return false;
    }

    const previous = tokens[index - 1];

    if (previous.kind !== "identifier") {
        return false;
    }

    if (previous.value.length > LONGEST_KEYWORD) {
        return true;
    }

    const word = normalizeIdentifier(previous.value);

    /*
     * Слово языка вызовом не бывает: ни оператор, ни ветвь, ни END. Имя
     * процедуры совпасть с ними не может — это зарезервированные слова.
     */
    return !WORD_OPERATOR_SET.has(word) &&
        !WORD_ROLES.has(word) &&
        !LITERAL_WORDS.has(word);
}

/** Условие — это ровно `true`, с любым числом внешних скобок. */
function isTrueLiteral(tokens: readonly IRslToken[]): boolean {
    const inner = withoutOuterParentheses(tokens);

    return inner.length === 1 &&
        inner[0].kind === "identifier" &&
        normalizeIdentifier(inner[0].value) === "true";
}

/** Условие между первой «(» заголовка и парной ей «)». */
function conditionTokens(tokens: readonly IRslToken[]): readonly IRslToken[] {
    const open = tokens.findIndex(token =>
        token.kind === "symbol" && token.raw === "(");

    if (open < 0) {
        return [];
    }

    let depth = 0;

    for (let index = open; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (OPENING.has(token.raw)) {
            depth++;
            continue;
        }

        if (CLOSING.has(token.raw)) {
            depth--;

            if (depth === 0) {
                return tokens.slice(open + 1, index);
            }
        }
    }

    return [];
}

/* ─── Правила оператора ──────────────────────────────────────────────────── */

/** Приметы оператора, посчитанные обходом: см. createRslStatementScanner. */
interface IRslStatementShape {
    /** Смещение «=» верхнего уровня от начала оператора или -1. */
    assignment: number;
    /** Сколько сравнений верхнего уровня. */
    comparisons: number;
    /** Похоже на выражение без эффекта. */
    expression: boolean;
}

function checkStatement(
    module: IIndexedModule,
    options: IRslStatementCheckOptions,
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    shape: IRslStatementShape,
    report: (diagnostic: Diagnostic) => void
): void {
    const first = tokens[from];

    if (
        !first ||
        (first.kind === "identifier" &&
            first.value.length <= LONGEST_KEYWORD &&
            STATEMENT_START_KEYWORDS.has(normalizeIdentifier(first.value)))
    ) {
        /* return, var, break — не выражение и не присваивание. */
        return;
    }

    const statement = tokens.slice(from, to);

    if (options.selfAssignment && shape.assignment >= 0) {
        checkSelfAssignment(module, statement, report);
    }

    if (options.selfComparison && shape.comparisons === 1) {
        checkSelfComparison(module, statement, report);
    }

    if (options.unusedExpression && shape.expression) {
        checkUnusedExpression(module, statement, report);
    }
}

/**
 * `clientIIN = clientIIN;`
 *
 * Сравниваются нормализованные стороны: регистр в RSL не значим, пробелы и
 * комментарии в поток не попадают. Вызовы и индексы отменяют проверку — их
 * повторное вычисление может иметь смысл.
 */
function checkSelfAssignment(
    module: IIndexedModule,
    statement: readonly IRslToken[],
    report: (diagnostic: Diagnostic) => void
): void {
    const operator = topLevelAssignment(statement);

    if (operator < 0) {
        return;
    }

    const left = statement.slice(0, operator);
    const right = statement.slice(operator + 1);

    if (!isPureReference(left) || !isPureReference(right)) {
        return;
    }

    if (signatureOf(left) !== signatureOf(right)) {
        return;
    }

    report(createOffsetDiagnostic(
        module,
        statement[0].start,
        statement[statement.length - 1].end,
        DiagnosticSeverity.Warning,
        "Присваивание самому себе: значение не изменится",
        "self-assignment"
    ));
}

/**
 * `if (status == status)` и `amount != amount` в обычном операторе.
 *
 * Проверяется только простая форма: всё выражение — это `A op B` без других
 * операторов верхнего уровня. Иначе пришлось бы разбирать приоритеты, а
 * ошибиться в них значило бы предупредить о верном коде.
 */
function checkSelfComparison(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    report: (diagnostic: Diagnostic) => void
): void {
    const comparison = singleComparison(tokens);

    if (!comparison) {
        return;
    }

    const { left, right, operator } = comparison;

    if (!isPureReference(left) || !isPureReference(right)) {
        return;
    }

    if (signatureOf(left) !== signatureOf(right)) {
        return;
    }

    const always = operator === "==" || operator === "<=" || operator === ">="
        ? "истинно"
        : "ложно";

    report(createOffsetDiagnostic(
        module,
        left[0].start,
        right[right.length - 1].end,
        DiagnosticSeverity.Warning,
        `Сравнение значения с самим собой: всегда ${always}`,
        "self-comparison"
    ));
}

/**
 * `amount + commission;` — вычислили и выбросили.
 *
 * Предупреждение только там, где бесполезность доказуема: одиночный литерал
 * или выражение из имён, литералов и арифметики. Вызов, индекс, обращение к
 * члену и присваивание могут менять состояние, поэтому такой оператор
 * бесполезным не считается.
 */
function checkUnusedExpression(
    module: IIndexedModule,
    statement: readonly IRslToken[],
    report: (diagnostic: Diagnostic) => void
): void {
    if (topLevelAssignment(statement) >= 0) {
        return;
    }

    for (const token of statement) {
        if (token.kind === "symbol" && (
            OPENING.has(token.raw) ||
            CLOSING.has(token.raw) ||
            token.raw === "." ||
            token.raw === "="
        )) {
            return;
        }

        if (
            token.kind === "identifier" &&
            STATEMENT_START_KEYWORDS.has(normalizeIdentifier(token.value))
        ) {
            return;
        }
    }

    const single = statement.length === 1 &&
        (statement[0].kind === "string" || statement[0].kind === "number");
    const hasOperator = statement.some(token =>
        (token.kind === "symbol" && (
            ARITHMETIC_OPERATORS.has(token.raw) ||
            COMPARISON_OPERATORS.has(token.raw)
        )) ||
        (token.kind === "identifier" &&
            WORD_OPERATOR_SET.has(normalizeIdentifier(token.value))));

    if (!single && !(hasOperator && statement.length >= 3)) {
        return;
    }

    report(createOffsetDiagnostic(
        module,
        statement[0].start,
        statement[statement.length - 1].end,
        DiagnosticSeverity.Warning,
        "Выражение вычисляется, но результат никуда не идёт",
        "unused-expression"
    ));
}

/* ─── Правила условия ────────────────────────────────────────────────────── */

/**
 * `if (true)`, `while (false)`, `if (1 == 2)`.
 *
 * Вычисляется только заведомо известное: логический литерал, сравнение
 * литералов, `not` и связки над уже известными значениями. Ни переменных, ни
 * вызовов — полноценного вычислителя выражений здесь нет намеренно, потому что
 * ошибка в нём означала бы предупреждение о верном коде.
 */
function checkConstantCondition(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    report: (diagnostic: Diagnostic) => void
): void {
    const value = evaluate(tokens);

    if (value === undefined) {
        return;
    }

    report(createOffsetDiagnostic(
        module,
        tokens[0].start,
        tokens[tokens.length - 1].end,
        DiagnosticSeverity.Warning,
        `Условие всегда ${value ? "истинно" : "ложно"}`,
        "constant-condition"
    ));
}

/**
 * Части одного AND или OR: повтор и взаимоисключающие сравнения.
 *
 *   if ((kind == 1) and (kind == 2))   // всегда ложно, задуман OR
 *   if ((kind != 1) or  (kind != 2))   // всегда истинно, задуман AND
 *   if ((sum > 0) and (sum > 0))       // второе хотели написать про другое
 *
 * Где AND и OR стоят рядом без скобок, сравниваются только части внутри
 * скобок: угадывать приоритет незачем.
 */
function checkOperands(
    module: IIndexedModule,
    condition: readonly IRslToken[],
    options: IRslStatementCheckOptions,
    report: (diagnostic: Diagnostic) => void
): void {
    const { operands, word } = splitOperands(withoutOuterParentheses(condition));

    if (operands.length < 2) {
        return;
    }

    const seen = new Set<string>();
    const values = new Map<string, number | string>();
    const exclusive = word === "and" ? "==" : "!=";

    for (const written of operands) {
        checkOperands(module, written, options, report);

        const operand = withoutOuterParentheses(written);

        if (
            !word || operand.length === 0 || containsCall(operand) ||
            topLevelAssignment(operand) >= 0
        ) {
            continue;
        }

        const text = signatureOf(operand);
        const at = (message: string, code: string): void =>
            report(createOffsetDiagnostic(
                module,
                operand[0].start,
                operand[operand.length - 1].end,
                DiagnosticSeverity.Warning,
                message,
                code
            ));

        if (seen.has(text)) {
            if (options.duplicateBranchCondition) {
                at(
                    "Это условие уже есть в том же выражении: возможно, " +
                        "хотели проверить другое",
                    "duplicate-operand"
                );
            }

            continue;
        }

        seen.add(text);

        const comparison = singleComparison(operand);

        if (!options.constantCondition || comparison?.operator !== exclusive) {
            continue;
        }

        const turned = literalValue(comparison.right) === undefined;
        const name = withoutOuterParentheses(
            turned ? comparison.right : comparison.left
        );
        const value = literalValue(turned ? comparison.left : comparison.right);

        if (value === undefined || !isPureReference(name)) {
            continue;
        }

        const key = signatureOf(name);
        const other = values.get(key);

        if (other === undefined) {
            values.set(key, value);
        } else if (areDifferent(other, value)) {
            at(
                word === "and"
                    ? "Условие всегда ложно: значение не может равняться " +
                        "сразу двум. Возможно, нужен OR"
                    : "Условие всегда истинно: от одного из двух значений " +
                        "отличие есть всегда. Возможно, нужен AND",
                "constant-condition"
            );
        }
    }
}

/** Пробелы и регистр строк не в счёт: их сравнение в RSL бывает нестрогим. */
function areDifferent(left: number | string, right: number | string): boolean {
    return typeof left === "string" && typeof right === "string"
        ? left.trim().toLowerCase() !== right.trim().toLowerCase()
        : typeof left === typeof right && left !== right;
}

/** Части верхнего уровня; без word — AND и OR вперемешку. */
function splitOperands(
    tokens: readonly IRslToken[]
): { operands: IRslToken[][]; word?: string } {
    const operands: IRslToken[][] = [[]];
    const words = new Set<string>();
    let depth = 0;

    for (const token of tokens) {
        if (token.kind === "symbol") {
            depth += OPENING.has(token.raw) ? 1 : CLOSING.has(token.raw) ? -1 : 0;
        } else if (depth === 0 && token.kind === "identifier") {
            const word = normalizeIdentifier(token.value);

            if (word === "and" || word === "or") {
                words.add(word);
                operands.push([]);
                continue;
            }
        }

        operands[operands.length - 1].push(token);
    }

    return {
        operands,
        word: words.size === 1 ? [...words][0] : undefined
    };
}

/**
 * Повторное условие в одной цепочке if/elif.
 *
 * Сравниваются нормализованные токены без внешних скобок. Условие с вызовом
 * пропускается: два одинаковых вызова могут вернуть разное.
 */
function checkDuplicateBranch(
    module: IIndexedModule,
    condition: readonly IRslToken[],
    chain: IRslChainCondition[],
    report: (diagnostic: Diagnostic) => void
): void {
    const tokens = withoutOuterParentheses(condition);

    if (tokens.length === 0 || containsCall(tokens)) {
        return;
    }

    const text = signatureOf(tokens);
    const previous = chain.find(item => item.text === text);

    if (previous) {
        report(createOffsetDiagnostic(
            module,
            tokens[0].start,
            tokens[tokens.length - 1].end,
            DiagnosticSeverity.Warning,
            "Это условие уже проверено выше в той же цепочке (строка " +
                (previous.line + 1) + "); ветка недостижима",
            "duplicate-branch-condition"
        ));

        return;
    }

    chain.push({ text, line: tokens[0].line });
}

/* ─── Общее ──────────────────────────────────────────────────────────────── */

/**
 * Значение записано и перезаписано, а между ними его никто не прочитал.
 *
 *   status = 1;
 *   status = 2;   // первое присваивание бессмысленно
 *
 * Работает только на прямолинейном участке и только с простым именем слева.
 * Всё, что делает вывод недоказуемым, участок обрывает: заголовок блока,
 * ветвление, цикл, выход, любой вызов, передача по ссылке и обращение через
 * точку. Вызов мог прочитать переменную или записать её по ссылке; ветвление
 * означает, что до второго присваивания могли и не дойти.
 */
function trackOverwrittenValue(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    shape: {
        assignment: number;
        header: boolean;
        hasCall: boolean;
        hasMember: boolean;
        hasReference: boolean;
    },
    pending: Map<string, IRslToken>,
    procedureNames: () => Set<string>,
    report: (diagnostic: Diagnostic) => void
): void {
    if (
        shape.header ||
        shape.hasCall ||
        shape.hasReference ||
        shape.hasMember ||
        /*
         * Не присваивание — участок кончился.
         *
         * Отдельным оператором в RSL стоит и вызов без скобок: «Itogo;» — это
         * вызов процедуры, а не чтение переменной. Такой оператор читает что
         * угодно, и разбирать, что именно, нечем.
         */
        shape.assignment < 0
    ) {
        pending.clear();

        return;
    }

    const target = shape.assignment === 1 && tokens[from].kind === "identifier"
        ? tokens[from]
        : undefined;

    /*
     * Вызов без скобок бывает и в правой части: «x = Itogo;».
     *
     * Имя процедуры этого файла где угодно в операторе — повод забыть всё:
     * процедура читает переменные файла, и какие именно, здесь не видно.
     */
    if (mentionsProcedure(tokens, from, to, procedureNames())) {
        pending.clear();

        return;
    }

    /* Правая часть читается раньше, чем срабатывает запись. */
    forgetRead(tokens, from + shape.assignment + 1, to, pending);

    if (!target) {
        /*
         * Слева не простое имя: индекс, член, что-то ещё. Доказать, что старое
         * значение не понадобится, нечем.
         */
        pending.clear();

        return;
    }

    const name = normalizeIdentifier(target.value);
    const previous = pending.get(name);

    if (previous) {
        report(createOffsetDiagnostic(
            module,
            previous.start,
            previous.end,
            DiagnosticSeverity.Warning,
            "Значение " + target.value +
                " перезаписывается, так и не будучи прочитанным",
            "overwritten-value"
        ));
    }

    pending.set(name, target);
}

/** Названа ли в операторе процедура этого файла. */
function mentionsProcedure(
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    procedures: Set<string>
): boolean {
    if (procedures.size === 0) {
        return false;
    }

    for (let index = from; index < to; index++) {
        const token = tokens[index];

        if (
            token.kind === "identifier" &&
            procedures.has(normalizeIdentifier(token.value))
        ) {
            return true;
        }
    }

    return false;
}

/** Имена всех процедур файла, включая методы классов. */
function collectProcedureNames(module: IIndexedModule): Set<string> {
    const names = new Set<string>();
    const visit = (symbol: RslSymbol): void => {
        for (const child of symbol.children) {
            if (
                child.kind === CompletionItemKind.Method ||
                child.kind === CompletionItemKind.Function
            ) {
                names.add(normalizeIdentifier(child.name));
            }

            visit(child);
        }
    };

    visit(module.symbolTree);

    return names;
}

/** Прочитанное имя больше не считается забытым значением. */
function forgetRead(
    tokens: readonly IRslToken[],
    from: number,
    to: number,
    pending: Map<string, IRslToken>
): void {
    for (let index = from; index < to; index++) {
        const token = tokens[index];

        if (token.kind === "identifier") {
            pending.delete(normalizeIdentifier(token.value));
        }
    }
}

function topLevelAssignment(tokens: readonly IRslToken[]): number {
    let depth = 0;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (OPENING.has(token.raw)) {
            depth++;
            continue;
        }

        if (CLOSING.has(token.raw)) {
            depth--;
            continue;
        }

        if (depth === 0 && token.raw === "=") {
            return index;
        }
    }

    return -1;
}

/** Единственное сравнение верхнего уровня: `A op B` и больше ничего. */
function singleComparison(
    tokens: readonly IRslToken[]
): { left: IRslToken[]; right: IRslToken[]; operator: string } | undefined {
    let depth = 0;
    let operatorIndex = -1;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol" && OPENING.has(token.raw)) {
            depth++;
            continue;
        }

        if (token.kind === "symbol" && CLOSING.has(token.raw)) {
            depth--;
            continue;
        }

        if (depth !== 0) {
            continue;
        }

        if (
            token.kind === "identifier" &&
            WORD_OPERATOR_SET.has(normalizeIdentifier(token.value))
        ) {
            /* Связка верхнего уровня: разбирать приоритеты правило не берётся. */
            return undefined;
        }

        if (token.kind !== "symbol") {
            continue;
        }

        if (COMPARISON_OPERATORS.has(token.raw)) {
            if (operatorIndex >= 0) {
                return undefined;
            }

            operatorIndex = index;
            continue;
        }

        if (token.raw === "=") {
            return undefined;
        }
    }

    if (operatorIndex <= 0 || operatorIndex >= tokens.length - 1) {
        return undefined;
    }

    return {
        left: tokens.slice(0, operatorIndex),
        right: tokens.slice(operatorIndex + 1),
        operator: tokens[operatorIndex].raw
    };
}

/**
 * Чистая ссылка: имя, `this`, цепочка через точку.
 *
 * Ни вызовов, ни индексов, ни операторов: только то, повторное чтение чего
 * заведомо даёт то же самое.
 */
function isPureReference(tokens: readonly IRslToken[]): boolean {
    if (tokens.length === 0) {
        return false;
    }

    let expectName = true;

    for (const token of tokens) {
        if (expectName) {
            if (token.kind !== "identifier") {
                return false;
            }

            if (
                STATEMENT_START_KEYWORDS.has(normalizeIdentifier(token.value)) ||
                WORD_OPERATOR_SET.has(normalizeIdentifier(token.value))
            ) {
                return false;
            }

            expectName = false;
            continue;
        }

        if (token.kind === "symbol" && token.raw === ".") {
            expectName = true;
            continue;
        }

        return false;
    }

    return !expectName;
}

function signatureOf(tokens: readonly IRslToken[]): string {
    return tokens
        .map(token => token.kind === "identifier"
            ? normalizeIdentifier(token.value)
            : token.raw)
        .join(" ");
}

function containsCall(tokens: readonly IRslToken[]): boolean {
    return tokens.some((token, index) =>
        token.kind === "symbol" &&
        OPENING.has(token.raw) &&
        isCallOpening(tokens, index));
}

function withoutOuterParentheses(
    tokens: readonly IRslToken[]
): readonly IRslToken[] {
    let current = tokens;

    for (;;) {
        if (
            current.length < 2 ||
            !(current[0].kind === "symbol" && current[0].raw === "(") ||
            !(current[current.length - 1].kind === "symbol" &&
                current[current.length - 1].raw === ")")
        ) {
            return current;
        }

        let depth = 0;
        let balanced = true;

        for (let index = 0; index < current.length - 1; index++) {
            const token = current[index];

            if (token.kind !== "symbol") {
                continue;
            }

            if (OPENING.has(token.raw)) {
                depth++;
            } else if (CLOSING.has(token.raw)) {
                depth--;

                if (depth === 0) {
                    balanced = false;
                    break;
                }
            }
        }

        if (!balanced) {
            return current;
        }

        current = current.slice(1, -1);
    }
}

/*
 * ─── Вычисление заведомо известного ─────────────────────────────────────────
 *
 * Разбор рекурсивный и нарочно бедный: связки, отрицание, сравнение литералов
 * и скобки. Всё остальное — undefined, то есть «не знаю», и правило молчит.
 */

function evaluate(tokens: readonly IRslToken[]): boolean | undefined {
    const inner = withoutOuterParentheses(tokens);

    if (inner.length === 0) {
        return undefined;
    }

    const or = splitByWord(inner, "or");

    if (or) {
        const left = evaluate(or.left);
        const right = evaluate(or.right);

        return left === undefined || right === undefined
            ? undefined
            : left || right;
    }

    const and = splitByWord(inner, "and");

    if (and) {
        const left = evaluate(and.left);
        const right = evaluate(and.right);

        return left === undefined || right === undefined
            ? undefined
            : left && right;
    }

    if (
        inner[0].kind === "identifier" &&
        normalizeIdentifier(inner[0].value) === "not"
    ) {
        const value = evaluate(inner.slice(1));

        return value === undefined ? undefined : !value;
    }

    if (inner.length === 1) {
        return booleanLiteral(inner[0]);
    }

    const comparison = singleComparison(inner);

    if (!comparison) {
        return undefined;
    }

    return compareLiterals(
        comparison.left,
        comparison.right,
        comparison.operator
    );
}

/** Делит по последней связке верхнего уровня: связки левоассоциативны. */
function splitByWord(
    tokens: readonly IRslToken[],
    word: string
): { left: readonly IRslToken[]; right: readonly IRslToken[] } | undefined {
    let depth = 0;

    for (let index = tokens.length - 1; index >= 0; index--) {
        const token = tokens[index];

        if (token.kind === "symbol" && CLOSING.has(token.raw)) {
            depth++;
            continue;
        }

        if (token.kind === "symbol" && OPENING.has(token.raw)) {
            depth--;
            continue;
        }

        if (
            depth === 0 &&
            token.kind === "identifier" &&
            normalizeIdentifier(token.value) === word
        ) {
            return {
                left: tokens.slice(0, index),
                right: tokens.slice(index + 1)
            };
        }
    }

    return undefined;
}

function booleanLiteral(token: IRslToken): boolean | undefined {
    if (token.kind !== "identifier") {
        return undefined;
    }

    const word = normalizeIdentifier(token.value);

    if (!LITERAL_WORDS.has(word)) {
        return undefined;
    }

    return word === "true" ? true : word === "false" ? false : undefined;
}

function compareLiterals(
    left: readonly IRslToken[],
    right: readonly IRslToken[],
    operator: string
): boolean | undefined {
    const first = literalValue(left);
    const second = literalValue(right);

    if (first === undefined || second === undefined) {
        return undefined;
    }

    if (typeof first !== typeof second) {
        /* Сравнение числа со строкой в RSL допустимо: результат не выводим. */
        return undefined;
    }

    switch (operator) {
        case "==":
            return first === second;
        case "!=":
            return first !== second;
        case "<":
            return first < second;
        case ">":
            return first > second;
        case "<=":
            return first <= second;
        case ">=":
            return first >= second;
        default:
            return undefined;
    }
}

/** Значение литерала; undefined — это не литерал. */
function literalValue(
    tokens: readonly IRslToken[]
): number | string | undefined {
    const inner = withoutOuterParentheses(tokens);

    if (inner.length === 1) {
        const token = inner[0];

        if (token.kind === "number") {
            const value = Number(token.value);

            return Number.isFinite(value) ? value : undefined;
        }

        if (token.kind === "string") {
            return token.value;
        }

        return undefined;
    }

    /* Отрицательное число: `-1`. */
    if (
        inner.length === 2 &&
        inner[0].kind === "symbol" &&
        inner[0].raw === "-" &&
        inner[1].kind === "number"
    ) {
        const value = Number(inner[1].value);

        return Number.isFinite(value) ? -value : undefined;
    }

    return undefined;
}
