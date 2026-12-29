/**
 * Общий лексер RSL.
 *
 * Он не пытается полностью разобрать грамматику языка. Его задача — один раз
 * одинаково отделить код от строк, комментариев и квадратных SQL/текстовых
 * блоков. Эти токены затем используют parser, formatter, folding, diagnostics
 * и навигация.
 */

export type RslSquareKind = "output" | "sql";

export type RslTokenKind =
    | "identifier"
    | "number"
    | "string"
    | "comment"
    | "square"
    | "symbol"
    | "whitespace"
    | "newline"
    | "bom";

export interface IRslToken {
    kind: RslTokenKind;
    raw: string;
    value: string;
    start: number;
    end: number;
    line: number;
    character: number;
    endLine: number;
    endCharacter: number;
    squareKind?: RslSquareKind;
}

export interface IRslLexOptions {
    /** Не сохранять пробелы, переводы строк и BOM для фоновых модулей. */
    includeTrivia?: boolean;
}

export interface IRslLexResult {
    tokens: IRslToken[];
    eol: "\r\n" | "\n" | "\r";
    hasFinalEol: boolean;
    hasBom: boolean;
    lineStarts: number[];
}

const COMPOUND_SYMBOLS = new Set(["==", "!=", "<=", ">="]);

interface IPosition {
    index: number;
    line: number;
    character: number;
}

export function lexRsl(
    source: string,
    options?: IRslLexOptions
): IRslLexResult {
    const text = source || "";
    const includeTrivia = options?.includeTrivia !== false;
    const tokens: IRslToken[] = [];
    const lineStarts: number[] = [0];
    const position: IPosition = {
        index: 0,
        line: 0,
        character: 0
    };

    /*
     * Учёт круглых скобок за тот же проход: закрывает ли `)` условие,
     * известно по стеку, а не поиском назад.
     */
    const parens = {
        conditions: [] as boolean[],
        lastWord: "",
        lastCloseIsCondition: false
    };

    /* Память о том, что конца предложения дальше уже нет. */
    const squares: ISquareScanState = {
        noTerminatorAfter: Number.POSITIVE_INFINITY
    };

    const eol = detectEol(text);
    const hasFinalEol = /(?:\r\n|\n|\r)$/.test(text);
    const hasBom = text.charCodeAt(0) === 0xFEFF;

    if (hasBom) {
        if (includeTrivia) {
            pushToken(tokens, text, position, "bom", 1, lineStarts);
        } else {
            advanceWithLine(text, position, lineStarts);
        }
    }

    while (position.index < text.length) {
        const current = text.charAt(position.index);

        if (current === "\r" || current === "\n") {
            const start = snapshot(position);
            advanceWithLine(text, position, lineStarts);
            if (includeTrivia) {
                pushSnapshotToken(tokens, text, "newline", start, position);
            }
            continue;
        }

        if (current === " " || current === "\t") {
            const start = position.index;

            while (
                position.index < text.length &&
                (
                    text.charAt(position.index) === " " ||
                    text.charAt(position.index) === "\t"
                )
            ) {
                position.index++;
                position.character++;
            }

            if (includeTrivia) {
                pushExistingToken(tokens, text, "whitespace", start, position);
            }
            continue;
        }

        if (startsWithAt(text, "//", position.index)) {
            const start = snapshot(position);
            advanceCharacter(position, "/");
            advanceCharacter(position, "/");

            while (
                position.index < text.length &&
                text.charAt(position.index) !== "\r" &&
                text.charAt(position.index) !== "\n"
            ) {
                position.index++;
                position.character++;
            }

            pushSnapshotToken(tokens, text, "comment", start, position);
            continue;
        }

        if (startsWithAt(text, "/*", position.index)) {
            const start = snapshot(position);
            let commentDepth = 0;

            while (position.index < text.length) {
                if (startsWithAt(text, "/*", position.index)) {
                    commentDepth++;
                    advanceCharacter(position, "/");
                    advanceCharacter(position, "*");
                    continue;
                }

                if (startsWithAt(text, "*/", position.index)) {
                    commentDepth--;
                    advanceCharacter(position, "*");
                    advanceCharacter(position, "/");

                    if (commentDepth === 0) {
                        break;
                    }

                    continue;
                }

                advanceWithLine(text, position, lineStarts);
            }

            pushSnapshotToken(tokens, text, "comment", start, position);
            continue;
        }

        if (current === "[") {
            /*
             * В RSL квадратные скобки используются и для SQL/текстовых
             * capture-блоков, и для индексирования массивов.
             *
             * После выражения на той же строке это индекс:
             *     accounts[i]
             *     BlockSum [BlockSum.Size]
             *
             * В остальных случаях сохраняем защищённый square-токен, чтобы
             * SQL внутри [ ... ] не участвовал в разборе RSL.
             */
            if (isArrayIndexStart(
                tokens,
                position,
                parens.lastCloseIsCondition
            )) {
                pushToken(tokens, text, position, "symbol", 1, lineStarts);
            } else {
                const start = snapshot(position);
                const simpleEnd = findSimpleSquareEnd(
                    text,
                    start.index,
                    squares
                );
                const preliminaryKind = classifySquareBlock(
                    text,
                    start.index,
                    simpleEnd
                );

                if (preliminaryKind === "output") {
                    advanceTo(text, position, simpleEnd, lineStarts);
                } else {
                    skipSquareBlock(text, position, lineStarts);
                }

                pushSnapshotToken(tokens, text, "square", start, position);
                tokens[tokens.length - 1].squareKind = preliminaryKind;
                parens.lastWord = "";
            }

            continue;
        }

        if (current === "\"" || current === "'") {
            const start = snapshot(position);
            skipRslString(text, position, current, lineStarts);
            pushSnapshotToken(tokens, text, "string", start, position);
            parens.lastWord = "";
            continue;
        }

        /*
         * SPNAME — самостоятельный идентификатор RSL. Фигурные скобки
         * являются частью имени, а внутри допустимы любые символы:
         *
         *     {oper}
         *     {34-23-O}
         *
         * Незакрытую конструкцию оставляем обычными symbol-токенами, чтобы
         * существующая диагностика скобок показала точную ошибку.
         */
        if (current === "{") {
            const close = text.indexOf("}", position.index + 1);

            if (close >= 0) {
                const start = snapshot(position);
                advanceTo(text, position, close + 1, lineStarts);
                pushSnapshotToken(
                    tokens,
                    text,
                    "identifier",
                    start,
                    position
                );
                parens.lastWord = "";
                continue;
            }
        }

        if (isIdentifierStart(current)) {
            const start = snapshot(position);

            while (
                position.index < text.length &&
                isIdentifierPart(text.charAt(position.index))
            ) {
                position.index++;
                position.character++;
            }

            pushSnapshotToken(tokens, text, "identifier", start, position);
            parens.lastWord = tokens[tokens.length - 1].value;
            continue;
        }

        /*
         * Число с плавающей точкой может начинаться с точки: руководство даёт
         * «4356.234, 345., .1234» одним перечислением. Раньше `.1234`
         * распадалось на оператор доступа и целое число.
         *
         * Точка начинает число только там, где обращения к члену быть не
         * может: `rs.0` — не литерал, а `= .5` — литерал.
         */
        if (
            isDigit(current) ||
            (current === "." &&
                isDigit(text.charAt(position.index + 1)) &&
                !endsValueExpression(tokens))
        ) {
            const start = snapshot(position);

            while (
                position.index < text.length &&
                isNumberPart(text.charAt(position.index))
            ) {
                position.index++;
                position.character++;
            }

            consumeExponentSign(text, position);
            pushSnapshotToken(tokens, text, "number", start, position);
            parens.lastWord = "";
            continue;
        }

        /*
         * Денежная константа ($146, $1.46) и шестнадцатеричная ($F2) —
         * тот же RslTokenKind "number", отличается только raw (сохраняет
         * префикс $/#). Ведущий "-" перед "$" — отдельный унарный
         * оператор, а не часть литерала, поэтому здесь не участвует.
         * "$" без единой цифры лексируется как токен из одного символа —
         * это тоже "number" (см. invalid-money-constant в diagnostics.ts).
         */
        if (current === "$" || current === "#") {
            const start = snapshot(position);
            advanceCharacter(position, current);

            while (
                position.index < text.length &&
                isNumberPart(text.charAt(position.index))
            ) {
                position.index++;
                position.character++;
            }

            pushSnapshotToken(tokens, text, "number", start, position);
            parens.lastWord = "";
            continue;
        }

        const compound = text.substring(position.index, position.index + 2);

        if (COMPOUND_SYMBOLS.has(compound)) {
            pushToken(tokens, text, position, "symbol", 2, lineStarts);
            continue;
        }

        /*
         * Круглые скобки считаются на ходу: по стеку сразу известно, закрывает
         * ли `)` условие. Прежде для каждой пары `)[` шёл поиск назад до
         * парной `(`, и на вложенном выражении лексер становился
         * квадратичным — 107 мс на 20 КБ против 4 мс.
         */
        if (current === "(") {
            parens.conditions.push(isConditionKeyword(parens.lastWord));
        } else if (current === ")") {
            parens.lastCloseIsCondition = parens.conditions.pop() === true;
        }

        parens.lastWord = "";
        pushToken(tokens, text, position, "symbol", 1, lineStarts);
    }

    return {
        tokens,
        eol,
        hasFinalEol,
        hasBom,
        lineStarts
    };
}

export function significantTokens(
    tokens: readonly IRslToken[]
): IRslToken[] {
    return tokens.filter(isSignificantToken);
}

/*
 * Кэш отфильтрованного потока привязан к самому массиву токенов, а не к uri
 * и версии: каждый lex (в том числе incremental relex, см. incrementalLex.ts)
 * возвращает новый массив, поэтому устаревший результат отдать невозможно, а
 * освобождение памяти берёт на себя GC вместе с самим lex.
 */
const significantTokensCache = new WeakMap<readonly IRslToken[], IRslToken[]>();

/**
 * То же, что significantTokens(), но один раз на версию token stream.
 *
 * Интерактивные обработчики (Completion на каждый символ) вызывались с одним
 * и тем же массивом токенов и каждый раз заново фильтровали и аллоцировали
 * весь файл: на 300КБ/156k токенов это около 2.4 мс на запрос — линейная
 * работа перед бинарными поисками, ради которых её и делали.
 */
export function cachedSignificantTokens(
    tokens: readonly IRslToken[]
): IRslToken[] {
    const cached = significantTokensCache.get(tokens);

    if (cached) {
        return cached;
    }

    const filtered = significantTokens(tokens);
    significantTokensCache.set(tokens, filtered);
    return filtered;
}

/**
 * Фильтр значимых токенов, который можно прервать.
 *
 * Нужен фоновым расчётам: сам фильтр линейный и на файле 700 КБ обходится в
 * 5 мс непрерывной работы, а порция фоновой работы не должна занимать поток
 * дольше восьми. Готовый список кладётся в тот же кэш, поэтому обычный
 * cachedSignificantTokens после этого ничего не считает.
 */
export function createSignificantTokenFilter(
    tokens: IRslToken[]
): { step(token: IRslToken): void; finish(): IRslToken[] } {
    const filtered: IRslToken[] = [];

    return {
        step: token => {
            if (isSignificantToken(token)) {
                filtered.push(token);
            }
        },
        finish: () => {
            const known = significantTokensCache.get(tokens);

            if (known) {
                return known;
            }

            significantTokensCache.set(tokens, filtered);

            return filtered;
        }
    };
}

/** Один и тот же критерий значимости для обоих способов фильтрации. */
function isSignificantToken(token: IRslToken): boolean {
    return token.kind !== "square" && !isTriviaToken(token);
}

/** Следующий токен кода; -1 — его нет. */
export function nextCodeTokenIndex(
    tokens: readonly IRslToken[],
    index: number
): number {
    for (let at = index + 1; at < tokens.length; at++) {
        if (!isTriviaToken(tokens[at])) {
            return at;
        }
    }

    return -1;
}

/** Предыдущий токен кода; -1 — его нет. */
export function previousCodeTokenIndex(
    tokens: readonly IRslToken[],
    index: number
): number {
    for (let at = index - 1; at >= 0; at--) {
        if (!isTriviaToken(tokens[at])) {
            return at;
        }
    }

    return -1;
}

/** Пробел, перевод строки, комментарий или BOM: кода здесь нет. */
export function isTriviaToken(token: IRslToken): boolean {
    return token.kind === "newline" || isInlineTriviaToken(token);
}

/**
 * То же, но перевод строки — граница.
 *
 * Обращение через точку не переживает конец строки: недописанное `obj.`
 * иначе забирало бы следующее слово, хоть END, как имя члена.
 */
export function isInlineTriviaToken(token: IRslToken): boolean {
    return token.kind === "whitespace" ||
        token.kind === "comment" ||
        token.kind === "bom";
}

/** Знак с таким написанием: скобка, запятая, точка. */
export function isSymbolToken(
    token: IRslToken | undefined,
    raw: string
): boolean {
    return token !== undefined && token.kind === "symbol" && token.raw === raw;
}

/**
 * `document.status`: имя стоит после точки, то есть это член объекта, а не имя
 * области. Ждёт поток без пробелов и комментариев.
 */
export function isAfterDot(
    tokens: readonly IRslToken[],
    index: number
): boolean {
    return isSymbolToken(tokens[index - 1], ".");
}

/** Токены, участвующие в разборе: одни на полный и на частичный. */
export function syntaxTokens(tokens: readonly IRslToken[]): IRslToken[] {
    return tokens.filter(token => !isTriviaToken(token));
}

export function codeTokens(tokens: IRslToken[]): IRslToken[] {
    return tokens.filter(token =>
        token.kind === "identifier" ||
        token.kind === "number" ||
        token.kind === "symbol"
    );
}

/**
 * Номер токена под смещением, или -1.
 *
 * Тот же поиск, что и у tokenAtOffset, но отдаёт номер: соседей токена ищут
 * почти все, кто его нашёл, и без номера приходится искать второй раз.
 *
 * Бинарный, а не перебором. Перебор по всему потоку стоил своего на каждый
 * интерактивный запрос: подсветка вхождений, иерархия вызовов и переход по
 * блоку искали токен под курсором проходом по всем токенам файла, а их в
 * крупном модуле проекта до 175 тысяч.
 */
export function tokenIndexAtOffset(
    tokens: readonly IRslToken[],
    offset: number,
    includeRightBoundary: boolean = true
): number {
    let left = 0;
    let right = tokens.length - 1;
    let candidate = -1;

    while (left <= right) {
        const middle = (left + right) >>> 1;

        if (tokens[middle].start <= offset) {
            candidate = middle;
            left = middle + 1;
        } else {
            right = middle - 1;
        }
    }

    if (candidate < 0) {
        return -1;
    }

    const token = tokens[candidate];

    if (
        includeRightBoundary &&
        token.kind === "symbol" &&
        token.start === offset &&
        candidate > 0 &&
        tokens[candidate - 1].end === offset &&
        (
            tokens[candidate - 1].kind === "identifier" ||
            tokens[candidate - 1].kind === "number" ||
            tokens[candidate - 1].kind === "string"
        )
    ) {
        return candidate - 1;
    }

    const inside = includeRightBoundary
        ? offset <= token.end
        : offset < token.end;

    return inside ? candidate : -1;
}

/**
 * Первый токен, начинающийся не раньше смещения.
 *
 * Нижняя граница: ею начинают обход участка текста, не проходя поток с начала.
 */
export function lowerBoundTokenIndex(
    tokens: readonly IRslToken[],
    start: number
): number {
    let low = 0;
    let high = tokens.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (tokens[middle].start < start) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}

/** Номер токена, начинающегося ровно в этом смещении; -1 — такого нет. */
export function tokenIndexStartingAt(
    tokens: readonly IRslToken[],
    start: number
): number {
    const at = lowerBoundTokenIndex(tokens, start);

    return tokens[at]?.start === start ? at : -1;
}

export function tokenAtOffset(
    tokens: IRslToken[],
    offset: number,
    includeRightBoundary: boolean = true
): IRslToken | undefined {
    const at = tokenIndexAtOffset(tokens, offset, includeRightBoundary);

    return at < 0 ? undefined : tokens[at];
}

export function isFullLineComment(
    source: string,
    token: IRslToken
): boolean {
    if (token.kind !== "comment" || !token.raw.startsWith("//")) {
        return false;
    }

    const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
    const prefix = source.substring(lineStart, token.start)
        .replace(/\r/g, "");

    return /^[ \t]*$/.test(prefix);
}

/**
 * Парная закрывающая скобка для «(» в openIndex; пары нет — -1.
 *
 * Скобки в строках и комментариях не считаются: это не символы. Прежде
 * пять копий этой функции по-разному отвечали на незакрытую скобку, и
 * одна возвращала саму открывающую — заголовок `class (База` при наборе
 * давал класс с именем базы.
 */
export function matchingParenIndex(
    tokens: readonly IRslToken[],
    openIndex: number
): number {
    let depth = 0;

    for (let index = openIndex; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            depth++;
        } else if (token.raw === ")" && --depth === 0) {
            return index;
        }
    }

    return -1;
}

export function normalizeIdentifier(value: string): string {
    return (value || "").toLowerCase();
}

/** Код буквы в нижнем регистре: А-Я и Ё — тот же сдвиг, что в normalizeIdentifier. */
export function foldIdentifierCode(code: number): number {
    if (code >= 65 && code <= 90) {
        return code + 32;
    }

    if (code >= 0x0410 && code <= 0x042f) {
        return code + 32;
    }

    return code === 0x0401 ? 0x0451 : code;
}

/**
 * Имя после оператора передачи по ссылке `@` ссылается на тот же символ,
 * что и обычный идентификатор без `@`.
 */
export function normalizeReferenceIdentifier(value: string): string {
    return normalizeIdentifier(value).replace(/^@/, "");
}

export function isIdentifierStart(value: string): boolean {
    if (!value) {
        return false;
    }

    const code = value.charCodeAt(0);
    return code === 95 || // _
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 0x0410 && code <= 0x044F) ||
        code === 0x0401 ||
        code === 0x0451;
}

export function isIdentifierPart(value: string): boolean {
    return isIdentifierStart(value) || isDigit(value);
}

function isDigit(value: string): boolean {
    if (!value) {
        return false;
    }

    const code = value.charCodeAt(0);
    return code >= 48 && code <= 57;
}

/**
 * Знак и цифры показателя степени: хвост `-23` у `1231.2341e-23`.
 *
 * Сам `e` забирает isNumberPart вместе с буквами, а знак — нет, и число
 * распадалось на три токена. Продолжение берётся только после `e`/`E`, иначе
 * `count-1` стало бы одним числом.
 */
function consumeExponentSign(text: string, position: IPosition): void {
    const previous = text.charAt(position.index - 1);

    if (previous !== "e" && previous !== "E") {
        return;
    }

    const sign = text.charAt(position.index);

    if (
        (sign !== "+" && sign !== "-") ||
        !isDigit(text.charAt(position.index + 1))
    ) {
        return;
    }

    position.index++;
    position.character++;

    while (
        position.index < text.length &&
        isDigit(text.charAt(position.index))
    ) {
        position.index++;
        position.character++;
    }
}

/**
 * Перед точкой стоит значение, у которого можно взять член.
 *
 * Отличает `rs.0` от литерала `.5`: в первом случае точка — оператор доступа,
 * и числом её начинать нельзя.
 */
function endsValueExpression(tokens: readonly IRslToken[]): boolean {
    const previous = tokens[tokens.length - 1];

    if (!previous) {
        return false;
    }

    return previous.kind === "identifier" ||
        previous.kind === "number" ||
        previous.kind === "string" ||
        previous.kind === "square" ||
        (previous.kind === "symbol" &&
            (previous.raw === ")" || previous.raw === "]"));
}

function isNumberPart(value: string): boolean {
    if (!value) {
        return false;
    }

    const code = value.charCodeAt(0);
    return isDigit(value) ||
        code === 46 || // .
        code === 95 || // _
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122);
}

function detectEol(text: string): "\r\n" | "\n" | "\r" {
    const crlf = text.indexOf("\r\n");
    const lf = text.indexOf("\n");
    const cr = text.indexOf("\r");

    if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
        return "\r\n";
    }

    if (lf >= 0) {
        return "\n";
    }

    if (cr >= 0) {
        return "\r";
    }

    return "\n";
}

const SQL_SQUARE_START = new Set([
    "select", "insert", "update", "delete", "merge", "with",
    "declare", "begin", "create", "alter", "drop", "truncate",
    "grant", "revoke", "commit", "rollback", "call"
]);

/** Определяет, является самостоятельный [ ... ] SQL-блоком или формой вывода. */
export function classifySquareBlock(
    source: string,
    start: number,
    end: number
): RslSquareKind {
    const raw = source.substring(start, end);
    const bodyStart = raw.charAt(0) === "[" ? 1 : 0;
    const bodyEnd = raw.endsWith("]") ? raw.length - 1 : raw.length;
    const body = raw.substring(bodyStart, bodyEnd);

    let next = end;
    while (next < source.length && /\s/.test(source.charAt(next))) {
        next++;
    }

    /*
     * Сначала смотрим на само содержимое: блок с запросом остаётся запросом и
     * тогда, когда за ним идут подстановки — `[select …] (Account, Summa:l);`.
     * Прежде такой блок считался формой только потому, что за ним стоит `(`.
     */
    const significant = body
        .replace(/^\s*(?:(?:--|\/\/)\s*[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)*/g, "")
        .trimStart();
    const word = significant.match(/^([A-Za-zА-Яа-яЁё_][\wА-Яа-яЁё]*)/);

    if (word && SQL_SQUARE_START.has(word[1].toLowerCase())) {
        return "sql";
    }

    /* Всё остальное — текст: форма вывода с подстановками или просто текст. */
    return "output";
}

function isArrayIndexStart(
    tokens: IRslToken[],
    position: IPosition,
    lastCloseIsCondition: boolean
): boolean {
    for (let index = tokens.length - 1; index >= 0; index--) {
        const token = tokens[index];

        if (token.kind === "whitespace" || token.kind === "bom") {
            continue;
        }

        /* Индекс не начинается после перевода строки или комментария. */
        if (
            token.kind === "newline" ||
            token.kind === "comment" ||
            token.endLine !== position.line
        ) {
            return false;
        }

        if (
            token.kind === "identifier" ||
            token.kind === "number" ||
            token.kind === "string"
        ) {
            /*
             * Индексируют переменную, а не служебное слово: в
             * `else [<n_d>0</n_d>];` скобки открывают текстовый блок.
             */
            return token.kind !== "identifier" ||
                !STATEMENT_BEFORE_BLOCK.has(normalizeIdentifier(token.value));
        }

        /*
         * Закрывающая скобка условия индексом не начинается: в
         * `if ( ll.isdop ) [<n_d>1</n_d>];` квадратные скобки — текстовый
         * блок, а не обращение к элементу массива.
         */
        return token.kind === "symbol" &&
            (token.raw === "]" ||
                (token.raw === ")" && !lastCloseIsCondition));
    }

    return false;
}

/* Служебные слова, после которых квадратная скобка открывает текст. */
const STATEMENT_BEFORE_BLOCK = new Set([
    "else", "then", "do", "begin", "end", "return", "import"
]);

/**
 * Слово условия перед круглой скобкой.
 *
 * Нижний регистр берётся здесь, а не на каждом идентификаторе: приведение
 * строки стоит одну аллокацию, и на файле в сотню килобайт таких
 * аллокаций были десятки тысяч.
 */
function isConditionKeyword(word: string): boolean {
    return word.length >= 2 && word.length <= 6 &&
        CONDITION_KEYWORDS.has(word.toLowerCase());
}

/*
 * Ветвь пишется ELIF, а не ELSEIF: см. BRANCH_KEYWORDS.
 *
 * Без него `elif (bal == "1202") [O.Cells(#####).Value = #](irow, 9, …)`
 * читался как индексирование: скобка условия закрылась, слово условием не
 * считалось, и `[` за ней принималась за индекс массива. Форма вывода
 * разбиралась как код — «Идентификатор O не определён» сто раз на файл.
 */
const CONDITION_KEYWORDS = new Set([
    "if", "elif", "elseif", "while", "for", "with", "until"
]);

/**
 * Конец текстового блока `[ … ]` — один просмотр вперёд.
 *
 * Блок кончается парной скобкой: внутренние `[ ]` считаются, потому что в
 * экранной форме ими помечают поля — `│27.1 Договор  [#]`. Содержимое кавычек
 * пропускается: `select '[^[[:digit:]]]*' from dual` скобки не открывает.
 *
 * Если скобки не сошлись — в тексте формы попадается одиночная, — просмотр
 * заканчивается на скобке, за которой идёт конец предложения или список
 * подстановок. Без этой границы поиск парной скобки уходил до конца файла, и
 * лексирование файла с такими блоками замедлялось в разы.
 */
function findSimpleSquareEnd(
    source: string,
    start: number,
    state: ISquareScanState
): number {
    const first = source.indexOf("]", start + 1);

    if (first < 0) {
        return source.length;
    }

    /*
     * Дальше этой границы конца предложения уже не встречалось: повторно
     * доходить до конца файла для каждого следующего блока незачем.
     */
    if (start >= state.noTerminatorAfter) {
        return first + 1;
    }

    let depth = 0;

    for (let index = start; index < source.length; index++) {
        const character = source.charAt(index);

        if (character === "\"" || character === "'") {
            index = findQuoteEnd(source, index, character);
            continue;
        }

        if (character === "[") {
            depth++;
            continue;
        }

        if (character !== "]") {
            continue;
        }

        depth--;

        if (depth === 0 || endsStatementAt(source, index + 1)) {
            return index + 1;
        }
    }

    state.noTerminatorAfter = start;

    return first + 1;
}

interface ISquareScanState {
    noTerminatorAfter: number;
}

/** За скобкой идёт `;` или список подстановок — предложение закончилось. */
function endsStatementAt(source: string, from: number): boolean {
    let index = from;

    while (index < source.length && /\s/.test(source.charAt(index))) {
        index++;
    }

    const character = source.charAt(index);

    return character === ";" || character === "(";
}

/** Индекс закрывающей кавычки; при её отсутствии — конец текста. */
function findQuoteEnd(source: string, start: number, quote: string): number {
    for (let index = start + 1; index < source.length; index++) {
        if (
            source.charAt(index) === quote &&
            !isEscapedByBackslashes(source, index)
        ) {
            return index;
        }
    }

    return source.length;
}

function advanceTo(
    source: string,
    position: IPosition,
    end: number,
    lineStarts: number[]
): void {
    while (position.index < end && position.index < source.length) {
        advanceWithLine(source, position, lineStarts);
    }
}

function skipRslString(
    source: string,
    position: IPosition,
    quote: string,
    lineStarts: number[]
): void {
    advanceCharacter(position, quote);

    while (position.index < source.length) {
        const current = source.charAt(position.index);

        if (
            current === quote &&
            !isEscapedByBackslashes(source, position.index)
        ) {
            advanceCharacter(position, current);
            return;
        }

        advanceWithLine(source, position, lineStarts);
    }
}

function skipSqlString(
    source: string,
    position: IPosition,
    quote: string,
    lineStarts: number[]
): void {
    advanceCharacter(position, quote);

    while (position.index < source.length) {
        const current = source.charAt(position.index);

        if (current !== quote) {
            advanceWithLine(source, position, lineStarts);
            continue;
        }

        if (source.charAt(position.index + 1) === quote) {
            advanceCharacter(position, quote);
            advanceCharacter(position, quote);
            continue;
        }

        advanceCharacter(position, quote);
        return;
    }
}

function skipSquareBlock(
    source: string,
    position: IPosition,
    lineStarts: number[]
): void {
    let depth = 1;
    advanceCharacter(position, "[");

    while (position.index < source.length && depth > 0) {
        if (startsWithAt(source, "--", position.index) ||
            startsWithAt(source, "//", position.index)) {
            advanceCharacter(position, source.charAt(position.index));
            advanceCharacter(position, source.charAt(position.index));

            while (
                position.index < source.length &&
                source.charAt(position.index) !== "\r" &&
                source.charAt(position.index) !== "\n"
            ) {
                advanceCharacter(position, source.charAt(position.index));
            }

            continue;
        }

        if (startsWithAt(source, "/*", position.index)) {
            advanceCharacter(position, "/");
            advanceCharacter(position, "*");

            while (position.index < source.length) {
                if (startsWithAt(source, "*/", position.index)) {
                    advanceCharacter(position, "*");
                    advanceCharacter(position, "/");
                    break;
                }

                advanceWithLine(source, position, lineStarts);
            }

            continue;
        }

        const current = source.charAt(position.index);

        if (current === "\"" || current === "'") {
            skipSqlString(source, position, current, lineStarts);
            continue;
        }

        if (current === "[") {
            depth++;
            advanceCharacter(position, current);
            continue;
        }

        if (current === "]") {
            depth--;
            advanceCharacter(position, current);
            continue;
        }

        advanceWithLine(source, position, lineStarts);
    }
}

function isEscapedByBackslashes(source: string, index: number): boolean {
    let count = 0;
    let position = index - 1;

    while (position >= 0 && source.charAt(position) === "\\") {
        count++;
        position--;
    }

    return count % 2 === 1;
}

function startsWithAt(
    source: string,
    value: string,
    index: number
): boolean {
    return source.startsWith(value, index);
}

function snapshot(position: IPosition): IPosition {
    return {
        index: position.index,
        line: position.line,
        character: position.character
    };
}

function pushToken(
    tokens: IRslToken[],
    source: string,
    position: IPosition,
    kind: RslTokenKind,
    length: number,
    lineStarts: number[]
): void {
    const start = snapshot(position);

    for (let index = 0; index < length; index++) {
        advanceWithLine(source, position, lineStarts);
    }

    pushSnapshotToken(tokens, source, kind, start, position);
}

function pushExistingToken(
    tokens: IRslToken[],
    source: string,
    kind: RslTokenKind,
    startIndex: number,
    position: IPosition
): void {
    const raw = source.substring(startIndex, position.index);
    tokens.push({
        kind,
        raw,
        value: raw,
        start: startIndex,
        end: position.index,
        line: position.line,
        character: position.character - raw.length,
        endLine: position.line,
        endCharacter: position.character
    });
}

function pushSnapshotToken(
    tokens: IRslToken[],
    source: string,
    kind: RslTokenKind,
    start: IPosition,
    end: IPosition
): void {
    const raw = source.substring(start.index, end.index);
    tokens.push({
        kind,
        raw,
        value: kind === "string" ? decodeRslString(raw) : raw,
        start: start.index,
        end: end.index,
        line: start.line,
        character: start.character,
        endLine: end.line,
        endCharacter: end.character
    });
}

function advanceWithLine(
    source: string,
    position: IPosition,
    lineStarts: number[]
): void {
    const current = source.charAt(position.index);

    if (current === "\r") {
        if (source.charAt(position.index + 1) === "\n") {
            position.index += 2;
        } else {
            position.index++;
        }

        position.line++;
        position.character = 0;
        lineStarts.push(position.index);
        return;
    }

    if (current === "\n") {
        position.index++;
        position.line++;
        position.character = 0;
        lineStarts.push(position.index);
        return;
    }

    advanceCharacter(position, current);
}

function advanceCharacter(position: IPosition, _value: string): void {
    position.index++;
    position.character++;
}

function decodeRslString(raw: string): string {
    if (raw.length < 2) {
        return raw;
    }

    const quote = raw.charAt(0);
    const end = raw.charAt(raw.length - 1) === quote
        ? raw.length - 1
        : raw.length;
    const body = raw.substring(1, end);

    /* Большинство строк не содержит escape-последовательностей. */
    if (body.indexOf("\\") < 0) {
        return body;
    }

    let result = "";

    for (let index = 0; index < body.length; index++) {
        const current = body.charAt(index);

        if (current !== "\\" || index + 1 >= body.length) {
            result += current;
            continue;
        }

        const escaped = body.charAt(index + 1);

        switch (escaped) {
            case "n":
                result += "\n";
                index++;
                break;
            case "r":
                result += "\r";
                index++;
                break;
            case "t":
                result += "\t";
                index++;
                break;
            case "f":
                result += "\f";
                index++;
                break;
            case "x":
            case "X": {
                const hex = body.substring(index + 2, index + 4);

                if (/^[0-9a-f]{2}$/i.test(hex)) {
                    result += String.fromCharCode(parseInt(hex, 16));
                    index += 3;
                } else {
                    /*
                     * Для неизвестной/неполной escape-последовательности
                     * сохраняем прежнее tolerant-поведение: экранирующий
                     * слеш удаляется, следующий символ остаётся.
                     */
                    result += escaped;
                    index++;
                }
                break;
            }
            default:
                result += escaped;
                index++;
                break;
        }
    }

    return result;
}
