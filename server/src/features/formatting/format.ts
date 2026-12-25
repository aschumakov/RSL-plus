/*
 * Форматирование текста RSL: отступы, пробелы, переносы.
 *
 * Содержимое строк, комментариев и квадратных скобок не меняется. Настройки
 * собирает formatOptions, выделение обрабатывает rangeFormatting. После правки
 * поведения поднимите FORMATTER_REVISION.
 */

import {
    BLOCK_START_KEYWORDS,
    BRANCH_KEYWORDS,
    DECLARATION_KEYWORDS,
    DECLARATION_MODIFIERS,
    END_KEYWORD,
    isDeclarationModifier
} from "../../language/rslLanguageReference";

import {
    IRslToken,
    isTriviaToken,
    lexRsl,
    type IRslLexResult
} from "../../parsing/lexer";

export const FORMATTER_REVISION = "split-v8";

/** Длина строки по умолчанию — та же, что у настройки rslPlus.format.maxLineLength. */
export const DEFAULT_MAX_LINE_LENGTH = 128;


/**
 * Объявление, перенесённое запятой на следующую строку.
 *
 * Состав модификаторов и ключевых слов берётся из справочника языка, чтобы
 * список не расходился с parser-ом: раньше здесь стоял свой перечень, в
 * который входил PUBLIC — слово, которого в языке нет.
 */
const CONTINUED_DECLARATION_PATTERN = new RegExp(
    `^(\\s*(?:(?:${DECLARATION_MODIFIERS.join("|")})\\s+)?` +
        `(?:${DECLARATION_KEYWORDS.filter(keyword =>
            keyword !== "macro" && keyword !== "class" && keyword !== "file"
        ).join("|")})\\s+)` +
        "([@A-Za-zА-Яа-яЁё_][@A-Za-zА-Яа-яЁё0-9_]*).*?,\\s*$",
    "i"
);

interface IContinuationContext {
    kind: "declaration" | "assignment";
    indentColumn: number;
}

interface IAssignmentAlignment {
    lineIndex: number;
    /**
     * Строки продолжения оператора. Именно список, а не диапазон: между
     * ними бывают строки многострочного комментария, которые не трогаются.
     */
    continuationLines?: number[];
    indentColumn: number;
    /** Символов в отступе строки. */
    indentLength: number;
    /** Конец левой части и сам «=» — от начала содержимого строки. */
    lhsEnd: number;
    operator: number;
}

/**
 * Безопасный форматтер RSL.
 *
 * Форматтер использует общий lexer и никогда не меняет содержимое строк,
 * комментариев и квадратных SQL/текстовых блоков. Также сохраняются BOM,
 * исходный тип перевода строк и наличие финального EOL.
 */
export interface IRslFormatOptions {
    /**
     * Отступ пробелами; false — табуляциями.
     *
     * Настройка редактора, и раньше она игнорировалась: файл с табуляциями
     * после форматирования оказывался с пробелами. Выравнивание присваиваний
     * при этом остаётся пробельным — оно считается по колонкам, и табуляция
     * шириной в настройку редактора его бы разъехала.
     */
    insertSpaces?: boolean;
    /**
     * Ставить пробелы вокруг операторов и после запятых.
     *
     * Выключено — код внутри строки остаётся тем же, что написал автор:
     * форматируется только отступ. Так форматтер годится проекту, где принято
     * писать `a=b` и менять это не собираются.
     */
    spaceAroundOperators?: boolean;
    /**
     * Выравнивать знаки «=» в идущих подряд присваиваниях.
     *
     * Выключено — присваивание остаётся с одним пробелом до и после знака.
     */
    alignAssignments?: boolean;
    /**
     * Длина строки, после которой строка разбивается; 0 — не разбивать по длине.
     *
     * Разбивается только то, что разбить можно без догадок: однострочные IF,
     * WHILE и FOR … END, аргументы вызова и строковая конкатенация через «+». Строка с двумя и
     * более такими блоками разбивается при любой длине — читать вложенный блок
     * в одну строку трудно независимо от её длины.
     */
    maxLineLength?: number;
}

/** Результат форматирования вместе с соответствием строк. */
export interface IRslFormatResult {
    text: string;
    /**
     * Номер строки результата, с которой начинается каждая строка исходного
     * текста; последний элемент — число строк результата.
     *
     * Без разбиений это тождество. Нужен форматированию по выделению: оно
     * отдаёт ровно выбранные строки, а после разбиения их стало больше.
     */
    lineMap: number[];
}

export function FormatCode(
    text: string,
    tabSize: number = 4,
    options: IRslFormatOptions = {},
    preparedLex?: IRslLexResult
): string {
    return formatRslText(text, tabSize, options, preparedLex).text;
}

/**
 * Форматирование вместе с соответствием строк до и после.
 *
 * Строки, которые надо разбить, разбиваются по ходу того же прохода — см.
 * processLine в formatPass.
 */
export function formatRslText(
    text: string,
    tabSize: number = 4,
    options: IRslFormatOptions = {},
    preparedLex?: IRslLexResult
): IRslFormatResult {
    return formatPass(text || "", tabSize, options, preparedLex);
}

function formatPass(
    text: string,
    tabSize: number = 4,
    options: IRslFormatOptions = {},
    /**
     * Готовый разбор ТОГО ЖЕ текста, если он уже есть.
     *
     * Снимок открытого документа уже содержит поток токенов текущей версии,
     * а форматирование лексировало тот же текст заново. Чужую версию сюда
     * передавать нельзя: eol, BOM и границы строк берутся отсюда.
     */
    preparedLex?: IRslLexResult
): IRslFormatResult {
    const indentText = (level: number): string => options.insertSpaces === false
        ? "\t".repeat(Math.max(0, level))
        : " ".repeat(Math.max(0, level * tabSize));
    const source = text || "";
    const lex = preparedLex || lexRsl(source);
    const bom = lex.hasBom ? "\uFEFF" : "";
    const body = lex.hasBom ? source.substring(1) : source;
    const bodyOffset = lex.hasBom ? 1 : 0;
    const lines = body.split(/\r\n|\n|\r/);
    const lineStarts = buildLineStarts(body, lex.eol);
    const formatted: string[] = [];
    /* Выравнивание присваиваний собирается по ходу, без второго прохода. */
    const alignments: IAssignmentAlignment[] = [];
    const parenthesisStack: IOpenParenthesis[] = [];
    const lineTokenCursor = new LineTokenCursor(lex.tokens);
    const lineMap: number[] = [];
    const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
    let continuation: IContinuationContext | undefined;
    /*
     * Колонка выражения справа от «=» в начале текущего оператора. Строка
     * внутри скобок, кончающаяся на «+», сама «=» не содержит, а продолжение
     * после неё выравнивается по этому выражению, а не по началу блока.
     */
    let statementExpressionColumn: number | undefined;
    /* Выравнивание «=» оператора, который ещё продолжается. */
    let statementAlignment: IAssignmentAlignment | undefined;
    /*
     * Пробелы перед «=» от прошлого выравнивания. Без пробелов у операторов
     * они остаются в тексте, и второе форматирование сочло бы строку длиннее,
     * чем первое, — и разбило бы её.
     */
    const keepsPadding = options.spaceAroundOperators === false &&
        options.alignAssignments !== false && maxLineLength > 0;
    let padding = 0;
    let indentLevel = 0;

    const processLine = (
        originalLine: string,
        absoluteLineStart: number,
        lineTokens: IRslToken[],
        ownsAllTokens: boolean,
        /** Длина хвоста строкового литерала, начатого строками выше. */
        literalTail = 0
    ): void => {
        const normalizedLine = normalizeLineSafely(
            originalLine,
            absoluteLineStart,
            lineTokens,
            options.spaceAroundOperators !== false,
            literalTail
        );
        const structure = analyzeStructure(lineTokens);
        const isBranch = structure.firstKeyword !== undefined &&
            BRANCH_KEYWORDS.indexOf(structure.firstKeyword) >= 0;
        const startsWithEnd = structure.firstKeyword === END_KEYWORD;
        const startsTopLevelOnError =
            structure.firstKeyword === "onerror" &&
            indentLevel === 0;
        const lineIndentLevel = isBranch || startsWithEnd
            ? Math.max(indentLevel - 1, 0)
            : indentLevel;

        let indentLevelForLine = lineIndentLevel;
        let indentColumn = lineIndentLevel * tabSize;
        /* Строка — продолжение оператора с прошлой: её не разбиваем. */
        const continuesStatement = parenthesisStack.length > 0 ||
            continuation !== undefined || literalTail > 0;

        /*
         * Сдвинется ли строка вместе с первой строкой оператора, когда её
         * подвинет выравнивание «=». Хвост литерала стоит на месте, а с ним и
         * всё, что выровнено по его скобкам.
         */
        const moves = literalTail === 0 &&
            parenthesisStack[parenthesisStack.length - 1]?.moves !== false;

        if (keepsPadding && !continuesStatement) {
            const target = /^(?:"[^"]*"|'[^']*'|[^"'=])*(?==(?!=))/u
                .exec(normalizedLine)?.[0] || "";

            padding = target.length - target.trimEnd().length;
        }

        if (literalTail > 0) {
            /* Пробелы в начале строки — часть литерала, а не отступ. */
            indentLevelForLine = 0;
            indentColumn = 0;
        } else if (parenthesisStack.length > 0) {
            const lastOpen = parenthesisStack[parenthesisStack.length - 1]
                .column;
            indentColumn = Math.max(
                indentColumn,
                normalizedLine.startsWith(")")
                    ? lastOpen
                    : lastOpen + 1
            );
        } else if (continuation) {
            indentColumn = Math.max(
                indentColumn,
                continuation.indentColumn
            );
        }

        /*
         * Разбитая строка обрабатывается кусками тут же, как обычные строки:
         * отступ каждому куску даёт то же состояние, что и всему остальному,
         * и второй проход по файлу не нужен. Кусок, который всё ещё длинный,
         * разбивается дальше уже со своим настоящим отступом.
         */
        const pieces = ownsAllTokens
            ? planLineSplit(
                normalizedLine,
                indentColumn,
                maxLineLength + padding,
                !continuesStatement,
                parenthesisStack.length > 0
            )
            : undefined;

        if (pieces) {
            for (const piece of pieces) {
                processLine(piece, 0, lexRsl(piece).tokens, true);
            }

            return;
        }

        const indent = indentColumn === indentLevelForLine * tabSize
            ? indentText(indentLevelForLine)
            : " ".repeat(indentColumn);

        formatted.push(indent + normalizedLine);

        /*
         * Строка лексируется один раз и БЕЗ отступа.
         *
         * Прежде каждая из этих функций лексировала отформатированную строку
         * сама — до четырёх проходов на строку, и каждый вместе с отступом. На
         * глубокой вложенности отступ и составляет почти всю строку, поэтому
         * форматирование росло квадратично: на 400 уровнях 540 мс.
         *
         * Колонки внутри строки считаются от её содержимого, поэтому наружу
         * они отдаются со сдвигом на indentColumn.
         */
        const { code: lineCode, tokens: codeTokens } = splitLineCode(
            normalizedLine,
            literalTail > 0 ? tokensAfter(normalizedLine, literalTail) :
            ownsAllTokens
                ? knownLineTokens(
                    originalLine,
                    normalizedLine,
                    absoluteLineStart,
                    lineTokens
                )
                : undefined
        );

        updateParenthesisStack(
            codeTokens, indentColumn, moves, parenthesisStack
        );

        /*
         * Точка с запятой закрывает оператор: открытых скобок после неё нет.
         *
         * Колонки скобок считаются по отдельному лексированию строки, а оно не
         * знает о строковых литералах, продолженных обратным слешом на
         * следующую строку: скобки из текста литерала попадали в стек и не
         * закрывались уже никогда. Дальше каждая строка файла выравнивалась по
         * такой скобке — на checkUFV.mac проверенного репозитория к строке 1029
         * набегало 297 пробелов отступа. Заодно это разошлось с
         * форматированием по выделению, которое начинает счёт от границы блока.
         *
         * Конец оператора определяется по токенам файла, а не строки: они
         * знают, где литерал, и «;» внутри текста за конец не принимается.
         * Заголовок FOR — единственное место, где «;» стоит внутри скобок
         * законно, и он исключён.
         */
        if (
            structure.firstKeyword !== "for" &&
            endsStatement(lineTokens)
        ) {
            parenthesisStack.length = 0;
        }
        if (!continuesStatement) {
            const column = findAssignmentExpressionColumn(codeTokens, lineCode);

            statementExpressionColumn = column === undefined
                ? undefined
                : indentColumn + column;
        }

        continuation = getNextContinuationContext(
            lineCode,
            codeTokens,
            indentColumn,
            continuation,
            continuesStatement ? statementExpressionColumn : undefined
        );

        /*
         * Продолжения оператора выровнены по его скобкам и выражению: когда
         * выравнивание «=» сдвинет первую строку, они сдвигаются вместе с ней.
         */
        if (continuesStatement && statementAlignment && moves) {
            (statementAlignment.continuationLines ??= []).push(
                formatted.length - 1
            );
        }

        const assignment = getAssignmentAlignment(
            lineCode,
            codeTokens,
            indentColumn,
            indent.length,
            formatted.length - 1
        );

        if (!continuesStatement) {
            statementAlignment = assignment;
        }

        if (assignment) {
            alignments.push(assignment);
        }

        indentLevel = Math.max(
            0,
            indentLevel +
                structure.blockStarts -
                structure.blockEnds +
                (startsTopLevelOnError ? 1 : 0)
        );
    };

    for (let lineNumber = 0; lineNumber < lines.length; lineNumber++) {
        const originalLine = lines[lineNumber];
        const absoluteLineStart = bodyOffset + lineStarts[lineNumber];
        const lineTokenData = lineTokenCursor.get(
            lineNumber,
            absoluteLineStart,
            originalLine.length
        );

        lineMap.push(formatted.length);

        if (lineTokenData.protectedToken) {
            /*
             * Многострочный SQL/текст, комментарий и середина строки,
             * продолженной обратным слешом, сохраняются байт-в-байт. Они не
             * влияют на RSL nesting/parentheses.
             */
            formatted.push(originalLine);
            continue;
        }

        if (originalLine.trim().length === 0) {
            formatted.push("");
            continue;
        }

        processLine(
            originalLine,
            absoluteLineStart,
            lineTokenData.tokens,
            lineTokenData.ownsAllTokens,
            lineTokenData.literalTail
        );
    }
    lineMap.push(formatted.length);

    if (options.alignAssignments !== false) {
        alignConsecutiveAssignments(formatted, alignments);
    }

    return {
        text: bom + formatted.join(lex.eol),
        lineMap
    };
}

function alignConsecutiveAssignments(
    lines: string[],
    alignments: readonly IAssignmentAlignment[]
): void {
    let group: IAssignmentAlignment[] = [];
    /* Строки, которые выравниваются сами: их как продолжения не сдвигать. */
    const aligned = new Set(alignments.map(item => item.lineIndex));

    const flushGroup = (): void => {
        if (group.length < 2) {
            group = [];
            return;
        }

        /*
         * Максимум считается циклом, а не через spread.
         *
         * `Math.max(...group.map(...))` передаёт по аргументу на строку, и на
         * длинной череде присваиваний это выходит за предел числа аргументов:
         * форматирование файла со 125 тысячами присваиваний падало с
         * RangeError. Группа ничем не ограничена, поэтому предел достижим.
         */
        let widestLhs = 0;

        for (const item of group) {
            if (item.lhsEnd > widestLhs) {
                widestLhs = item.lhsEnd;
            }
        }

        /* Отступ у группы общий, поэтому считается от содержимого строки. */
        const target = widestLhs + 1;

        for (const item of group) {
            const line = lines[item.lineIndex];
            const shift = target - item.operator;

            lines[item.lineIndex] =
                line.substring(0, item.indentLength + item.lhsEnd) +
                " ".repeat(target - item.lhsEnd) +
                line.substring(item.indentLength + item.operator);

            /*
             * Продолжения правее «=» выровнены по скобкам и выражению этой
             * строки — они едут вместе с ней. Влево — когда пробелы внутри
             * строки не наши, и перед «=» их было больше нужного.
             */
            for (const next of shift === 0 ? [] : item.continuationLines ?? []) {
                const continued = lines[next];
                const indent = continued.length - continued.trimStart().length;

                if (
                    indent > item.indentColumn + item.operator &&
                    !aligned.has(next)
                ) {
                    lines[next] = " ".repeat(indent + shift) +
                        continued.trimStart();
                }
            }
        }

        group = [];
    };

    /*
     * Группа — подряд идущие присваивания с одинаковым отступом. Раньше цикл
     * шёл по всем строкам и лексировал каждую заново; теперь по уже собранным
     * присваиваниям, а разрыв в номерах строк и есть конец группы.
     */
    let previousLine = -2;

    for (const assignment of alignments) {
        if (
            assignment.lineIndex !== previousLine + 1 ||
            (group.length > 0 &&
                assignment.indentColumn !== group[0].indentColumn)
        ) {
            flushGroup();
        }

        group.push(assignment);
        previousLine = assignment.lineIndex;
    }

    flushGroup();
}

function getAssignmentAlignment(
    code: string,
    tokens: readonly IRslToken[],
    indentColumn: number,
    /** Символов в отступе: табуляция — один, а колонок занимает несколько. */
    indentLength: number,
    lineIndex: number
): IAssignmentAlignment | undefined {
    const operatorIndex = findSimpleAssignmentOperator(tokens);

    if (operatorIndex === undefined) {
        return undefined;
    }

    const operator = tokens[operatorIndex];
    const lhs = code.substring(0, operator.start).trim();

    if (!isSimpleAssignmentTarget(lhs)) {
        return undefined;
    }

    const lhsEndColumn = code
        .substring(0, operator.start)
        .replace(/[ \t]+$/g, "")
        .length;

    return {
        lineIndex,
        indentColumn,
        indentLength,
        lhsEnd: lhsEndColumn,
        operator: operator.start
    };
}

function findSimpleAssignmentOperator(
    tokens: readonly IRslToken[]
): number | undefined {
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol" || token.raw !== "=") {
            continue;
        }

        const previous = findSignificantToken(tokens, index, -1);
        const next = findSignificantToken(tokens, index, 1);

        if (
            (previous &&
                previous.kind === "symbol" &&
                ["!", "<", ">", "=", "+", "-", "*", "/", "%"]
                    .indexOf(previous.raw) >= 0) ||
            (next && next.kind === "symbol" && next.raw === "=")
        ) {
            continue;
        }

        return index;
    }

    return undefined;
}

function findSignificantToken(
    tokens: readonly IRslToken[],
    startIndex: number,
    direction: -1 | 1
): IRslToken | undefined {
    for (
        let index = startIndex + direction;
        index >= 0 && index < tokens.length;
        index += direction
    ) {
        if (tokens[index].kind !== "whitespace") {
            return tokens[index];
        }
    }

    return undefined;
}

function isSimpleAssignmentTarget(value: string): boolean {
    const identifier =
        "[@A-Za-zА-Яа-яЁё_][@A-Za-zА-Яа-яЁё0-9_]*";
    const suffix = `(?:\\s*\\.\\s*${identifier}|\\([^)]*\\)|\\[[^\\]]*\\])`;
    return new RegExp(`^${identifier}(?:${suffix})*$`).test(value);
}

interface ILineStructure {
    firstKeyword?: string;
    blockStarts: number;
    blockEnds: number;
}

/** Слова, после условия которых в той же строке начинается оператор. */
const CONDITION_HEADER_WORDS = new Set(["if", "elif", "while", "for", "with"]);

function analyzeStructure(tokens: IRslToken[]): ILineStructure {
    let firstKeyword: string | undefined;
    let blockStarts = 0;
    let blockEnds = 0;
    let canStartStatement = true;
    /*
     * Скобки условия заголовка: `if (a) if (b) …` — второй IF начинает
     * оператор, как и слово после ELSE. Прежде здесь оператор начинался
     * только после «;», вложенный IF не считался, и строка
     * `if (a) if (b) x; end; end;` давала одно открытие на два END:
     * отступ всего, что ниже, уезжал на уровень влево.
     */
    let depth = 0;
    let headerDepth: number | undefined;
    let expectHeader = false;

    for (const token of tokens) {
        if (
            token.kind === "whitespace" ||
            token.kind === "comment" ||
            token.kind === "string" ||
            token.kind === "square" ||
            token.kind === "bom"
        ) {
            continue;
        }

        if (token.kind === "symbol") {
            if (token.raw === "(") {
                if (expectHeader && headerDepth === undefined) {
                    headerDepth = depth;
                }

                depth++;
            } else if (token.raw === ")") {
                depth = Math.max(0, depth - 1);

                if (depth === headerDepth) {
                    headerDepth = undefined;
                    canStartStatement = true;
                    expectHeader = false;
                    continue;
                }
            } else if (token.raw === ";") {
                canStartStatement = true;
            } else {
                canStartStatement = false;
            }

            expectHeader = expectHeader && token.raw === "(";
            continue;
        }

        if (headerDepth !== undefined) {
            continue;
        }

        expectHeader = false;

        if (token.kind !== "identifier") {
            canStartStatement = false;
            continue;
        }

        const word = token.value.toLowerCase();

        if (!firstKeyword) {
            firstKeyword = word;
        }

        if (word === END_KEYWORD) {
            blockEnds++;
            canStartStatement = false;
            continue;
        }

        if (canStartStatement && isDeclarationModifier(word)) {
            continue;
        }

        if (
            canStartStatement &&
            BLOCK_START_KEYWORDS.indexOf(word) >= 0
        ) {
            blockStarts++;
        }

        const startsHeader = canStartStatement &&
            CONDITION_HEADER_WORDS.has(word);

        /* После ELSE в той же строке начинается оператор. */
        canStartStatement = canStartStatement && word === "else";
        expectHeader = startsHeader;
    }

    return {
        firstKeyword,
        blockStarts,
        blockEnds
    };
}

function normalizeLineSafely(
    line: string,
    absoluteStart: number,
    tokens: IRslToken[],
    spaceAroundOperators: boolean,
    /** Сколько символов в начале строки принадлежит литералу. */
    literalTail: number
): string {
    const protectedTokens = tokens
        .filter(token =>
            token.kind === "string" ||
            token.kind === "comment" ||
            token.kind === "square"
        )
        .sort((left, right) => left.start - right.start);

    let result = line.substring(0, literalTail);
    let localPosition = literalTail;

    for (const token of protectedTokens) {
        const tokenStart = Math.max(0, token.start - absoluteStart);
        const tokenEnd = Math.min(line.length, token.end - absoluteStart);

        if (tokenStart < localPosition || tokenStart > line.length) {
            continue;
        }

        result += normalizeCodeSegment(
            line.substring(localPosition, tokenStart),
            spaceAroundOperators
        );
        result += line.substring(tokenStart, tokenEnd);
        localPosition = tokenEnd;
    }

    result += normalizeCodeSegment(
        line.substring(localPosition),
        spaceAroundOperators
    );

    const last = protectedTokens[protectedTokens.length - 1];
    /* Литерал уходит на следующую строку: пробелы в конце — его текст. */
    const code = last && last.end > absoluteStart + line.length
        ? result
        : result.trimEnd();

    return literalTail > 0 ? code : code.trimStart();
}

/** Токены строки после хвоста литерала — со смещениями от её начала. */
function tokensAfter(line: string, from: number): IRslToken[] {
    return lexRsl(line.substring(from)).tokens.map(token => ({
        ...token,
        start: token.start + from,
        end: token.end + from,
        character: token.character + from,
        endCharacter: token.endCharacter + from
    }));
}

function normalizeCodeSegment(
    segment: string,
    spaceAroundOperators: boolean
): string {
    if (!spaceAroundOperators) {
        /*
         * Пробелы внутри строки не наши: правится только отступ. Схлопывать
         * повторные пробелы тоже нельзя — выравнивание таблицей делают ими.
         */
        return segment;
    }

    return segment
        .replace(/[ \t]*(==|!=|<=|>=|>|<)[ \t]*/g, " $1 ")
        .replace(
            /(^|[^!<>=+\-*/%])[ \t]*=[ \t]*(?!=)/g,
            "$1 = "
        )
        .replace(/,[ \t]*/g, ", ")
        .replace(/[ \t]+/g, " ");
}

/** Заканчивается ли строка концом оператора. */
function endsStatement(tokens: readonly IRslToken[]): boolean {
    for (let index = tokens.length - 1; index >= 0; index--) {
        const token = tokens[index];

        if (isTriviaToken(token)) {
            continue;
        }

        return token.kind === "symbol" && token.raw === ";";
    }

    return false;
}

/** Открытая скобка: по ней выравнивается продолжение. */
interface IOpenParenthesis {
    column: number;
    /** Подвинет ли её выравнивание «=» первой строки оператора. */
    moves: boolean;
}

function updateParenthesisStack(
    tokens: readonly IRslToken[],
    indentColumn: number,
    moves: boolean,
    parenthesisStack: IOpenParenthesis[]
): void {
    for (const token of tokens) {
        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            parenthesisStack.push({
                column: indentColumn + token.character, moves
            });
        } else if (
            token.raw === ")" &&
            parenthesisStack.length > 0
        ) {
            parenthesisStack.pop();
        }
    }
}

function getNextContinuationContext(
    lineCode: string,
    tokens: readonly IRslToken[],
    indentColumn: number,
    current: IContinuationContext | undefined,
    /* Выражение оператора, начатого строками выше: см. statementExpressionColumn. */
    statementExpressionColumn?: number
): IContinuationContext | undefined {
    const code = lineCode.replace(/\s+$/g, "");

    /* Строка из одного комментария оператора не кончает. */
    if (code === "") {
        return current;
    }

    if (current) {
        if (current.kind === "declaration") {
            return containsCodeSymbol(tokens, ";")
                ? undefined
                : current;
        }

        return code.endsWith("+") ? current : undefined;
    }

    const declarationMatch = code.match(CONTINUED_DECLARATION_PATTERN);

    if (declarationMatch) {
        return {
            kind: "declaration",
            indentColumn: indentColumn + declarationMatch[1].length
        };
    }

    if (!code.endsWith("+")) {
        return undefined;
    }

    const assignmentColumn = findAssignmentExpressionColumn(tokens, code);

    if (assignmentColumn === undefined) {
        return statementExpressionColumn === undefined
            ? undefined
            : { kind: "assignment", indentColumn: statementExpressionColumn };
    }

    return {
        kind: "assignment",
        indentColumn: indentColumn + assignmentColumn
    };
}

/**
 * Токены строки из разбора файла, со смещениями от её начала.
 *
 * Годятся, когда пробелы внутри строки уже стоят как надо и поправить осталось
 * разве что отступ, — а таких строк большинство. Повторный разбор каждой
 * строки занимал четверть всего форматирования.
 */
function knownLineTokens(
    original: string,
    normalized: string,
    absoluteStart: number,
    tokens: readonly IRslToken[]
): IRslToken[] | undefined {
    const lead = original.length - original.trimStart().length;

    if (
        original.length - lead < normalized.length ||
        !original.startsWith(normalized, lead) ||
        original.trimEnd().length !== lead + normalized.length
    ) {
        return undefined;
    }

    const start = absoluteStart + lead;
    const end = start + normalized.length;
    const result: IRslToken[] = [];

    for (const token of tokens) {
        /* Комментарий `//…` держит в себе и пробелы в конце строки. */
        const last = token.kind === "comment"
            ? Math.min(token.end, end)
            : token.end;

        if (token.start >= start && token.start < end && last <= end) {
            result.push({
                kind: token.kind,
                raw: token.raw,
                value: token.value,
                start: token.start - start,
                end: last - start,
                line: 0,
                character: token.start - start,
                endLine: 0,
                endCharacter: last - start,
                squareKind: token.squareKind
            });
        }
    }

    return result;
}

/** Код строки без комментариев в её конце и его токены. */
function splitLineCode(line: string, known?: IRslToken[]): {
    code: string;
    tokens: IRslToken[];
} {
    const tokens = known ?? lexRsl(line).tokens;
    let count = tokens.length;

    while (count > 0 && (
        tokens[count - 1].kind === "comment" || isTriviaToken(tokens[count - 1])
    )) {
        count--;
    }

    if (count === tokens.length) {
        return { code: line, tokens };
    }

    return {
        code: line.substring(0, count > 0 ? tokens[count - 1].end : 0),
        tokens: tokens.slice(0, count)
    };
}

function findAssignmentExpressionColumn(
    tokens: readonly IRslToken[],
    line: string
): number | undefined {
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol" || token.raw !== "=") {
            continue;
        }

        const previous = tokens[index - 1];
        const next = tokens[index + 1];

        if (
            (previous && previous.kind === "symbol" &&
                ["!", "<", ">", "="].indexOf(previous.raw) >= 0) ||
            (next && next.kind === "symbol" && next.raw === "=")
        ) {
            continue;
        }

        let column = token.character + 1;

        while (column < line.length && /[ \t]/.test(line.charAt(column))) {
            column++;
        }

        return column;
    }

    return undefined;
}

/* Токены уже посчитаны вызывающим: лексировать строку второй раз незачем. */
function containsCodeSymbol(
    tokens: readonly IRslToken[],
    symbol: string
): boolean {
    return tokens.some(token =>
        token.kind === "symbol" && token.raw === symbol
    );
}

/**
 * Возвращает токены очередной строки последовательным проходом.
 *
 * Раньше форматтер для каждой строки заново выполнял filter/find по полному
 * массиву токенов, из-за чего время росло примерно как lines * tokens.
 */
class LineTokenCursor {
    private index = 0;

    constructor(private tokens: IRslToken[]) {
    }

    get(
        line: number,
        absoluteStart: number,
        length: number
    ): {
        tokens: IRslToken[];
        protectedToken?: IRslToken;
        /** Ни один токен строки не продолжается с прошлой и не уходит на следующую. */
        ownsAllTokens: boolean;
        /** Сколько символов в начале строки — конец литерала с прошлой. */
        literalTail: number;
    } {
        while (
            this.index < this.tokens.length &&
            this.tokens[this.index].endLine < line
        ) {
            this.index++;
        }

        const absoluteEnd = absoluteStart + length;
        const lineTokens: IRslToken[] = [];
        let protectedToken: IRslToken | undefined;
        let ownsAllTokens = true;
        let literalTail = 0;

        for (
            let scan = this.index;
            scan < this.tokens.length && this.tokens[scan].line <= line;
            scan++
        ) {
            const token = this.tokens[scan];

            if (
                (token.kind === "square" || token.kind === "comment") &&
                token.endLine > token.line &&
                token.line <= line &&
                line <= token.endLine
            ) {
                protectedToken = token;
                break;
            }

            if (
                token.line === line &&
                token.endLine === line &&
                token.start >= absoluteStart &&
                token.start <= absoluteEnd
            ) {
                lineTokens.push(token);
            } else if (
                token.kind !== "newline" &&
                token.line <= line &&
                token.endLine >= line
            ) {
                /* Литерал, продолженный обратным слешом, и подобное. */
                ownsAllTokens = false;

                if (token.line === line) {
                    /* Его начало стоит на этой строке: текст не трогать. */
                    lineTokens.push(token);
                } else if (token.endLine > line) {
                    protectedToken = token;
                    break;
                } else {
                    literalTail = Math.max(0, token.end - absoluteStart);
                }
            }
        }

        return {
            tokens: lineTokens,
            protectedToken,
            ownsAllTokens,
            literalTail
        };
    }
}

function buildLineStarts(
    body: string,
    _eol: string
): number[] {
    const result: number[] = [0];

    for (let index = 0; index < body.length; index++) {
        const current = body.charAt(index);

        if (current === "\r") {
            if (body.charAt(index + 1) === "\n") {
                index++;
            }

            result.push(index + 1);
        } else if (current === "\n") {
            result.push(index + 1);
        }
    }

    return result;
}

/*
 * Разбиение строки.
 *
 * Строка лексируется заново уже нормализованной: колонки кусков считаются
 * по ней. Лексирование здесь редкое — его отсекает дешёвая проверка текста.
 */

/** Слова, после которых выражение условия продолжается, а не кончается. */
const CONDITION_CONTINUATION_WORDS = new Set(["and", "or", "not"]);

/**
 * Куски, на которые разбить строку, или undefined — строку не трогать.
 *
 * Куски без отступа: его расставит следующий круг форматирования.
 */
function planLineSplit(
    line: string,
    indentColumn: number,
    maxLineLength: number,
    /* Строка начинает оператор: IF в ней можно разбирать. */
    allowBlocks: boolean,
    /* Строка продолжает аргументы скобки, открытой выше. */
    insideParentheses = false
): string[] | undefined {
    const tooLong = maxLineLength > 0 &&
        indentColumn + line.length > maxLineLength;
    const mayHaveBlocks = allowBlocks &&
        /\bend\b/i.test(line) &&
        /\b(?:if|while|for)\b/i.test(line);
    const mayConcatenate = tooLong && line.indexOf("+") >= 0 &&
        /["']/.test(line);
    const mayHaveArguments = tooLong && line.indexOf(",") >= 0 &&
        line.indexOf("(") >= 0;

    if (!mayHaveBlocks && !mayConcatenate && !mayHaveArguments) {
        return undefined;
    }

    const tokens = lexRsl(line).tokens.filter(token =>
        token.kind !== "whitespace" &&
        token.kind !== "newline" &&
        token.kind !== "bom"
    );
    const last = tokens[tokens.length - 1];
    const code = last && last.kind === "comment" && last.raw.startsWith("//")
        ? tokens.slice(0, -1)
        : tokens;

    /* Блочный комментарий посреди строки: куда его девать — неясно. */
    if (code.some(token => token.kind === "comment")) {
        return undefined;
    }

    if (mayHaveBlocks) {
        const blocks = planBlockSplit(code);

        if (blocks && (blocks.blockCount >= 2 || tooLong)) {
            return piecesAt(line, tokens, blocks.starts);
        }
    }

    /*
     * Аргументы вызова — раньше конкатенации, но только если после переноса
     * все куски укладываются: иначе длину создаёт строковый литерал, и его
     * режет конкатенация. Если она ничего не нашла, годится и неполный
     * перенос аргументов — длинный кусок дорежется следующим кругом.
     */
    /* Форма вывода `[###] (a, b)`: ширина шаблона задана, аргументы не трогаем. */
    const argumentPlan = mayHaveArguments &&
        !code.some(token => token.kind === "square")
        ? planArgumentSplit(code, indentColumn, maxLineLength, insideParentheses)
        : undefined;

    if (argumentPlan?.fits) {
        return piecesAt(line, tokens, argumentPlan.starts);
    }

    if (mayConcatenate) {
        const starts = planConcatenationSplit(
            line,
            code,
            indentColumn,
            maxLineLength
        );

        if (starts) {
            return piecesAt(line, tokens, starts);
        }
    }

    return argumentPlan
        ? piecesAt(line, tokens, argumentPlan.starts)
        : undefined;
}

/** Скобка вызова со своими аргументами: где начинается каждый. */
interface IArgumentGroup {
    /** Номер токена «(»; -1 — скобка открыта строкой выше. */
    open: number;
    /** Вложенность: 0 — скобка верхнего уровня строки. */
    depth: number;
    /** Номер первого токена каждого аргумента. */
    starts: number[];
    /** Номер токена «)»; -1 — скобка закроется в следующих строках. */
    close: number;
}

/**
 * Где резать длинную строку по аргументам вызова.
 *
 * Перенос — после запятой между аргументами, продолжение выравнивается по
 * открытой скобке (это делает общий учёт скобок форматтера). Режется снаружи
 * внутрь: берётся самая внешняя скобка, перенос в которой возможен, даже если
 * её аргумент сам не укладывается, — его строку следующий круг разложит по
 * его собственным скобкам. Так вложенный вызов не оказывается разрезанным
 * посередине, пока внешний стоит в одну строку. При равной вложенности —
 * скобка левее.
 *
 * Длинные аргументы (от LONG_ARGUMENT_LENGTH символов) — по одному на
 * строку, если таких хотя бы половина: несколько длинных выражений в одной
 * строке не читаются. Аргумент, который сам не укладывается в строку,
 * всегда стоит на своей строке. Короткие укладываются по нескольку, строк —
 * столько, сколько нужно, и ширина строк выравнивается: 15 коротких аргументов дают
 * три строки по пять, а не две полные и одну с последним аргументом.
 *
 * Хвост после закрывающей скобки (`);`, `) == true )`) остаётся на
 * последней строке и не длиннее LONG_ARGUMENT_LENGTH: вызов, за которым
 * идёт ещё пол-условия, переносом аргументов не спасти — длинным останется
 * условие. Строка может не уложиться, только если в ней один аргумент и он
 * сам длиннее строки: его дорежет следующий круг. `fits` — уложились все.
 */
function planArgumentSplit(
    tokens: readonly IRslToken[],
    indentColumn: number,
    maxLineLength: number,
    insideParentheses: boolean
): { starts: number[]; fits: boolean } | undefined {
    const codeEnd = tokens.length > 0 ? tokens[tokens.length - 1].end : 0;

    /* Длинной строку делает только комментарий в конце: код не трогаем. */
    if (indentColumn + codeEnd <= maxLineLength) {
        return undefined;
    }

    const groups = collectArgumentGroups(tokens, insideParentheses);

    groups.sort((left, right) =>
        left.depth - right.depth || left.open - right.open
    );

    for (const group of groups) {
        const plan = planArgumentLines(
            tokens,
            group,
            indentColumn,
            maxLineLength,
            codeEnd
        );

        if (plan) {
            return plan;
        }
    }

    return undefined;
}

/** С какой длины аргумент считается длинным: см. planArgumentSplit. */
const LONG_ARGUMENT_LENGTH = 20;

/** Скобки строки, внутри которых есть запятая верхнего для них уровня. */
function collectArgumentGroups(
    tokens: readonly IRslToken[],
    insideParentheses: boolean
): IArgumentGroup[] {
    const groups: IArgumentGroup[] = [];
    /*
     * Строка продолжает скобку, открытую выше: её запятые верхнего уровня —
     * аргументы той скобки, и резать надо прежде всего по ним, а не внутри
     * вложенного вызова. Продолжение выравнивается по началу самой строки.
     */
    const outer: IArgumentGroup | undefined = insideParentheses
        ? { open: -1, depth: -1, starts: [0], close: -1 }
        : undefined;
    /* Открытые скобки; у «[» запятые — индексы, не аргументы. */
    const stack: { raw: string; group?: IArgumentGroup }[] = [];

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(" || token.raw === "[") {
            stack.push({
                raw: token.raw,
                group: token.raw === "(" && index + 1 < tokens.length
                    ? {
                        open: index,
                        depth: stack.length,
                        starts: [index + 1],
                        close: -1
                    }
                    : undefined
            });
        } else if (token.raw === ")" || token.raw === "]") {
            const closed = stack.pop();

            if (!closed) {
                /* Закрылась скобка строки выше: дальше её аргументов нет. */
                if (outer && outer.starts.length > 1) {
                    outer.close = index;
                    groups.push(outer);
                }

                return groups;
            }

            if (closed.group && closed.group.starts.length > 1) {
                closed.group.close = index;
                groups.push(closed.group);
            }
        } else if (token.raw === "," && index + 1 < tokens.length) {
            if (stack.length > 0) {
                stack[stack.length - 1].group?.starts.push(index + 1);
            } else {
                outer?.starts.push(index + 1);
            }
        }
    }

    if (outer && outer.starts.length > 1) {
        groups.push(outer);
    }

    /* Скобка, не закрытая в этой строке: аргументы продолжаются ниже. */
    for (const open of stack) {
        if (open.group && open.group.starts.length > 1) {
            groups.push(open.group);
        }
    }

    return groups;
}

/**
 * Раскладка аргументов одной скобки по строкам.
 *
 * Сначала — наименьшее число строк при полной ширине, затем наименьшая
 * ширина, при которой строк не прибавится: она и выравнивает строки.
 */
function planArgumentLines(
    tokens: readonly IRslToken[],
    group: IArgumentGroup,
    indentColumn: number,
    maxLineLength: number,
    codeEnd: number
): { starts: number[]; fits: boolean } | undefined {
    const count = group.starts.length;
    const begin = group.starts.map(index => tokens[index].start);
    /* Конец аргумента — его запятая; у последнего — конец кода строки. */
    const end = group.starts.map((_, at) =>
        at + 1 < count ? tokens[group.starts[at + 1] - 1].end : codeEnd
    );
    const continuationColumn = group.open < 0
        ? indentColumn
        : indentColumn + tokens[group.open].start + 1;
    /*
     * Перенос по этой скобке строку не спасает, если длинное — то, что до
     * неё или после неё: условие вокруг вызова, хвост выражения.
     */
    const tail = group.close >= 0 ? codeEnd - tokens[group.close].start : 0;

    if (
        indentColumn + begin[0] > maxLineLength ||
        tail > LONG_ARGUMENT_LENGTH
    ) {
        return undefined;
    }

    /* Длина самого аргумента: без запятой и без хвоста после «)». */
    const own = group.starts.map((_, at) =>
        (at + 1 < count
            ? tokens[group.starts[at + 1] - 1].start
            : codeEnd - tail) - begin[at]
    );
    /* Не уложившаяся строка из одного аргумента, который длиннее строки. */
    const overflowAllowed = (at: number): boolean =>
        continuationColumn + own[at] > maxLineLength;
    const longCount = own.filter(width => width >= LONG_ARGUMENT_LENGTH).length;

    if (longCount * 2 >= count) {
        let fits = true;

        for (let at = 0; at < count; at++) {
            const shift = at === 0
                ? indentColumn
                : continuationColumn - begin[at];

            if (shift + end[at] > maxLineLength) {
                if (!overflowAllowed(at)) {
                    return undefined;
                }

                fits = false;
            }
        }

        return { starts: group.starts.slice(1), fits };
    }

    const layout = (
        limit: number
    ): { lines: number[]; fits: boolean; usable: boolean } => {
        const lines: number[] = [];
        let fits = true;
        let usable = true;
        let first = 0;

        while (first < count) {
            /* Сдвиг: колонка конца аргумента = shift + end[номер]. */
            const shift = lines.length === 0
                ? indentColumn
                : continuationColumn - begin[first];
            let last = first;

            while (
                last + 1 < count &&
                shift + end[last + 1] <= maxLineLength &&
                end[last + 1] - begin[first] <= limit
            ) {
                last++;
            }

            if (shift + end[last] > maxLineLength) {
                fits = false;
                usable &&= last === first && overflowAllowed(first);
            }

            lines.push(first);
            first = last + 1;
        }

        return { lines, fits, usable };
    };

    const widest = layout(Number.POSITIVE_INFINITY);

    if (widest.lines.length < 2 || !widest.usable) {
        return undefined;
    }

    /* Наименьший предел ширины, при котором строк столько же. */
    let low = 0;
    let high = codeEnd;

    while (low < high) {
        const middle = (low + high) >> 1;

        if (layout(middle).lines.length <= widest.lines.length) {
            high = middle;
        } else {
            low = middle + 1;
        }
    }

    const balanced = layout(high);
    const chosen = balanced.lines.length <= widest.lines.length &&
        balanced.fits === widest.fits &&
        balanced.usable
        ? balanced
        : widest;

    return {
        starts: chosen.lines.slice(1).map(at => group.starts[at]),
        fits: chosen.fits
    };
}

/** Текст строки, разрезанный перед токенами с этими номерами. */
function piecesAt(
    line: string,
    tokens: readonly IRslToken[],
    starts: readonly number[]
): string[] | undefined {
    const pieces: string[] = [];
    let from = 0;

    for (const start of starts) {
        const offset = tokens[start].start;

        pieces.push(line.substring(from, offset).trim());
        from = offset;
    }

    pieces.push(line.substring(from).trim());

    const result = pieces.filter(piece => piece.length > 0);

    return result.length > 1 ? result : undefined;
}

/**
 * Где резать строку с однострочными IF, WHILE и FOR … END.
 *
 * Строка целиком состоит из законченных блоков: каждый, что открылся, здесь
 * же и закрылся, и MACRO, CLASS и прочих блоков в ней нет. Заголовок — одна
 * скобка (условие IF и WHILE, `(i, 1, n)` у FOR), и после неё начинается
 * оператор, а не продолжается выражение. Всё прочее — не трогать: без
 * скобок неясно, где кончается заголовок. ELIF и ELSE — только внутри IF.
 *
 * Режется перед IF, WHILE, FOR, ELIF, ELSE и END, после заголовка, после
 * ELSE и после каждой «;» верхнего уровня.
 */
function planBlockSplit(
    tokens: readonly IRslToken[]
): { starts: number[]; blockCount: number } | undefined {
    const starts = new Set<number>();
    /* Открытые блоки строки, внутренний — последний. */
    const open: string[] = [];
    let depth = 0;
    let blockCount = 0;
    let canStart = true;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            if (token.raw === "(") {
                depth++;
            } else if (token.raw === ")") {
                depth--;
            } else if (token.raw === ";" && depth === 0) {
                starts.add(index + 1);
                canStart = true;
                continue;
            }

            if (depth < 0) {
                return undefined;
            }

            canStart = false;
            continue;
        }

        if (token.kind !== "identifier" || depth > 0 || !canStart) {
            canStart = false;
            continue;
        }

        const word = token.value.toLowerCase();

        if (word === "if" || word === "while" || word === "for" || word === "elif") {
            if (word !== "elif") {
                open.push(word);
                blockCount++;
            } else if (open[open.length - 1] !== "if") {
                return undefined;
            }

            const close = conditionEnd(tokens, index + 1);

            if (close === undefined) {
                return undefined;
            }

            starts.add(index);
            starts.add(close + 1);
            index = close;
            canStart = true;
            continue;
        }

        if (word === "else") {
            if (open[open.length - 1] !== "if") {
                return undefined;
            }

            starts.add(index);
            starts.add(index + 1);
            canStart = true;
            continue;
        }

        if (word === END_KEYWORD) {
            if (open.length === 0) {
                return undefined;
            }

            open.pop();
            starts.add(index);

            if (tokens[index + 1]?.raw !== ";") {
                starts.add(index + 1);
            }

            canStart = tokens[index + 1]?.raw !== ";";
            continue;
        }

        if (
            BLOCK_START_KEYWORDS.indexOf(word) >= 0 ||
            BRANCH_KEYWORDS.indexOf(word) >= 0
        ) {
            return undefined;
        }

        canStart = false;
    }

    if (open.length !== 0 || blockCount === 0 || depth !== 0) {
        return undefined;
    }

    return {
        starts: [...starts]
            .filter(start => start > 0 && start < tokens.length)
            .sort((left, right) => left - right),
        blockCount
    };
}

/**
 * Номер закрывающей скобки условия, если условие — ровно одна скобка, за
 * которой начинается оператор.
 */
function conditionEnd(
    tokens: readonly IRslToken[],
    open: number
): number | undefined {
    if (tokens[open]?.raw !== "(") {
        return undefined;
    }

    let depth = 0;

    for (let index = open; index < tokens.length; index++) {
        const raw = tokens[index].raw;

        if (raw === "(") {
            depth++;
        } else if (raw === ")" && --depth === 0) {
            const next = tokens[index + 1];

            return next &&
                next.kind === "identifier" &&
                !CONDITION_CONTINUATION_WORDS.has(next.value.toLowerCase())
                ? index
                : undefined;
        }
    }

    return undefined;
}

/**
 * Где резать длинную строковую конкатенацию.
 *
 * Только после «+», рядом с которым стоит строковый литерал: так режется
 * текст, уже собранный из частей, — SQL-запрос, сообщение. Перенос после
 * «+» — то же, что пишут руками, и форматтер выравнивает продолжение по
 * началу выражения или по открытой скобке.
 *
 * Перенос один — самый дальний из тех, где кусок до него укладывается в
 * длину, а часть сразу после него укладывается с отступом продолжения.
 * Остаток форматируется как следующая строка, со своим настоящим отступом,
 * и, если всё ещё длинный, режется дальше. Перенос перед литералом, который
 * сам длиннее строки, ничего не укорачивает — такого переноса нет.
 */
function planConcatenationSplit(
    line: string,
    tokens: readonly IRslToken[],
    indentColumn: number,
    maxLineLength: number
): number[] | undefined {
    const breaks: { next: number; end: number; column: number }[] = [];
    const parentheses: number[] = [];
    let assignmentColumn: number | undefined;

    for (let index = 0; index + 1 < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            parentheses.push(token.start + 1);
            continue;
        }

        if (token.raw === ")") {
            parentheses.pop();
            continue;
        }

        if (
            token.raw === "=" &&
            parentheses.length === 0 &&
            assignmentColumn === undefined &&
            index > 0 &&
            tokens[index + 1].raw !== "="
        ) {
            assignmentColumn = tokens[index + 1].start;
            continue;
        }

        if (token.raw !== "+" || index === 0) {
            continue;
        }

        const previous = tokens[index - 1];
        const next = tokens[index + 1];

        if (
            !(previous.kind === "string" || next.kind === "string") ||
            !isOperand(previous) ||
            next.raw === "=" || next.raw === ";" || next.raw === ")"
        ) {
            continue;
        }

        breaks.push({
            next: index + 1,
            /* Кусок кончается на «+»: пробел перед следующей частью уходит. */
            end: line.substring(0, token.start + 1).trimEnd().length,
            column: indentColumn + (parentheses.length > 0
                ? parentheses[parentheses.length - 1]
                : assignmentColumn ?? 0)
        });
    }

    let chosen: number | undefined;

    for (let index = 0; index < breaks.length; index++) {
        const taken = breaks[index];

        if (indentColumn + taken.end > maxLineLength) {
            break;
        }

        const following = breaks[index + 1];
        const partStart = tokens[taken.next].start;
        const partWidth = following
            ? following.end - partStart
            : line.length - partStart;

        if (taken.column + partWidth <= maxLineLength) {
            chosen = taken.next;
        }
    }

    return chosen === undefined ? undefined : [chosen];
}

function isOperand(token: IRslToken): boolean {
    return token.kind === "string" ||
        token.kind === "identifier" ||
        token.kind === "number" ||
        token.kind === "square" ||
        token.raw === ")";
}
