import {
    GetImportDefinitionTargetsFromTokens
} from "../execMacroDefinition";
import {
    countRequiredRslParameters,
    countRslParameters,
    referenceParameterIndexes,
    splitRslArguments,
    type IRslArgument
} from "../language/argumentList";
import {
    BLOCK_START_KEYWORDS,
    DECLARATION_KEYWORDS,
    DECLARATION_MODIFIERS,
    deprecatedConstructMessage,
    END_KEYWORD
} from "../language/rslLanguageReference";
import {
    cachedSignificantTokens,
    IRslToken,
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier
} from "../parsing/lexer";
import {
    getScopeChain,
    RslScopeResolver,
    type IResolvedSymbol
} from "../scopeResolver";
import {
    IIndexedModule
} from "../workspaceIndex";
import { parameterTypeAt } from "../analysis/typeEngine";
import { isCallableKind, type RslSymbol } from "../symbols/rslSymbol";
import * as path from "path";
import {
    RSL_DECLARATION_HEADER_KEYWORDS,
    RSL_HEADER_BLOCK_KEYWORDS,
    RslBlockHeaderTracker
} from "../language/blockHeader";
import {
    CompletionItemKind,
    Diagnostic,
    DiagnosticSeverity
} from "vscode-languageserver";
import {
    countCharacters,
    createImportDiagnostic,
    createOffsetDiagnostic,
    createTokenDiagnostic,
    findObjectNameRange,
    isClosedSquareBlock,
    isClosedString,
    isSpecialName,
    splitLongStringLiteral,
    walkScopes
} from "./diagnosticFactory";

import { uriFileName } from "../core/uriFileName";
/*
 * Синтаксические проверки: то, что видно в одном файле без резолвера.
 *
 * Ограничения платформы, незакрытые строки и блоки, парность скобок и
 * End, размещение Import, устаревшие конструкции, забытый DEBUGBREAK.
 */

export interface IBlockEntry {
    keyword: string;
    token: IRslToken;
    hasElse: boolean;
}

export const BLOCK_START = new Set(BLOCK_START_KEYWORDS);

export const MODIFIERS = new Set(DECLARATION_MODIFIERS);

/** Слова, после которых имя со скобкой — объявление, а не вызов. */
const DECLARATION_START = new Set([
    ...DECLARATION_KEYWORDS,
    ...DECLARATION_MODIFIERS
]);

export function addSyntaxParserDiagnostics(
    module: IIndexedModule,
    result: Diagnostic[]
): void {
    module.syntax.diagnostics.forEach(item => {
        result.push(createOffsetDiagnostic(
            module,
            item.start,
            item.end,
            item.severity === "warning"
                ? DiagnosticSeverity.Warning
                : item.severity === "hint"
                    ? DiagnosticSeverity.Hint
                    : DiagnosticSeverity.Error,
            item.message,
            item.code,
            item.unnecessary === true
        ));
    });
}

/** Ограничения из сводки синтаксиса, проверяемые без построения новых AST. */
/* Ограничения RSL: длина идентификатора и строкового литерала в символах. */
export const IDENTIFIER_LIMIT = 80;

export const STRING_LIMIT = 2047;

export const FILE_STEM_LIMIT = 24;

export function addDocumentedLimitDiagnostic(
    _module: IIndexedModule,
    token: IRslToken,
    result: Diagnostic[]
): void {
    if (
        token.kind === "identifier" &&
        /*
         * Дешёвая проверка идёт первой. Число символов может быть только
         * меньше числа единиц UTF-16, поэтому короткое по единицам имя
         * заведомо короткое и по символам — а перебор символов через
         * Array.from создавал массив на каждый идентификатор файла.
         */
        token.value.length > IDENTIFIER_LIMIT &&
        !isSpecialName(token.value) &&
        countCharacters(token.value) > IDENTIFIER_LIMIT
    ) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Имя идентификатора длиннее допустимых 80 символов",
            "identifier-too-long"
        ));
    } else if (
        token.kind === "string" &&
        token.value.length > STRING_LIMIT &&
        countCharacters(token.value) > STRING_LIMIT
    ) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Строковый литерал длиннее допустимых 2047 символов",
            "string-literal-too-long",
            false,
            {
                start: token.start,
                end: token.end,
                replacement: splitLongStringLiteral(token.raw)
            }
        ));
    } else if (
        token.kind === "number" &&
        token.raw.startsWith("$") &&
        !/[0-9]/.test(token.raw)
    ) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Неверная денежная константа",
            "invalid-money-constant"
        ));
    }
}

/** Ограничение на длину имени самого файла: проверяется один раз. */
export function addFileNameLimitDiagnostic(
    module: IIndexedModule,
    result: Diagnostic[]
): void {
    const fileName = uriFileName(module.uri);
    const extension = path.extname(fileName);
    const stem = path.basename(fileName, extension);
    if (
        /^\.mac$/iu.test(extension) &&
        countCharacters(stem) > FILE_STEM_LIMIT
    ) {
        result.push(createOffsetDiagnostic(
            module,
            0,
            Math.min(module.source.length, 1),
            /*
             * "Длина имени макрофайла не должна превышать 24 символа" —
             * та же нормативная формулировка, что и для длины идентификатора
             * (там Error), поэтому здесь тоже Error, а не рекомендация.
             */
            DiagnosticSeverity.Error,
            "Имя macro-файла длиннее допустимых 24 символов",
            "macro-file-name-too-long"
        ));
    }
}

export function addImportPlacementDiagnostics(
    module: IIndexedModule,
    result: Diagnostic[]
): void {
    for (const reference of GetImportDefinitionTargetsFromTokens(
        module.lex.tokens
    )) {
        const scope = getScopeChain(module.symbolTree, reference.start);
        const callable = scope.find(item =>
            item.kind === CompletionItemKind.Function ||
            item.kind === CompletionItemKind.Method
        );
        if (!callable) {
            continue;
        }
        result.push(createImportDiagnostic(
            module,
            reference,
            DiagnosticSeverity.Error,
            "IMPORT допустим только вне MACRO",
            "import-inside-macro"
        ));
    }
}

/*
 * Руководство формулирует запрет доступа к PRIVATE через THIS безусловно
 * (стр. 43), но эта проверка включается только под dialect === "coreRsl"
 * (по умолчанию — "rsBank"). Это осознанное решение: настройка
 * rslPlus.language.dialect описывает rsBank как допускающий расширения
 * платформы сверх базового RSL, а тесты (extended-language-features)
 * явно проверяют, что под rsBank это не ошибка. Включение проверки по
 * умолчанию сгенерировало бы ложные ошибки на распространённом в RS-Bank
 * коде паттерне — поэтому gating оставлен как есть.
 */
export function addCoreDialectDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    result: Diagnostic[]
): void {
    const tokens = cachedSignificantTokens(module.lex.tokens);
    for (let index = 0; index + 2 < tokens.length; index++) {
        const owner = tokens[index];
        const dot = tokens[index + 1];
        const member = tokens[index + 2];
        if (
            owner.kind !== "identifier" ||
            normalizeIdentifier(owner.value) !== "this" ||
            dot.kind !== "symbol" ||
            dot.raw !== "." ||
            member.kind !== "identifier"
        ) {
            continue;
        }
        const resolved = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            member.start
        );
        if (!resolved?.symbol.isPrivate) {
            continue;
        }
        result.push(createTokenDiagnostic(
            member,
            DiagnosticSeverity.Error,
            "В базовом RSL PRIVATE-член нельзя вызывать через THIS",
            "core-private-member-through-this"
        ));
    }
}

/** Номера токенов, с которых начинаются вызовы `Имя(`. */
function* callIndexes(
    module: IIndexedModule,
    tokens: readonly IRslToken[]
): IterableIterator<number> {
    const declarationStarts = new Set<number>();

    walkScopes(module.symbolTree, scope => {
        for (const child of scope.children) {
            if (
                child.kind === CompletionItemKind.Function ||
                child.kind === CompletionItemKind.Method
            ) {
                declarationStarts.add(findObjectNameRange(module, child).start);
            }
        }
    });

    for (let index = 0; index + 1 < tokens.length; index++) {
        const callee = tokens[index];

        if (
            callee.kind !== "identifier" ||
            !isSymbolToken(tokens[index + 1], "(") ||
            declarationStarts.has(callee.start)
        ) {
            continue;
        }

        /*
         * Объявление, а не вызов.
         *
         * `FILE GT_OBJ(gtobject, "rsgate.def") KEY 1 WRITE;` устроено как имя
         * со скобкой, и по токенам от вызова неотличимо. Считать такие
         * строки вызовами — верный способ насчитать лишние аргументы там,
         * где их нет.
         */
        const previous = tokens[index - 1];

        if (
            previous?.kind === "identifier" &&
            DECLARATION_START.has(normalizeIdentifier(previous.value))
        ) {
            continue;
        }

        yield index;
    }
}

export function addReferenceArgumentDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    result: Diagnostic[]
): void {
    /* Аргумент бывает и текстом в квадратных скобках: `F(1, [текст])`. */
    const { tokens } = module.syntax;

    for (const index of callIndexes(module, tokens)) {
        const callee = tokens[index];
        const resolved = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            callee.start
        );
        const references = referenceParameterIndexes(
            resolved?.symbol.parameterText || ""
        );
        if (references.size === 0) {
            continue;
        }
        for (const [at, argument] of givenArguments(
            tokens,
            index + 1
        ).entries()) {
            if (!references.has(at) || argument.tokens.length === 0) {
                continue;
            }
            const first = argument.tokens[0];
            if (first.kind === "symbol" && first.raw === "@") {
                continue;
            }
            result.push(createTokenDiagnostic(
                first,
                DiagnosticSeverity.Error,
                `Параметр ${at + 1} передаётся по ссылке; ` +
                    "перед аргументом требуется @",
                "missing-reference-argument"
            ));
        }
    }
}

/**
 * Аргументов больше, чем параметров у однозначно разрешённой процедуры.
 *
 * Проверяется только избыток, и только он. Недостаток аргументов в проекте
 * встречается у 3,9% вызовов с известной сигнатурой — столько настоящих ошибок
 * там быть не может, и это согласуется с тем, что хвостовые аргументы в RSL
 * разрешено опускать. Ни одного параметра со значением по умолчанию среди
 * 31 314 просмотренных объявлений не нашлось, то есть правил необязательности
 * подтвердить нечем — а раз нечем, недостаток и не проверяется.
 *
 * Избыток же доказуем: лишний аргумент никуда не попадёт. Но когда лишний
 * только `null`, терять нечего, и правило молчит: `MACRO AddCol(ar, ind, fld,
 * head, width, rdonly)` с седьмым аргументом `null` давал на рабочем проекте
 * четыре находки из десяти, и ни одна не была ошибкой.
 *
 * Правило молчит, если сигнатура не разрешилась однозначно, если у символа нет
 * списка параметров или если в списке есть многоточие: вариативную сигнатуру
 * подтвердить нечем.
 */
export function addArgumentCountDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    result: Diagnostic[]
): void {
    /* Аргумент бывает и текстом в квадратных скобках: `F(1, [текст])`. */
    const { tokens } = module.syntax;

    for (const index of callIndexes(module, tokens)) {
        const callee = tokens[index];

        /* Обращение к члену: приёмник разрешает сам resolver, но не мы. */
        if (isAfterDot(tokens, index)) {
            continue;
        }

        const resolved = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            callee.start
        );

        if (resolved?.symbol.isBuiltin && STRICT_BUILTINS.has(
            normalizeIdentifier(resolved.symbol.name)
        )) {
            addMissingArgumentDiagnostic(
                callee, resolved.symbol,
                givenArguments(tokens, index + 1).length, result
            );
            continue;
        }

        /*
         * Только процедуры с исходным текстом: этого файла и подключённых.
         *
         * Сигнатуры платформенных функций в каталоге неполны, и сверка с ними
         * даёт шум: на четырёхстах файлах проекта правило без этого
         * ограничения находило 2586 «лишних аргументов» в 272 файлах — столько
         * настоящих ошибок там быть не может. Объявление в файле .mac видно
         * целиком, и спорить не о чем.
         */
        if (
            !resolved ||
            resolved.uri !== module.uri && !resolved.uri.startsWith("file:")
        ) {
            continue;
        }

        const given = givenArguments(tokens, index + 1);

        addExtraArgumentDiagnostic(callee, resolved, given, result);
        addArgumentTypeDiagnostics(resolved.symbol, given, result);
    }
}

/**
 * Встроенные функции, которым без обязательного аргумента делать нечего.
 *
 * Весь каталог сюда не годится: справка зовёт обязательными и те аргументы,
 * которые можно опустить, — Date() и Time() так пишут тысячи раз. У этих же
 * на сорок с лишним тысяч вызовов в рабочем проекте нехватка нашлась в
 * полутора десятках, и каждый раз это забытая строка: Index("{VO").
 */
const STRICT_BUILTINS = new Set([
    "strlen", "index", "substr", "strsubst", "strbrk", "strset", "trim",
    "strupr", "strlwr", "strfor", "codefor"
]);

/**
 * Из них те, чей ответ без аргумента проверен на интерпретаторе и бесполезен.
 *
 * Index("текст") макрос не останавливает, но всегда возвращает 0: условие с
 * ним не сработает никогда. Что вернут остальные, не проверялось.
 */
const USELESS_WITHOUT_ARGUMENT = new Set(["index"]);

function addMissingArgumentDiagnostic(
    callee: IRslToken,
    symbol: RslSymbol,
    given: number,
    result: Diagnostic[]
): void {
    const required = countRequiredRslParameters(symbol.parameterText || "");

    if (given < required) {
        result.push(createTokenDiagnostic(
            callee,
            USELESS_WITHOUT_ARGUMENT.has(normalizeIdentifier(symbol.name))
                ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
            `${symbol.name} ждёт аргументов не меньше ${required}, ` +
                `а передано ${given}`,
            "argument-count"
        ));
    }
}

/** Из какой строки получится значение этого типа: см. addArgumentTypeDiagnostics. */
const NUMBER_TEXT = /^\s*[-+]?(?:\d+[.,]?\d*|[.,]\d+)(?:e[-+]?\d+)?\s*$/iu;
const READABLE_TEXT = new Map<string, RegExp>([
    ...["integer", "double", "doublel", "numeric", "money", "moneyl"]
        .map((type): [string, RegExp] => [type, NUMBER_TEXT]),
    ["date", /\d\D+\d|^\s*\d{6,8}\s*$/u],
    ["time", /\d/u]
]);

/**
 * Строка там, где параметр объявлен числом или датой: `Sum("текст", 2)`.
 *
 * RSL приводит типы сам, поэтому сообщается только о том, что привести
 * нельзя: "12" числом станет, а "текст" — нет. Смотрится лишь строка,
 * написанная прямо в вызове: значение переменной отсюда не видно. Пустую
 * строку передают вместо «ничего».
 */
function addArgumentTypeDiagnostics(
    symbol: RslSymbol,
    given: readonly IRslArgument[],
    result: Diagnostic[]
): void {
    if (!isCallableKind(symbol.kind) || !symbol.parameterText?.includes(":")) {
        return;
    }

    given.forEach(({ tokens }, at) => {
        const [token] = tokens;

        if (tokens.length !== 1 || token.kind !== "string") {
            return;
        }

        const type = parameterTypeAt(symbol, at).replace(/^@\s*/u, "");
        const readable = READABLE_TEXT.get(type.toLowerCase());
        const text = token.raw.slice(1, -1);

        if (readable && text.trim() && !readable.test(text)) {
            result.push(createTokenDiagnostic(
                token,
                DiagnosticSeverity.Warning,
                `Параметр ${at + 1} объявлен как ${type}, а эту строку ` +
                    "в такое значение не превратить",
                "argument-type"
            ));
        }
    });
}

function addExtraArgumentDiagnostic(
    callee: IRslToken,
    resolved: IResolvedSymbol | undefined,
    given: readonly IRslArgument[],
    result: Diagnostic[]
): void {
    const symbol = resolved?.symbol;

    if (!symbol || !isCallableKind(symbol.kind)) {
        return;
    }

    const text = symbol.parameterText || "";

    if (!text.trim() || text.includes("...") || symbol.readsArguments) {
        /*
         * Списка нет, он вариативный, или макрос берёт аргументы сам через
         * GetParm, как ExecSQLselectPrm: ему передают сколько угодно.
         */
        return;
    }

    const declared = countRslParameters(text);

    /*
     * Процедура без параметров не проверяется.
     *
     * Объявление `MACRO PutMsg()`, которое зовут с аргументами, встречается в
     * проекте у каждой четырнадцатой находки и на настоящую ошибку не похоже:
     * так выглядят точки входа и конструкции, которых модель не знает.
     * Доказать тут нечего, поэтому правило молчит.
     */
    if (
        declared <= 0 || given.length <= declared ||
        given.slice(declared).every(isNothing)
    ) {
        return;
    }

    result.push(createTokenDiagnostic(
        callee,
        DiagnosticSeverity.Warning,
        "Аргументов больше, чем параметров: передано " + given.length +
            ", объявлено " + declared,
        "argument-count"
    ));
}

/** Аргумент пуст или `null`: значения в нём нет. */
function isNothing({ tokens }: IRslArgument): boolean {
    return tokens.length === 0 ||
        tokens.length === 1 && normalizeIdentifier(tokens[0].value) === "null" &&
        tokens[0].kind !== "string";
}

/**
 * Переданные аргументы. Недописанный вызов не судят: его ещё набирают.
 *
 * Пустой хвост не считается: `F()` и `F(a,)` передают ноль и один аргумент.
 */
function givenArguments(
    tokens: readonly IRslToken[],
    openIndex: number
): IRslArgument[] {
    const list = splitRslArguments(tokens, openIndex);
    const given = list.closed ? list.arguments : [];

    return given.length > 0 && given[given.length - 1].tokens.length === 0
        ? given.slice(0, -1)
        : given;
}

export function addDeprecatedDeclarationDiagnostic(
    _module: IIndexedModule,
    token: IRslToken,
    result: Diagnostic[]
): void {

    if (token.kind !== "identifier") {
        return;
    }

    const message = deprecatedConstructMessage(token.value);

    if (!message) {
        return;
    }

    result.push(createTokenDiagnostic(
        token,
        DiagnosticSeverity.Information,
        message,
        "deprecated-declaration"
    ));
}

export function addDebugBreakDiagnostic(
    _module: IIndexedModule,
    token: IRslToken,
    result: Diagnostic[]
): void {

    if (
        token.kind !== "identifier" ||
        normalizeIdentifier(token.value) !== "debugbreak"
    ) {
        return;
    }

    result.push(createTokenDiagnostic(
        token,
        DiagnosticSeverity.Warning,
        "В коде оставлен DEBUGBREAK",
        "debugbreak",
        false,
        {
            start: token.start,
            end: token.end
        }
    ));
}

export function addUnterminatedTokenDiagnostic(
    _module: IIndexedModule,
    token: IRslToken,
    result: Diagnostic[]
): void {
    if (token.kind === "string" && !isClosedString(token.raw)) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Строковый литерал не закрыт",
            "unclosed-string"
        ));
    } else if (
        token.kind === "comment" &&
        token.raw.startsWith("/*") &&
        !token.raw.endsWith("*/")
    ) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Многострочный комментарий не закрыт",
            "unclosed-comment"
        ));
    } else if (
        token.kind === "square" &&
        !isClosedSquareBlock(token.raw, token.squareKind)
    ) {
        result.push(createTokenDiagnostic(
            token,
            DiagnosticSeverity.Error,
            "Блок [ ... ] не закрыт символом ]",
            "unclosed-square-block"
        ));
    }
}

/**
 * Проверка скобок порциями.
 *
 * Стек открытых скобок живёт в замыкании и переживает паузу, поэтому обход,
 * разорванный на порции, видит ровно то же, что видел бы целиком. Прежде обход
 * шёл одним куском: на файле 700 КБ это до 31 мс непрерывной работы.
 */
export function createBracketScanner(
    result: Diagnostic[]
): { step(token: IRslToken): void; finish(): void } {
    const stacks: { [close: string]: IRslToken[] } = {
        ")": [],
        "}": []
    };
    const pair: { [open: string]: string } = {
        "(": ")",
        "{": "}"
    };
    const openingFor: { [close: string]: string } = {
        ")": "(",
        "}": "{"
    };

    const step = (token: IRslToken): void => {
        if (token.kind !== "symbol") {
            return;
        }

        const close = pair[token.raw];

        if (close) {
            stacks[close].push(token);
            return;
        }

        if (!stacks[token.raw]) {
            return;
        }

        const opening = stacks[token.raw].pop();

        if (!opening) {
            result.push(createTokenDiagnostic(
                token,
                DiagnosticSeverity.Error,
                `Лишняя закрывающая скобка ${token.raw}`,
                "extra-closing-bracket",
                false,
                {
                    start: token.start,
                    end: token.end
                }
            ));
        }
    };

    /* Незакрытые скобки видны только после последнего токена файла. */
    const finish = (): void => {
        Object.keys(stacks).forEach(close => {
            stacks[close].forEach(opening => {
                result.push(createTokenDiagnostic(
                    opening,
                    DiagnosticSeverity.Error,
                    `Для скобки ${openingFor[close]} не найдена закрывающая ` +
                        close,
                    "missing-closing-bracket"
                ));
            });
        });
    };

    return { step, finish };
}

/**
 * Проверка блоков порциями.
 *
 * Стек открытых блоков, признак начала предложения и текущая строка живут в
 * замыкании и переживают паузу: обход, разорванный на порции, видит то же, что
 * видел бы целиком. Прежде он шёл одним куском — на крупном файле до 12 мс.
 */
export function createEndScanner(
    module: IIndexedModule,
    result: Diagnostic[]
): { step(token: IRslToken): void; finish(): void } {
    const stack: IBlockEntry[] = [];
    const onErrorOwners = new Set<string>();
    const unitEndStarts = new Set(
        module.syntax.root.tokens
            .filter(token =>
                token.kind === "identifier" &&
                normalizeIdentifier(token.value) === END_KEYWORD
            )
            .map(token => token.start)
    );
    let canStartBlock = true;
    let currentLine = -1;
    /* END единицы документа заканчивает обход: дальше проверять нечего. */
    let stopped = false;
    /* Тело блока начинается за скобкой заголовка: см. blockHeader. */
    const header = new RslBlockHeaderTracker();

    const step = (token: IRslToken): void => {
        if (stopped) {
            return;
        }

        if (token.line !== currentLine) {
            currentLine = token.line;
            canStartBlock = true;
            header.newLine();
        }

        if (token.kind !== "identifier") {
            if (token.kind === "symbol") {
                if (header.symbol(token.raw)) {
                    canStartBlock = true;
                    return;
                }
            } else {
                header.other();
            }

            if (token.kind === "symbol" && token.raw === ";") {
                canStartBlock = true;
            } else {
                canStartBlock = false;
            }
            return;
        }

        if (header.inside) {
            /* Слово внутри условия предложения не начинает. */
            canStartBlock = false;
            return;
        }

        header.word();
        const word = normalizeIdentifier(token.value);

        if (word === END_KEYWORD) {
            if (unitEndStarts.has(token.start)) {
                stopped = true;
                return;
            }

            if (stack.length === 0) {
                result.push(createTokenDiagnostic(
                    token,
                    DiagnosticSeverity.Error,
                    "Лишний END: нет открытого блока",
                    "extra-end",
                    false,
                    {
                        start: token.start,
                        end: token.end
                    }
                ));
            } else {
                stack.pop();
            }

            canStartBlock = true;
            return;
        }

        if (canStartBlock && (word === "elif" || word === "else")) {
            const currentIf = stack.length > 0
                ? stack[stack.length - 1]
                : undefined;

            if (!currentIf || currentIf.keyword !== "if") {
                result.push(createTokenDiagnostic(
                    token,
                    DiagnosticSeverity.Error,
                    `${word.toUpperCase()} используется без соответствующего IF`,
                    "branch-without-if"
                ));
            } else if (word === "else") {
                if (currentIf.hasElse) {
                    result.push(createTokenDiagnostic(
                        token,
                        DiagnosticSeverity.Error,
                        "Повторный ELSE в одном блоке IF",
                        "duplicate-else",
                        false,
                        {
                            start: token.start,
                            end: token.end
                        }
                    ));
                } else {
                    currentIf.hasElse = true;
                }
            } else if (currentIf.hasElse) {
                result.push(createTokenDiagnostic(
                    token,
                    DiagnosticSeverity.Error,
                    "ELIF не может располагаться после ELSE",
                    "elif-after-else"
                ));
            }

            if (word === "elif") {
                header.open();
            }

            /*
             * За ветвью начинается предложение, и открытый в нём блок обязан
             * считаться. `else if (…)` в одной строке — обычное написание:
             *
             *     if (a)
             *         …
             *     else if (b)
             *         …
             *     else …
             *     end;
             *     end;
             *
             * Внутренний IF здесь свой, и END у него свой. Пока слово после
             * ELSE предложения не начинало, этот IF не считался: второй ELSE
             * приписывался внешнему блоку («Повторный ELSE в одном блоке
             * IF»), а последний END оказывался лишним. На настоящем файле
             * поставки из-за этого разъезжались границы всего класса.
             */
            canStartBlock = true;
            return;
        }

        /* ONERROR открывает обработчик до END родительского MACRO или EOF. */
        if (canStartBlock && word === "onerror") {
            const owner = stack.length > 0
                ? stack[stack.length - 1]
                : undefined;

            if (
                owner &&
                owner.keyword !== "macro" &&
                owner.keyword !== "class"
            ) {
                result.push(createTokenDiagnostic(
                    token,
                    DiagnosticSeverity.Error,
                    "ONERROR допустим только на уровне файла, MACRO или CLASS",
                    "invalid-onerror-context"
                ));
            } else {
                const ownerKey = owner
                    ? `${owner.keyword}:${owner.token.start}`
                    : "unit";

                if (onErrorOwners.has(ownerKey)) {
                    result.push(createTokenDiagnostic(
                        token,
                        DiagnosticSeverity.Error,
                        "Для одной области допускается только один ONERROR",
                        "duplicate-onerror"
                    ));
                } else {
                    onErrorOwners.add(ownerKey);
                }
            }
            canStartBlock = false;
            return;
        }

        if (!canStartBlock) {
            return;
        }

        if (MODIFIERS.has(word)) {
            return;
        }

        canStartBlock = false;

        if (BLOCK_START.has(word)) {
            if (RSL_HEADER_BLOCK_KEYWORDS.has(word)) {
                header.open();
            } else if (RSL_DECLARATION_HEADER_KEYWORDS.has(word)) {
                header.openDeclaration();
            }

            stack.push({
                keyword: word,
                token,
                hasElse: false
            });
        }
    };

    /* Незакрытые блоки видны только после последнего токена файла. */
    const finish = (): void => {
        stack.reverse().forEach(block => {
            result.push(createTokenDiagnostic(
                block.token,
                DiagnosticSeverity.Error,
                `Для блока ${block.keyword.toUpperCase()} не найден ` +
                    "закрывающий END",
                "missing-end"
            ));
        });
    };

    return { step, finish };
}
