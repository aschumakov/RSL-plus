/*
 * Объявления файла: быстрый проход для закрытых и по дереву для открытых.
 *
 * Быстрый проход extractCompactDeclarations читает токены и не строит дерева:
 * им живут индекс и подключённые модули. Меняется состав записи — поднимите
 * версии кэшей compactModuleCache и catalogStore.
 */

import { cutBefore } from "../core/accountNumbers";
import {
    isRslImportWord,
    startsRslImportDirective
} from "../language/importDirective";
import { CompletionItemKind } from "vscode-languageserver";
import {
    RSL_HEADER_BLOCK_KEYWORDS,
    RslBlockHeaderTracker
} from "../language/blockHeader";

import {
    BLOCK_START_KEYWORDS,
    BRANCH_KEYWORDS,
    canonicalTypeName,
    DECLARATION_KEYWORDS as DECLARATION_KEYWORD_LIST,
    DECLARATION_MODIFIERS,
    numericLiteralType
} from "../language/rslLanguageReference";
import {
    decodeRslModulePath,
    moduleReferenceKey
} from "../language/moduleName";
import {
    cachedSignificantTokens,
    lexRsl,
    lowerBoundTokenIndex,
    matchingParenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import { readClassDeclarationHeader } from "../parsing/classDeclarationHeader";
import {
    getImportNamesFromSyntax,
    type IRslParseResult,
    type IRslSyntaxNode
} from "../parsing/syntaxParser";
import { mayFillCommand, mayRunSql } from "./sql/sqlNames";
import { sqlRunnerOf } from "./sql/sqlRunnerBody";
import {
    createSymbolId,
    moduleSymbolId,
    RslSymbol,
    type RslStoredSqlRunner,
    type RslSymbolVisibility,
    type SymbolId
} from "../symbols/rslSymbol";

export interface IExternalLocationRange {
    start: { line: number; character: number };
    end: { line: number; character: number };
}

export interface IRslDeclarationDescriptor {
    kind: "macro" | "class" | "variable";
    name: string;
    visibility: RslSymbolVisibility;
    isMethod?: boolean;
    isProperty?: boolean;
    isConstant?: boolean;
    /** Параметр Macro или Class, а не переменная его тела. */
    isParameter?: boolean;
    /**
     * Макрос читает свои аргументы сам: GetParm, Parmcount.
     *
     * Такому передают сколько угодно: список параметров не говорит, сколько
     * аргументов он ждёт.
     */
    readsArguments?: boolean;
    /** Как запускает SQL процедура с именем `ExecSql` и ему подобным. */
    sqlRunner?: RslStoredSqlRunner;
    parameterText?: string;
    returnType?: string;
    /**
     * Что возвращают return макроса без объявленного типа результата.
     *
     * `call:Имя` — вызов процедуры или конструктор класса, `type:Тип` —
     * переменная с написанным типом. Нужна там, где текста файла у сервера
     * нет: модуль из Import известен только по объявлениям, и вывести тип
     * результата по его return иначе нечем. См. scanRslReturnHints.
     */
    returnHints?: string[];
    /**
     * Приватный класс файла, объект которого макрос отдаёт наружу.
     *
     * Синглтон возвращает объект Private-класса: имя класса другим файлам
     * не видно, а объект и его члены — видны. Такой класс в объявления
     * файла не входит, поэтому едет здесь, вместе с макросом.
     */
    returnClass?: IRslDeclarationDescriptor;
    baseClassName?: string;
    typeName?: string;
    /**
     * Тип написан в объявлении, а не выведен из значения.
     *
     * `Var sql: String` и `Var sql = "aaa"` дают одинаковый typeName, но первое
     * — приведение к типу, а второе — Variant с текущим строковым значением.
     */
    typeIsDeclared?: boolean;
    value?: string;
    start: number;
    end: number;
    selectionStart: number;
    selectionEnd: number;
    startLine: number;
    startCharacter: number;
    endLine: number;
    endCharacter: number;
    children: IRslDeclarationDescriptor[];
}

/**
 * Объявление, которого снаружи файла не видно: private, local или вложенное
 * в Macro.
 *
 * Через Import до него не дойти, поэтому среди declarations его нет: там оно
 * стало бы ложной целью перехода и Ctrl+T. Но человек и агент спрашивают
 * «где этот макрос» и про такие имена, и без списка приходилось искать
 * их по всем файлам. Список плоский: место задают container и inside.
 */
export interface IRslHiddenDeclaration {
    kind: IRslDeclarationDescriptor["kind"];
    name: string;
    visibility: RslSymbolVisibility;
    isMethod?: boolean;
    isConstant?: boolean;
    /** Класс, членом которого объявлено имя. */
    container?: string;
    /** Macro, внутри которого стоит объявление. */
    inside?: string;
    parameterText?: string;
    returnType?: string;
    baseClassName?: string;
    /** Смещение имени и его место: строка и столбец с нуля. */
    selectionStart: number;
    startLine: number;
    startCharacter: number;
}

/** Подробности файла для ответов по индексу; модели редактора не нужны. */
export interface IRslFileDetails {
    /** Строка (с нуля) каждого имени из imports, в том же порядке. */
    importLines: number[];
    hidden: IRslHiddenDeclaration[];
}

export interface IRslDeclarationSnapshot {
    imports: string[];
    declarations: IRslDeclarationDescriptor[];
    /** Заполняется с ключом includeDetails. */
    details?: IRslFileDetails;
    /**
     * Имена файлов, на которые файл ссылается строкой в ExecMacroFile.
     *
     * Заполняет тот, кто держит поток токенов, — компактное чтение файла.
     * Сам сканер объявлений их не собирает: это не объявление.
     */
    fileReferences?: readonly string[];
    /**
     * Хэши уникальных идентификаторов файла для поиска ссылок.
     *
     * Считает их тот же, кто держит текст, — компактное чтение файла.
     * Раньше их собирал ReferenceIndex, читая тот же файл во второй раз
     * уже на основном потоке.
     */
    identifierHashes?: Uint32Array;
}

interface IBlockFrame {
    keyword: string;
    /** Имя Macro или Class: нужно и у пропущенных объявлений. */
    name?: string;
    descriptor?: IRslDeclarationDescriptor;
}

export interface ICompactDeclarationOptions {
    /** Outline видит private/local, external summary хранит только exports. */
    includePrivate?: boolean;
    /** Fast Snapshot передаёт уже готовый lexer result без второго прохода. */
    tokens?: readonly IRslToken[];
    /**
     * Включать параметры Macro как дочерние объявления. Нужно Outline, где
     * параметры видны в дереве Structure, и не нужно внешним модулям.
     *
     * Для внешнего модуля это основной объём: параметры дают вчетверо больше
     * дескрипторов, чем сами объявления, а прочитать их некому — Signature
     * Help собирает подпись из parameterText, symbol index индексирует только
     * верхний уровень, а разрешение members обходит только контейнеры
     * (getObjectChildren фильтрует по isContainer). Параметры чужого Macro
     * из другого файла и не видны.
     */
    includeCallableParameters?: boolean;
    /**
     * Включать Macro, объявленные внутри другого Macro.
     *
     * Нужно Structure открытого документа: вложенное объявление — такой же
     * кусок кода, и умалчивать о нём панель не вправе. Внешней сводке не нужно
     * и вредно: вызвать вложенный Macro из соседнего файла нельзя, а в каталоге
     * проекта его имя стало бы ложной целью для Ctrl+T и перехода.
     *
     * Ключ отдельный, а не «заодно с includePrivate». Видимость и вложенность —
     * разные вопросы: `Private Macro` виден снаружи файла ровно так же, как
     * вложенный, то есть никак, но причины у этого разные, и режим, где нужно
     * одно без другого, существует.
     */
    includeNestedCallables?: boolean;
    /**
     * Собрать details: строки Import и объявления, не вошедшие в
     * declarations (см. IRslHiddenDeclaration).
     */
    includeDetails?: boolean;
    /** Не искать приватные классы для returnClass: внутренний вызов. */
    skipReturnClasses?: boolean;
    /**
     * Не собирать сводку return вовсе.
     *
     * Она нужна тому, кто выводит тип результата: модели и каталогу. Чтение
     * файла ради текста и границ процедур (outline, ссылки) её не смотрит,
     * а на тысячах файлов это лишние сотни миллисекунд.
     */
    skipReturnHints?: boolean;
}

/*
 * Compact scanner берёт состав ключевых слов из общего справочника языка.
 *
 * PUBLIC модификатором больше не считается. Раньше он был им ЗДЕСЬ и не был им
 * в полном parser-е, поэтому `Public Var x;` давал объявление x в компактной
 * модели закрытого файла и не давал его в открытом документе: переход по такому
 * имени работал из соседнего файла и не работал в самом файле.
 */
const BLOCK_START = new Set(BLOCK_START_KEYWORDS);
/**
 * Ветви уже открытого блока: ELSE, ELIF, ONERROR.
 *
 * Своего блока они не открывают, но за ними начинается предложение —
 * и блок, открытый в этом предложении, обязан считаться. `else if (…)`
 * в одной строке пишут постоянно, и без этого правила внутренний IF
 * терялся: END после него закрывал чужой блок, и остаток класса
 * оказывался на верхнем уровне файла.
 */
const BRANCH = new Set(BRANCH_KEYWORDS);
const DECLARATION_KEYWORDS = new Set(DECLARATION_KEYWORD_LIST);
const MODIFIERS = new Set(DECLARATION_MODIFIERS);
const COMMENT_TEXT = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu;

/**
 * Однопроходный scanner для закрытых импортируемых модулей.
 * Не строит statement/expression AST и сохраняет только Import и внешние символы.
 */
export function extractCompactDeclarations(
    source: string,
    options: ICompactDeclarationOptions = {}
): IRslDeclarationSnapshot {
    const text = source || "";
    const sourceTokens = options.tokens ||
        lexRsl(text, { includeTrivia: false }).tokens;
    const tokens = codeTokensOnly(sourceTokens) as IRslToken[];
    const imports: string[] = [];
    const importLines: number[] = [];
    const hidden: IRslHiddenDeclaration[] = [];
    const rootSymbols: IRslDeclarationDescriptor[] = [];
    const blocks: IBlockFrame[] = [];
    let canStartStatement = true;
    let currentLine = -1;
    /* Глубина скобок: ключевое слово внутри вызова предложения не начинает. */
    let groupDepth = 0;
    let afterDot = false;
    /* Тело блока начинается за скобкой заголовка: см. blockHeader. */
    const header = new RslBlockHeaderTracker();

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.line !== currentLine) {
            currentLine = token.line;
            canStartStatement = true;
            header.newLine();
        }

        if (token.kind === "symbol") {
            const headerClosed = header.symbol(token.raw);

            if (token.raw === "(" || token.raw === "[" || token.raw === "{") {
                groupDepth++;
            } else if (
                token.raw === ")" || token.raw === "]" || token.raw === "}"
            ) {
                groupDepth = Math.max(0, groupDepth - 1);
            }

            if (token.raw === ";") {
                canStartStatement = true;
                /*
                 * Глубина сбрасывается на конце оператора: в файле с
                 * незакрытой скобкой она иначе осталась бы ненулевой до конца
                 * файла и объявления после ошибки перестали бы находиться.
                 */
                groupDepth = 0;
            } else if (token.raw !== ",") {
                canStartStatement = false;
            }

            if (headerClosed) {
                canStartStatement = true;
            }
            afterDot = token.raw === ".";
            continue;
        }

        if (token.kind !== "identifier") {
            header.other();
            canStartStatement = false;
            afterDot = false;
            continue;
        }

        if (header.inside) {
            afterDot = false;
            continue;
        }

        header.word();

        const word = normalizeIdentifier(token.value);
        const previousAfterDot = afterDot;
        afterDot = false;

        if (word === "end") {
            const closed = blocks.pop();
            if (closed?.descriptor) {
                /*
                 * До END растягивается только смещение: из него строится
                 * range символа, то есть занятый объявлением кусок текста.
                 *
                 * Строка и колонка остаются на имени. Из них строится
                 * definitionRanges — куда прыгает переход, — и растянутые до
                 * END они означали, что Ctrl+Click по Macro в НИКОГДА не
                 * открывавшемся файле выделяет весь Macro целиком, а в
                 * закрытом ранее — только имя: тот же файл вёл себя
                 * по-разному в зависимости от того, открывали ли его.
                 * Разбор открытого документа и запасное чтение с диска оба
                 * дают имя, и это правильный ответ.
                 */
                closed.descriptor.end = token.end;
            }
            canStartStatement = false;
            continue;
        }

        /*
         * Ключевое слово объявления начинает предложение даже посреди строки.
         *
         * Так compact-модель совпадает с полным parser-ом, который завершает
         * выражение на любом слове-операторе: в `Public Var x;` объявление x
         * обязано остаться, потому что компилятор ругается ровно на Public.
         *
         * Ограничения обязательны: имя после точки — поле записи, и словарь
         * базы вполне может содержать поле `file`; внутри скобок стоит
         * аргумент, а не объявление.
         */
        /*
         * Директива Import опознаётся общим правилом, а не отслеживанием
         * предложений: см. language/importDirective. Своё правило здесь
         * пропускало директиву после точки — так написаны четыре настоящих
         * файла проекта — и принимало за неё `Var Import = 1;`.
         */
        const importHere = isRslImportWord(token) &&
            startsRslImportDirective(tokens[index - 1], tokens[index + 1]);

        if (
            !importHere &&
            !canStartStatement &&
            !(
                groupDepth === 0 &&
                !previousAfterDot &&
                DECLARATION_KEYWORDS.has(word)
            )
        ) {
            continue;
        }

        let modifier: string | undefined;
        let keywordToken = token;
        let keyword = word;

        if (MODIFIERS.has(keyword)) {
            modifier = keyword;
            /*
             * Объявление бывает и на следующей строке: `private`, а под
             * ним `Macro A()`. Слово с другой строки годится, только если
             * оно само начинает объявление, — иначе это уже новая
             * инструкция.
             */
            const below = tokens[index + 1];
            const next = below?.kind === "identifier" &&
                DECLARATION_KEYWORDS.has(normalizeIdentifier(below.value))
                ? { token: below, index: index + 1 }
                : nextIdentifier(tokens, index + 1, token.line);
            if (!next) {
                canStartStatement = false;
                continue;
            }
            keywordToken = next.token;
            keyword = normalizeIdentifier(next.token.value);
            index = next.index;
        }

        if (keyword === "import" && importHere) {
            const parsed = scanImportNames(tokens, index + 1, keywordToken.line);
            parsed.names.forEach((name, at) => {
                if (name && !imports.some(item => moduleReferenceKey(item) === moduleReferenceKey(name))) {
                    imports.push(name);
                    importLines.push(parsed.lines[at]);
                }
            });
            index = Math.max(index, parsed.lastIndex);
            canStartStatement = false;
            continue;
        }

        if (!DECLARATION_KEYWORDS.has(keyword)) {
            if (BLOCK_START.has(keyword)) {
                blocks.push({ keyword });
            }

            if (RSL_HEADER_BLOCK_KEYWORDS.has(keyword)) {
                header.open();
            }
            /* За ветвью начинается предложение: см. BRANCH. */
            canStartStatement = BRANCH.has(keyword);
            continue;
        }

        const insideMacro = blocks.some(frame => frame.keyword === "macro");
        const currentClass = findCurrentClass(blocks);
        const privateModifier = modifier === "private" || modifier === "local";
        /*
         * Приватный член класса наружу попадает — со своей видимостью.
         *
         * В RSL приватное закрыто от чужих, но не от наследников, а наследник
         * часто живёт в другом файле. Без этих членов в сводке строгий режим
         * объявлял унаследованное поле неопределённым. От посторонних их
         * закрывает visibility: см. canAccessPrivateMembers. Приватное имя
         * модуля и LOCAL не видны никому снаружи и в сводку не входят.
         */
        const isInheritable = modifier === "private" && !insideMacro &&
            currentClass !== undefined;
        const isExternal = options.includePrivate === true ||
            !privateModifier || isInheritable;

        if (keyword === "macro" || keyword === "class") {
            const classHeader = keyword === "class"
                ? readClassDeclarationHeader(tokens, index + 1)
                : undefined;
            const nameInfo = keyword === "class"
                ? classHeader && {
                    token: classHeader.nameToken,
                    index: classHeader.nameIndex
                }
                : nextIdentifier(tokens, index + 1);
            /*
             * Кому вложить объявление и вкладывать ли вообще.
             *
             * Со включёнными вложенными родителем становится ближайшее
             * объемлющее объявление — Macro или Class, — а без них Macro
             * внутри Macro не заводится вовсе. Пропущенный родитель забирает
             * с собой и детей: показывать Inner в корне, когда Outer скрыт
             * как приватный, значило бы соврать про место объявления.
             */
            const nestedAllowed = options.includeNestedCallables === true;
            const container = nestedAllowed
                ? findEnclosingDeclaration(blocks)
                : currentClass;
            const visibleContainer = (nestedAllowed || !insideMacro) &&
                (container === undefined || container.descriptor !== undefined);
            const descriptor = nameInfo && isExternal && visibleContainer
                ? createCallableDescriptor(
                    text,
                    tokens,
                    keyword,
                    keywordToken,
                    nameInfo.token,
                    nameInfo.index,
                    currentClass !== undefined,
                    privateModifier ? modifier as RslSymbolVisibility : "public",
                    classHeader?.baseClassToken?.value,
                    options.includeCallableParameters !== false
                )
                : undefined;

            if (descriptor) {
                addDescriptor(rootSymbols, container?.descriptor, descriptor);
            } else if (nameInfo && options.includeDetails) {
                const parameterRange = findParameterRange(text, tokens, nameInfo.index);

                hidden.push({
                    kind: keyword,
                    name: nameInfo.token.value,
                    visibility: privateModifier
                        ? modifier as RslSymbolVisibility
                        : "public",
                    isMethod: (keyword === "macro" && !!currentClass) || undefined,
                    container: currentClass?.name,
                    inside: enclosingMacroName(blocks),
                    parameterText: parameterRange
                        ? text.substring(parameterRange.start, parameterRange.end)
                        : "",
                    returnType: keyword === "macro"
                        ? scanCallableReturnType(
                            tokens,
                            parameterRange?.endIndex ?? nameInfo.index
                        )
                        : undefined,
                    baseClassName: classHeader?.baseClassToken?.value,
                    selectionStart: nameInfo.token.start,
                    startLine: nameInfo.token.line,
                    startCharacter: nameInfo.token.character
                });
            }

            blocks.push({ keyword, name: nameInfo?.token.value, descriptor });
            if (nameInfo) {
                index = nameInfo.index;
            }
            /* Тело может начаться в той же строке за скобками. */
            header.openDeclaration();
            canStartStatement = false;
            continue;
        }

        /* Локальные объявления внутри Macro не попадают во внешний summary. */
        if (
            insideMacro ||
            !isExternal ||
            (currentClass !== undefined && currentClass.descriptor === undefined)
        ) {
            /* Переменные самих Macro не нужны и здесь: см. IRslHiddenDeclaration. */
            if (options.includeDetails && !insideMacro) {
                scanVariableNames(tokens, index + 1, keywordToken.line).names
                    .forEach(({ token: nameToken }) => hidden.push({
                        kind: "variable",
                        name: nameToken.value,
                        visibility: privateModifier
                            ? modifier as RslSymbolVisibility
                            : "public",
                        isConstant: keyword === "const" || undefined,
                        container: currentClass?.name,
                        selectionStart: nameToken.start,
                        startLine: nameToken.line,
                        startCharacter: nameToken.character
                    }));
            }

            canStartStatement = false;
            continue;
        }

        const parsedVariables = scanVariableNames(tokens, index + 1, keywordToken.line);
        for (const parsedVariable of parsedVariables.names) {
            const nameToken = parsedVariable.token;
            const value = keyword === "const"
                ? scanInitializerValue(
                    text,
                    tokens,
                    parsedVariable.index,
                    parsedVariables.lastIndex
                )
                : undefined;
            /*
             * Явная декларация — это `: Тип` и сами ключевые слова ARRAY, FILE,
             * RECORD: они и есть тип объекта. Тип, выведенный из значения
             * инициализатора, декларацией не является.
             */
            const declaredType = scanDeclaredType(
                tokens,
                parsedVariable.index,
                parsedVariables.lastIndex
            ) || declarationKeywordType(keyword);
            const descriptor: IRslDeclarationDescriptor = {
                kind: "variable",
                name: nameToken.value,
                visibility: privateModifier ? modifier as RslSymbolVisibility : "public",
                isProperty: currentClass !== undefined,
                isConstant: keyword === "const",
                start: nameToken.start,
                end: nameToken.end,
                selectionStart: nameToken.start,
                selectionEnd: nameToken.end,
                startLine: nameToken.line,
                startCharacter: nameToken.character,
                endLine: nameToken.endLine,
                endCharacter: nameToken.endCharacter,
                typeName: declaredType ||
                    inferCompactValueType(value, tokens, parsedVariable.index),
                typeIsDeclared: !!declaredType,
                value,
                children: []
            };
            addDescriptor(rootSymbols, currentClass?.descriptor, descriptor);
        }
        index = Math.max(index, parsedVariables.lastIndex);
        canStartStatement = false;
    }

    markArgumentReaders(rootSymbols, tokens);
    markSqlRunners(rootSymbols, tokens);

    if (options.skipReturnHints !== true) {
        markReturnHints(rootSymbols, collectRslReturnFacts(sourceTokens));
    }

    if (
        options.includePrivate !== true &&
        options.skipReturnClasses !== true &&
        options.skipReturnHints !== true
    ) {
        attachReturnClasses(rootSymbols, sourceTokens, () => extractCompactDeclarations(text, {
            ...options,
            tokens: sourceTokens,
            includePrivate: true,
            includeDetails: false,
            skipReturnClasses: true
        }).declarations);
    }

    return {
        imports,
        declarations: rootSymbols,
        details: options.includeDetails ? { importLines, hidden } : undefined
    };
}

/** Функции RSL, которыми макрос узнаёт свои аргументы по номеру. */
const ARGUMENT_READERS = new Set([
    "getparm", "setparm", "parmcount", "isoutparm"
]);

function isArgumentReader(token: IRslToken): boolean {
    return token.kind === "identifier" &&
        token.value.length >= 7 && token.value.length <= 9 &&
        ARGUMENT_READERS.has(normalizeIdentifier(token.value));
}

function markSqlRunners(
    descriptors: readonly IRslDeclarationDescriptor[],
    tokens: readonly IRslToken[]
): void {
    for (const item of descriptors) {
        if (item.kind === "macro") {
            const runner = sqlRunnerIn(tokens, item);

            if (runner) {
                item.sqlRunner = runner;
            }
        }

        markSqlRunners(item.children, tokens);
    }
}

function sqlRunnerIn(
    tokens: readonly IRslToken[],
    { name, selectionStart, end }: Pick<
        IRslDeclarationDescriptor, "name" | "selectionStart" | "end"
    >
): RslStoredSqlRunner | undefined {
    const known = normalizeIdentifier(name);

    if (!mayRunSql(known) && !mayFillCommand(known)) {
        return undefined;
    }

    /* У открытого файла в потоке есть и пробелы с комментариями. */
    const code = cachedSignificantTokens(tokens);

    return sqlRunnerOf(code, lowerBoundTokenIndex(code, selectionStart), end);
}

function markArgumentReaders(
    descriptors: readonly IRslDeclarationDescriptor[],
    tokens: readonly IRslToken[]
): void {
    const places = tokens.filter(isArgumentReader).map(token => token.start);
    const visit = (items: readonly IRslDeclarationDescriptor[]): void => {
        for (const item of items) {
            if (
                item.kind === "macro" && places.some(place =>
                    item.start <= place && place < item.end)
            ) {
                item.readsArguments = true;
            }

            visit(item.children);
        }
    };

    if (places.length > 0) {
        visit(descriptors);
    }
}

/** Что знает о файле сводка return: см. scanRslReturnHints. */
export interface IRslReturnFacts {
    /** Значимые токены: без пробелов, переводов строк и комментариев. */
    tokens: readonly IRslToken[];
    /** Имя → чем ему присваивали: `x = Имя(...)` и `x = Класс;`. */
    calls: ReadonlyMap<string, readonly IRslReturnFact[]>;
    /** Имя → написанные типы: `Var x: Тип`. */
    declared: ReadonlyMap<string, readonly IRslReturnFact[]>;
}

/** Присваивание или объявление: что и где. */
export interface IRslReturnFact {
    value: string;
    start: number;
}

/**
 * Присваивания и объявления файла, на которые опирается сводка return.
 *
 * По всему файлу и по имени, без областей видимости: так сводку дешево
 * считать в любом сканере. Область учитывает scanRslReturnHints: сначала
 * то, что стоит внутри самой процедуры, и только без этого — весь файл.
 * Несколько разных вариантов — и вывод отказывается, а не гадает.
 */
export function collectRslReturnFacts(
    source: readonly IRslToken[]
): IRslReturnFacts {
    /*
     * Публичный и полный состав файла извлекаются по одному массиву токенов
     * подряд: сводка второго раза — та же. Помнится только последний
     * массив: WeakMap на каталоге проекта нагружал сборщик мусора.
     */
    if (lastReturnFacts?.source === source) {
        return lastReturnFacts.facts;
    }

    const facts = buildRslReturnFacts(source);
    lastReturnFacts = { source, facts };
    return facts;
}

let lastReturnFacts: {
    source: readonly IRslToken[];
    facts: IRslReturnFacts;
} | undefined;

function buildRslReturnFacts(source: readonly IRslToken[]): IRslReturnFacts {
    const tokens = codeTokensOnly(source);
    let assignments: Omit<IRslReturnFacts, "tokens"> | undefined;
    /*
     * Карты присваиваний нужны только для `return переменная;`. Строить их
     * по всему файлу заранее стоило 0,3 с на каталог проекта, а такой
     * return есть далеко не в каждом файле.
     */
    const read = (): Omit<IRslReturnFacts, "tokens"> =>
        assignments ??= collectRslAssignments(tokens);

    return {
        tokens,
        get calls() {
            return read().calls;
        },
        get declared() {
            return read().declared;
        }
    };
}

/**
 * Токены без пробелов, переводов строк и комментариев.
 *
 * Каталог лексирует файл сразу без них, и тогда копия не нужна. Кэш
 * cachedSignificantTokens здесь не годится: на каталоге проекта его
 * WeakMap прибавлял сборщику мусора 0,7 с.
 */
function codeTokensOnly(source: readonly IRslToken[]): readonly IRslToken[] {
    let result: IRslToken[] | undefined;

    for (let index = 0; index < source.length; index++) {
        const token = source[index];
        const kind = token.kind;

        if (
            kind === "comment" ||
            kind === "square" ||
            kind === "bom" ||
            kind === "whitespace" ||
            kind === "newline"
        ) {
            result ??= source.slice(0, index);
        } else if (result) {
            result.push(token);
        }
    }

    return result || source;
}

function collectRslAssignments(
    tokens: readonly IRslToken[]
): Omit<IRslReturnFacts, "tokens"> {
    const calls = new Map<string, IRslReturnFact[]>();
    const declared = new Map<string, IRslReturnFact[]>();
    const add = (
        target: Map<string, IRslReturnFact[]>,
        name: IRslToken,
        value: string
    ): void => {
        const key = normalizeIdentifier(name.value);
        let values = target.get(key);

        if (!values) {
            values = [];
            target.set(key, values);
        }

        values.push({ value, start: name.start });
    };

    for (let index = 0; index + 2 < tokens.length; index++) {
        const token = tokens[index];
        const previous = tokens[index - 1];

        if (token.kind !== "identifier" || previous?.raw === ".") {
            continue;
        }

        const next = tokens[index + 1];
        const value = tokens[index + 2];
        const after = tokens[index + 3];

        /* Сначала дешёвое: за именем должен стоять «=» или «:». */
        if (
            (next.raw !== "=" && next.raw !== ":") ||
            value.kind !== "identifier"
        ) {
            continue;
        }

        /* `x = NULL;` о классе ничего не говорит — как и `return NULL`. */
        if (normalizeIdentifier(value.value) === "null") {
            continue;
        }

        if (next.raw === "=" && (after?.raw === "(" || after?.raw === ";")) {
            add(calls, token, value.value);
        } else if (
            next.raw === ":" &&
            previous?.kind === "identifier" &&
            normalizeIdentifier(previous.value) === "var"
        ) {
            add(declared, token, value.value);
        }
    }

    return { calls, declared };
}

/**
 * Сводка return процедуры: что каждый из них отдаёт.
 *
 * Без разрешения имён — его делает сервер, когда спрашивают тип. Здесь
 * только форма значения: вызов `Имя(...)`, имя процедуры без скобок,
 * переменная, которой присваивали один и тот же вызов или которой написан
 * тип. NULL и пустой return типа не задают. Всё прочее — литерал,
 * выражение, обращение к члену, вложенная процедура — и сводки нет вовсе:
 * неполная сводка дала бы неверный тип.
 */
export function scanRslReturnHints(
    facts: IRslReturnFacts,
    start: number,
    end: number
): string[] | undefined {
    const tokens = facts.tokens;
    const hints = new Map<string, string>();
    const add = (hint: string): void => {
        hints.set(hint.toLowerCase(), hint);
    };
    const first = lowerBoundTokenIndex(tokens, start);

    for (let index = first; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.start >= end) {
            break;
        }

        if (token.kind !== "identifier" || tokens[index - 1]?.raw === ".") {
            continue;
        }

        const word = normalizeIdentifier(token.value);

        /* Вложенная процедура: её return к этой не относятся. */
        if (word === "macro" && index > first) {
            return undefined;
        }

        if (word !== "return") {
            continue;
        }

        const span = rslReturnValueSpan(tokens, index + 1, end);
        const head = span.first;
        const last = span.last;
        index = span.stop;

        if (last < head) {
            continue;
        }

        const value = tokens[head];

        if (value.kind !== "identifier") {
            return undefined;
        }

        if (head === last) {
            const name = normalizeIdentifier(value.value);

            if (name === "null") {
                continue;
            }

            if (name === "true" || name === "false") {
                return undefined;
            }

            const types = distinctFacts(facts.declared.get(name), start, end);
            const called = distinctFacts(facts.calls.get(name), start, end);

            if (types) {
                if (types.length !== 1) {
                    return undefined;
                }

                add("type:" + types[0]);
            } else if (called) {
                if (called.length !== 1) {
                    return undefined;
                }

                add("call:" + called[0]);
            } else {
                /* Имя процедуры без скобок — тоже вызов. */
                add("call:" + value.value);
            }

            continue;
        }

        if (
            tokens[head + 1].raw === "(" &&
            matchingParenIndex(tokens, head + 1) === last
        ) {
            add("call:" + value.value);
            continue;
        }

        return undefined;
    }

    return hints.size > 0 ? [...hints.values()] : undefined;
}

/**
 * Варианты для имени: внутри процедуры, а если там нет — по всему файлу.
 *
 * Локальная `rs` у каждой процедуры своя, и присваивания соседних не
 * должны мешать: в ora_func.mac `rs` присваивают в нескольких Macro, и
 * по всему файлу у LnGetRecordSet выходило несколько вариантов вместо
 * одного RsdRecordset. Переменная модуля, которой присваивают где-то
 * ещё, находится вторым шагом.
 */
function distinctFacts(
    facts: readonly IRslReturnFact[] | undefined,
    start: number,
    end: number
): string[] | undefined {
    if (!facts || facts.length === 0) {
        return undefined;
    }

    const inside = facts.filter(item => item.start >= start && item.start < end);
    const chosen = inside.length > 0 ? inside : facts;
    const values = new Map<string, string>();

    for (const item of chosen) {
        values.set(normalizeIdentifier(item.value), item.value);
    }

    return [...values.values()];
}

function optionalHints(
    hints: string[] | undefined
): { returnHints?: string[] } {
    return hints ? { returnHints: hints } : {};
}
/**
 * Значение после return: токены first..last без скобок вокруг всего
 * значения (`return (x);`), stop — где оператор кончился (`;`, END, ELSE,
 * ELIF или конец процедуры по смещению endOffset). Пустое значение —
 * last < first. Общий разбор для сводки return и для резолвера.
 */
export function rslReturnValueSpan(
    tokens: readonly IRslToken[],
    from: number,
    endOffset = Number.POSITIVE_INFINITY
): { first: number; last: number; stop: number } {
    let stop = from;
    let depth = 0;

    for (; stop < tokens.length && tokens[stop].start < endOffset; stop++) {
        const raw = tokens[stop].raw;

        if (raw === "(" || raw === "[") {
            depth++;
        } else if (raw === ")" || raw === "]") {
            depth--;
        } else if (depth <= 0 && raw === ";") {
            break;
        } else if (
            depth <= 0 &&
            tokens[stop].kind === "identifier" &&
            /^(?:end|else|elif)$/i.test(tokens[stop].value)
        ) {
            break;
        }
    }

    let first = from;
    let last = stop - 1;

    while (
        last > first &&
        tokens[first].raw === "(" &&
        tokens[last].raw === ")" &&
        matchingParenIndex(tokens, first) === last
    ) {
        first++;
        last--;
    }

    return { first, last, stop };
}

/** Сводка return у каждого Macro без объявленного типа результата. */
function markReturnHints(
    descriptors: readonly IRslDeclarationDescriptor[],
    facts: IRslReturnFacts
): void {
    for (const item of descriptors) {
        if (
            item.kind === "macro" &&
            !item.isParameter &&
            isVariantTypeName(item.returnType)
        ) {
            const hints = scanRslReturnHints(facts, item.start, item.end);

            if (hints) {
                item.returnHints = hints;
            }
        }

        markReturnHints(item.children, facts);
    }
}

/**
 * Приватные классы, которые публичные Macro отдают наружу.
 *
 * Полный состав с приватным читается вторым проходом и только тогда, когда
 * сводка return назвала имя, которого среди публичных объявлений нет: у
 * подавляющего большинства файлов второго прохода не бывает.
 */
function attachReturnClasses(
    descriptors: readonly IRslDeclarationDescriptor[],
    tokens: readonly IRslToken[],
    readAll: () => readonly IRslDeclarationDescriptor[]
): void {
    const known = new Set(descriptors.map(item => normalizeIdentifier(item.name)));
    let classes: Set<string> | undefined;
    /*
     * Второй проход нужен, только если return называет класс этого файла.
     * Чаще return зовёт процедуру другого модуля (`return execSQLselect(…)`):
     * её среди публичных объявлений тоже нет, и прежде на каждом таком
     * файле состав читался дважды — каталог проекта строился на 1,5 с
     * дольше. Имена классов файла собираются одним просмотром токенов.
     */
    const wanted = descriptors.filter(item =>
        item.kind === "macro" &&
        item.returnHints?.some(hint => {
            const name = normalizeIdentifier(hint.slice(hint.indexOf(":") + 1));

            if (known.has(name)) {
                return false;
            }

            classes ??= classNamesOf(tokens);
            return classes.has(name);
        })
    );

    if (wanted.length === 0) {
        return;
    }

    const privateClasses = new Map<string, IRslDeclarationDescriptor>();

    for (const item of readAll()) {
        if (item.kind === "class" && item.visibility !== "public") {
            privateClasses.set(normalizeIdentifier(item.name), item);
        }
    }

    for (const item of wanted) {
        for (const hint of item.returnHints || []) {
            const found = privateClasses.get(
                normalizeIdentifier(hint.slice(hint.indexOf(":") + 1))
            );

            if (found) {
                item.returnClass = found;
                break;
            }
        }
    }
}

/** classNamesIn для последнего массива токенов: см. collectRslReturnFacts. */
function classNamesOf(tokens: readonly IRslToken[]): Set<string> {
    if (lastClassNames?.tokens !== tokens) {
        lastClassNames = { tokens, names: classNamesIn(tokens) };
    }

    return lastClassNames.names;
}

let lastClassNames: {
    tokens: readonly IRslToken[];
    names: Set<string>;
} | undefined;

/** Имена всех классов файла: `Class [(База)] Имя`, без разбора остального. */
function classNamesIn(tokens: readonly IRslToken[]): Set<string> {
    const names = new Set<string>();

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (
            token.kind !== "identifier" ||
            token.value.length !== 5 ||
            normalizeIdentifier(token.value) !== "class"
        ) {
            continue;
        }

        const header = readClassDeclarationHeader(tokens, index + 1);

        if (header) {
            names.add(normalizeIdentifier(header.nameToken.value));
        }
    }

    return names;
}

/** Имя ближайшего объемлющего Macro. */
function enclosingMacroName(blocks: readonly IBlockFrame[]): string | undefined {
    for (let at = blocks.length - 1; at >= 0; at--) {
        if (blocks[at].keyword === "macro") {
            return blocks[at].name;
        }
    }

    return undefined;
}

function createCallableDescriptor(
    source: string,
    tokens: IRslToken[],
    keyword: string,
    keywordToken: IRslToken,
    nameToken: IRslToken,
    nameIndex: number,
    insideClass: boolean,
    visibility: RslSymbolVisibility,
    baseClassName: string | undefined,
    includeParameters: boolean
): IRslDeclarationDescriptor {
    const parameterRange = findParameterRange(source, tokens, nameIndex);
    return {
        kind: keyword === "class" ? "class" : "macro",
        name: nameToken.value,
        visibility,
        isMethod: keyword === "macro" && insideClass,
        parameterText: parameterRange
            ? source.substring(parameterRange.start, parameterRange.end)
            : "",
        returnType: keyword === "macro"
            ? scanCallableReturnType(
                tokens,
                parameterRange?.endIndex ?? nameIndex
            )
            : "variant",
        baseClassName,
        start: keywordToken.start,
        end: nameToken.end,
        selectionStart: nameToken.start,
        selectionEnd: nameToken.end,
        startLine: nameToken.line,
        startCharacter: nameToken.character,
        endLine: nameToken.endLine,
        endCharacter: nameToken.endCharacter,
        children: parameterRange && keyword === "macro" && includeParameters
            ? scanParameters(tokens, parameterRange.startIndex, parameterRange.endIndex)
            : []
    };
}

function scanCallableReturnType(
    tokens: readonly IRslToken[],
    headerEndIndex: number
): string {
    const headerLine = tokens[headerEndIndex]?.line ?? -1;
    for (let index = headerEndIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.line !== headerLine || token.raw === ";") break;
        if (token.kind === "symbol" && token.raw === ":") {
            const type = tokens[index + 1];
            return type?.kind === "identifier" ? type.value : "variant";
        }
    }
    return "variant";
}

function scanDeclaredType(
    tokens: readonly IRslToken[],
    nameIndex: number,
    declarationEndIndex: number
): string | undefined {
    let depth = 0;
    for (let index = nameIndex + 1; index <= declarationEndIndex; index++) {
        const token = tokens[index];
        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[") depth++;
            else if (token.raw === ")" || token.raw === "]") depth--;
            else if (depth === 0 && [",", ";", "="].includes(token.raw)) break;
            else if (depth === 0 && token.raw === ":") {
                let typeIndex = index + 1;
                if (tokens[typeIndex]?.raw === "@") typeIndex++;
                const type = tokens[typeIndex];
                return type?.kind === "identifier"
                    ? normalizeType(type.value)
                    : undefined;
            }
        }
    }
    return undefined;
}

function declarationKeywordType(keyword: string): string | undefined {
    return keyword === "array" || keyword === "file" || keyword === "record"
        ? keyword
        : undefined;
}

function inferCompactValueType(
    value: string | undefined,
    tokens: readonly IRslToken[],
    nameIndex: number
): string {
    if (!value) return "variant";
    const equalsIndex = tokens.findIndex((token, index) =>
        index > nameIndex && token.kind === "symbol" && token.raw === "="
    );
    const first = equalsIndex >= 0 ? tokens[equalsIndex + 1] : undefined;
    if (first?.kind === "number") {
        return numericLiteralType(first.raw) || "variant";
    }
    if (first?.kind === "string" || first?.kind === "square") return "string";
    if (
        first?.kind === "identifier" &&
        ["true", "false"].includes(normalizeIdentifier(first.value))
    ) return "bool";
    return "variant";
}

function scanParameters(
    tokens: IRslToken[],
    startIndex: number,
    endIndex: number
): IRslDeclarationDescriptor[] {
    const result: IRslDeclarationDescriptor[] = [];
    let expectName = true;
    let nestedDepth = 0;

    for (let index = startIndex + 1; index < endIndex; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[" || token.raw === "{") {
                nestedDepth++;
                continue;
            }
            if (token.raw === ")" || token.raw === "]" || token.raw === "}") {
                nestedDepth = Math.max(0, nestedDepth - 1);
                continue;
            }
            if (token.raw === "," && nestedDepth === 0) {
                expectName = true;
                continue;
            }
        }

        if (expectName && nestedDepth === 0 && token.kind === "identifier") {
            result.push({
                kind: "variable",
                name: token.value,
                visibility: "local",
                isProperty: false,
                isConstant: false,
                /* Как у разбора по дереву: см. variableDescriptor. */
                isParameter: true,
                start: token.start,
                end: token.end,
                selectionStart: token.start,
                selectionEnd: token.end,
                startLine: token.line,
                startCharacter: token.character,
                endLine: token.endLine,
                endCharacter: token.endCharacter,
                children: []
            });
            expectName = false;
        }
    }
    return result;
}

function scanImportNames(
    tokens: IRslToken[],
    startIndex: number,
    startLine: number
): { names: string[]; lines: number[]; lastIndex: number } {
    const names: string[] = [];
    const lines: number[] = [];
    let current = "";
    let currentNameLine = startLine;
    let lastIndex = startIndex - 1;

    const flush = (): void => {
        const value = stripQuotes(current.trim());
        if (value) {
            names.push(value);
            lines.push(currentNameLine);
        }
        current = "";
    };

    for (let index = startIndex; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.kind === "symbol" && token.raw === ";") {
            flush();
            lastIndex = index;
            break;
        }
        if (
            token.line > startLine &&
            token.kind === "identifier" &&
            isStatementKeyword(token.value)
        ) {
            flush();
            break;
        }
        if (token.kind === "symbol" && token.raw === ",") {
            flush();
        } else if (
            token.kind === "symbol" &&
            (token.raw === "\\" || token.raw === "/" || token.raw === ".")
        ) {
            current += token.raw;
        } else if (token.kind === "identifier" || token.kind === "string") {
            if (!current) {
                currentNameLine = token.line;
            }

            current += token.kind === "string"
                ? decodeRslModulePath(token.raw)
                : token.value;
        }
        lastIndex = index;
    }

    flush();
    return { names, lines, lastIndex };
}

function scanVariableNames(
    tokens: IRslToken[],
    startIndex: number,
    startLine: number
): { names: Array<{ token: IRslToken; index: number }>; lastIndex: number } {
    const names: Array<{ token: IRslToken; index: number }> = [];
    let lastIndex = startIndex - 1;
    let expectName = true;
    let nestedDepth = 0;

    for (let index = startIndex; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[" || token.raw === "{") {
                nestedDepth++;
            } else if (token.raw === ")" || token.raw === "]" || token.raw === "}") {
                nestedDepth = Math.max(0, nestedDepth - 1);
            } else if (token.raw === ";" && nestedDepth === 0) {
                lastIndex = index;
                break;
            } else if (token.raw === "," && nestedDepth === 0) {
                expectName = true;
            }
        }

        if (
            nestedDepth === 0 &&
            token.line > startLine &&
            token.kind === "identifier" &&
            isStatementKeyword(token.value)
        ) {
            break;
        }

        if (expectName && nestedDepth === 0 && token.kind === "identifier") {
            names.push({ token, index });
            expectName = false;
        }
        lastIndex = index;
    }

    return { names, lastIndex };
}

function scanInitializerValue(
    source: string,
    tokens: IRslToken[],
    nameIndex: number,
    declarationEndIndex: number
): string | undefined {
    let depth = 0;
    let valueStart: number | undefined;
    let valueEnd: number | undefined;

    for (
        let index = nameIndex + 1;
        index <= declarationEndIndex && index < tokens.length;
        index++
    ) {
        const token = tokens[index];
        if (token.kind === "symbol") {
            if (token.raw === "(" || token.raw === "[") {
                depth++;
            } else if (token.raw === ")" || token.raw === "]") {
                depth = Math.max(0, depth - 1);
            } else if (depth === 0 && token.raw === "=") {
                valueStart = undefined;
                valueEnd = undefined;
                continue;
            } else if (
                depth === 0 &&
                (token.raw === "," || token.raw === ";")
            ) {
                break;
            }
        }

        if (valueStart === undefined) {
            const previous = tokens[index - 1];
            if (!(previous?.kind === "symbol" && previous.raw === "=")) {
                continue;
            }
            valueStart = token.start;
        }
        valueEnd = token.end;
    }

    if (valueStart === undefined || valueEnd === undefined) {
        return undefined;
    }
    const value = source.substring(valueStart, valueEnd)
        .replace(/\s+/g, " ")
        .trim();
    return shortValue(value) || undefined;
}

/**
 * Скобки с параметрами: только те, что стоят сразу за именем.
 *
 * Скобки у MACRO и CLASS необязательны. Поиск первой попавшейся скобки
 * принимал за параметры условие из тела:
 *
 *     Macro moveLast
 *         if ( DataBack.Size == 0 )
 *
 * — и у метода без параметров появлялся один. Полный разбор файла смотрит
 * так же, см. parseMacro.
 *
 * Между именем и скобкой бывает печатная форма, и тогда в скобках стоят
 * значения для неё:
 *
 *     Macro Itogo
 *     [ Итого: #  # ]
 *     (Itog1:a, Itog2:a);
 *
 * В списке токенов формы нет, поэтому смотрим сам текст.
 */
function findParameterRange(
    source: string,
    tokens: IRslToken[],
    nameIndex: number
): {
    start: number;
    end: number;
    startIndex: number;
    endIndex: number;
} | undefined {
    /* Пробелов и комментариев в списке нет: см. codeTokensOnly. */
    const startIndex = nameIndex + 1;
    const opening = tokens[startIndex];

    if (
        opening?.kind !== "symbol" ||
        opening.raw !== "(" ||
        source.substring(tokens[nameIndex].end, opening.start)
            .replace(COMMENT_TEXT, "")
            .includes("[")
    ) {
        return undefined;
    }

    let depth = 0;

    for (let index = startIndex; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "symbol") {
            continue;
        }
        if (token.raw === "(") {
            depth++;
        } else if (token.raw === ")" && depth > 0) {
            depth--;
            if (depth === 0) {
                return {
                    start: opening.start,
                    end: token.end,
                    startIndex,
                    endIndex: index
                };
            }
        }
    }
    return undefined;
}

function findCurrentClass(blocks: IBlockFrame[]): IBlockFrame | undefined {
    for (let index = blocks.length - 1; index >= 0; index--) {
        if (blocks[index].keyword === "macro") {
            return undefined;
        }
        if (blocks[index].keyword === "class") {
            return blocks[index];
        }
    }
    return undefined;
}

/**
 * Ближайшее объемлющее объявление: Macro или Class.
 *
 * В отличие от findCurrentClass не останавливается на Macro, а возвращает
 * его: вложенное объявление принадлежит именно ему.
 */
function findEnclosingDeclaration(
    blocks: IBlockFrame[]
): IBlockFrame | undefined {
    for (let index = blocks.length - 1; index >= 0; index--) {
        const frame = blocks[index];

        if (frame.keyword === "macro" || frame.keyword === "class") {
            return frame;
        }
    }

    return undefined;
}

function addDescriptor(
    roots: IRslDeclarationDescriptor[],
    parent: IRslDeclarationDescriptor | undefined,
    descriptor: IRslDeclarationDescriptor
): void {
    if (parent) {
        parent.children.push(descriptor);
    } else {
        roots.push(descriptor);
    }
}

function nextIdentifier(
    tokens: IRslToken[],
    startIndex: number,
    maxLine?: number
): { token: IRslToken; index: number } | undefined {
    for (let index = startIndex; index < tokens.length; index++) {
        const token = tokens[index];
        if (maxLine !== undefined && token.line > maxLine) {
            return undefined;
        }
        if (token.kind === "identifier") {
            return { token, index };
        }
        if (token.kind === "symbol" && token.raw === ";") {
            return undefined;
        }
    }
    return undefined;
}

function isStatementKeyword(value: string): boolean {
    const word = normalizeIdentifier(value);
    return DECLARATION_KEYWORDS.has(word) || BLOCK_START.has(word) || word === "import" || word === "end";
}

function stripQuotes(value: string): string {
    const text = (value || "").trim();
    if (text.length >= 2) {
        const first = text.charAt(0);
        const last = text.charAt(text.length - 1);
        if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
            return text.substring(1, text.length - 1);
        }
    }
    return text;
}

export interface ISyntaxDeclarationOptions {
    externalOnly?: boolean;
}

/** Полный parser и compact scanner сходятся в одном declaration contract. */
export function extractDeclarationsFromSyntax(
    source: string,
    syntax: IRslParseResult,
    options: ISyntaxDeclarationOptions = {}
): IRslDeclarationSnapshot {
    const declarations: IRslDeclarationDescriptor[] = [];
    const extractor = new SyntaxDeclarationExtractor(
        source,
        syntax.lex.tokens,
        options.externalOnly === true
    );
    extractor.populate(declarations, syntax.root, undefined);
    return {
        imports: getImportNamesFromSyntax(syntax.root),
        declarations
    };
}

/**
 * Позиции определений: только чтение по символу.
 *
 * Тип нарочно минимальный — Map и WeakMap одинаково подходят, а
 * точечному пути нужен именно WeakMap: он переживает версии файла и
 * не требует пересборки для неизменившихся символов.
 */
export interface IRslDefinitionRanges {
    get(symbol: RslSymbol): IExternalLocationRange | undefined;
}

export interface IRslMutableDefinitionRanges
    extends IRslDefinitionRanges {
    set(symbol: RslSymbol, range: IExternalLocationRange): unknown;
}

export interface IRslSymbolTreeBuildResult {
    root: RslSymbol;
    definitionRanges: IRslDefinitionRanges;
}

/** Единственное место преобразования деклараций в semantic symbol model. */
export function buildRslSymbolTree(
    sourceLength: number,
    descriptors: readonly IRslDeclarationDescriptor[]
): IRslSymbolTreeBuildResult {
    const definitionRanges = new Map<RslSymbol, IExternalLocationRange>();
    const rootId = moduleSymbolId();
    const root = new RslSymbol({
        id: rootId,
        name: "",
        kind: CompletionItemKind.Unit,
        range: { start: 0, end: Math.max(0, sourceLength) },
        children: buildChildren(descriptors, rootId, definitionRanges)
    });
    return { root, definitionRanges };
}

/** Символы одной единицы верхнего уровня. */
export interface IRslSymbolUnit {
    symbols: RslSymbol[];
}

/**
 * Сборка дерева символов по единицам верхнего уровня.
 *
 * Нужна точечному пути: при правке внутри одной процедуры символы
 * остальных пересобирать незачем, а на файле 651 КБ это 17 мс из 50.
 *
 * Порядок обязателен: идентификатор символа включает номер одноимённого
 * среди предыдущих братьев, поэтому единицы подаются слева направо, а
 * готовые — через reuse, чтобы счётчик шёл дальше как при полной сборке.
 */
export function createRslSymbolUnitBuilder(
    definitionRanges: IRslMutableDefinitionRanges
): {
    build(
        descriptors: readonly IRslDeclarationDescriptor[]
    ): IRslSymbolUnit;
    reuse(unit: IRslSymbolUnit): void;
    finish(
        sourceLength: number,
        units: readonly IRslSymbolUnit[]
    ): IRslSymbolTreeBuildResult;
} {
    const rootId = moduleSymbolId();
    const occurrences = new Map<string, number>();

    return {
        build(descriptors) {
            return {
                symbols: buildChildren(
                    descriptors,
                    rootId,
                    definitionRanges,
                    occurrences
                )
            };
        },
        reuse(unit) {
            for (const symbol of unit.symbols) {
                const key = `${symbol.kind}:${normalizeIdentifier(
                    symbol.name
                )}`;
                occurrences.set(key, (occurrences.get(key) || 0) + 1);
            }
        },
        finish(sourceLength, units) {
            const children: RslSymbol[] = [];

            for (const unit of units) {
                for (const symbol of unit.symbols) {
                    children.push(symbol);
                }
            }

            const root = new RslSymbol({
                id: rootId,
                name: "",
                kind: CompletionItemKind.Unit,
                range: { start: 0, end: Math.max(0, sourceLength) },
                children
            });
            return { root, definitionRanges };
        }
    };
}

function buildChildren(
    descriptors: readonly IRslDeclarationDescriptor[],
    parentId: SymbolId,
    definitionRanges: IRslMutableDefinitionRanges,
    /* Счётчик одноимённых: точечный путь ведёт его через все единицы. */
    sharedOccurrences?: Map<string, number>
): RslSymbol[] {
    const occurrences = sharedOccurrences || new Map<string, number>();
    return descriptors.map(descriptor => {
        const kind = descriptorKind(descriptor);
        const occurrenceKey = `${kind}:${normalizeIdentifier(descriptor.name)}`;
        const occurrence = occurrences.get(occurrenceKey) || 0;
        occurrences.set(occurrenceKey, occurrence + 1);
        const id = createSymbolId(parentId, kind, descriptor.name, occurrence);
        const symbol = new RslSymbol({
            id,
            name: descriptor.name,
            kind,
            visibility: descriptor.visibility,
            range: { start: descriptor.start, end: descriptor.end },
            selectionRange: {
                start: descriptor.selectionStart,
                end: descriptor.selectionEnd
            },
            typeName: descriptor.typeName || descriptor.returnType || "variant",
            /*
             * Variant — это либо написанный Variant, либо отсутствие декларации.
             * Тип результата Macro пишется явно или отсутствует вовсе, поэтому
             * дополнительного признака ему не нужно.
             */
            typeVariant: isVariantTypeName(
                descriptor.typeName || descriptor.returnType
            ) || !(descriptor.typeIsDeclared || descriptor.returnType),
            value: descriptor.value,
            parameterText: descriptor.parameterText,
            readsArguments: descriptor.readsArguments,
            sqlRunner: descriptor.sqlRunner,
            parameter: descriptor.isParameter,
            baseClassName: descriptor.baseClassName,
            returnHints: descriptor.returnHints,
            returnClass: descriptor.returnClass
                ? buildChildren([descriptor.returnClass], id, definitionRanges)[0]
                : undefined,
            children: buildChildren(descriptor.children, id, definitionRanges)
        });
        definitionRanges.set(symbol, {
            start: {
                line: descriptor.startLine,
                character: descriptor.startCharacter
            },
            end: {
                line: descriptor.endLine,
                character: descriptor.endCharacter
            }
        });
        return symbol;
    });
}

/**
 * Вид символа по дескриптору.
 *
 * Экспортируется, чтобы каталог проекта, заполняемый компактным
 * сканером, различал виды так же, как дерево символов: иначе Ctrl+T
 * показывал бы переменную процедурой в зависимости от того, каким путём
 * попал в каталог файл.
 */
export function descriptorKind(
    descriptor: IRslDeclarationDescriptor
): CompletionItemKind {
    if (descriptor.kind === "macro") {
        return descriptor.isMethod
            ? CompletionItemKind.Method
            : CompletionItemKind.Function;
    }
    if (descriptor.kind === "class") {
        return CompletionItemKind.Class;
    }
    if (descriptor.isConstant) {
        return CompletionItemKind.Constant;
    }
    if (descriptor.isProperty) {
        return CompletionItemKind.Property;
    }
    return CompletionItemKind.Variable;
}

class SyntaxDeclarationExtractor {
    /** Для сводки return: считается один раз и только если понадобилась. */
    private returnFacts: IRslReturnFacts | undefined;

    constructor(
        private source: string,
        private tokens: readonly IRslToken[],
        private externalOnly: boolean
    ) {}

    private factsForReturns(): IRslReturnFacts {
        if (!this.returnFacts) {
            this.returnFacts = collectRslReturnFacts(this.tokens);
        }

        return this.returnFacts;
    }

    populate(
        target: IRslDeclarationDescriptor[],
        node: IRslSyntaxNode,
        container: IRslDeclarationDescriptor | undefined
    ): void {
        node.children.forEach(child => this.visit(target, child, container));
    }

    private visit(
        target: IRslDeclarationDescriptor[],
        node: IRslSyntaxNode,
        container: IRslDeclarationDescriptor | undefined
    ): void {
        switch (node.kind) {
            case "VariableDeclaration":
            case "ArrayDeclaration":
                this.addVariables(target, node, container);
                return;
            case "FileDeclaration":
            case "RecordDeclaration":
                this.addDataSymbol(target, node, container);
                return;
            case "MacroDeclaration":
                this.addCallable(target, node, container, false);
                return;
            case "ClassDeclaration":
                this.addCallable(target, node, container, true);
                return;
            case "VariableDeclarator":
                if (!this.externalOnly && (
                    node.variableRole === "for" ||
                    node.variableRole === "onerror"
                )) {
                    this.append(target, container, this.variableDescriptor(
                        node,
                        false,
                        "local",
                        false
                    ));
                }
                return;
            case "ImportDeclaration":
            case "ImportItem":
            case "Parameter":
                return;
            default:
                if (!this.externalOnly) {
                    node.children.forEach(child =>
                        this.visit(target, child, container)
                    );
                }
        }
    }

    /**
     * Не входит ли объявление во внешний состав.
     *
     * Приватный член класса входит: его видит наследник из другого файла.
     */
    private isHidden(
        visibility: RslSymbolVisibility,
        container: IRslDeclarationDescriptor | undefined
    ): boolean {
        return this.externalOnly && visibility !== "public" &&
            !(visibility === "private" && container?.kind === "class");
    }

    private addVariables(
        target: IRslDeclarationDescriptor[],
        node: IRslSyntaxNode,
        container: IRslDeclarationDescriptor | undefined
    ): void {
        const visibility = nodeVisibility(node);
        if (this.isHidden(visibility, container)) {
            return;
        }
        const isProperty = container?.kind === "class" &&
            visibility !== "local";
        node.children
            .filter(child => child.kind === "VariableDeclarator")
            .forEach(child => {
                const descriptor = this.variableDescriptor(
                    child,
                    node.name === "const",
                    visibility,
                    isProperty
                );
                /*
                 * SPNAME — общая специальная переменная RSL. Руководство
                 * определяет её видимость на уровне всего unit независимо от
                 * места объявления, поэтому локальный Macro не должен
                 * становиться контейнером такого имени.
                 */
                this.append(
                    target,
                    isSpecialVariableName(descriptor.name)
                        ? undefined
                        : container,
                    descriptor
                );
            });
    }

    private addDataSymbol(
        target: IRslDeclarationDescriptor[],
        node: IRslSyntaxNode,
        container: IRslDeclarationDescriptor | undefined
    ): void {
        const visibility = nodeVisibility(node);
        if (!node.name || this.isHidden(visibility, container)) {
            return;
        }
        this.append(target, container, this.variableDescriptor(
            node,
            false,
            visibility,
            container?.kind === "class" && visibility !== "local"
        ));
    }

    private addCallable(
        target: IRslDeclarationDescriptor[],
        node: IRslSyntaxNode,
        container: IRslDeclarationDescriptor | undefined,
        isClass: boolean
    ): void {
        const visibility = nodeVisibility(node);
        if (!node.name || this.isHidden(visibility, container)) {
            return;
        }
        const nameToken = this.findNameToken(node);
        const sqlRunner = isClass ? undefined : sqlRunnerIn(this.tokens, {
            name: node.name,
            selectionStart: nameToken?.start ?? node.start,
            end: node.end
        });
        const descriptor: IRslDeclarationDescriptor = {
            kind: isClass ? "class" : "macro",
            name: node.name,
            visibility,
            isMethod: !isClass && container?.kind === "class" &&
                visibility !== "local",
            parameterText: this.parameterText(node),
            ...(!isClass && this.readsArguments(node)
                ? { readsArguments: true }
                : {}),
            ...(sqlRunner ? { sqlRunner } : {}),
            returnType: node.typeName || "variant",
            ...(!isClass && !node.typeName
                ? optionalHints(scanRslReturnHints(
                    this.factsForReturns(),
                    node.start,
                    node.end
                ))
                : {}),
            baseClassName: node.baseClassName,
            start: node.start,
            end: node.end,
            selectionStart: nameToken?.start ?? node.start,
            selectionEnd: nameToken?.end ?? node.start + node.name.length,
            startLine: nameToken?.line ?? 0,
            startCharacter: nameToken?.character ?? 0,
            endLine: nameToken?.endLine ?? 0,
            endCharacter: nameToken?.endCharacter ?? node.name.length,
            children: []
        };
        this.append(target, container, descriptor);

        node.children
            .filter(child => child.kind === "Parameter")
            .forEach(parameter => descriptor.children.push({
                ...this.variableDescriptor(
                    parameter,
                    false,
                    "local",
                    false
                ),
                isParameter: true
            }));

        node.children
            .filter(child => child.kind !== "Parameter")
            .forEach(child => {
                if (this.externalOnly && !isClass) {
                    return;
                }
                if (this.externalOnly && isClass && !isDeclaration(child)) {
                    return;
                }
                this.visit(target, child, descriptor);
            });
    }

    private variableDescriptor(
        node: IRslSyntaxNode,
        isConstant: boolean,
        visibility: RslSymbolVisibility,
        isProperty: boolean
    ): IRslDeclarationDescriptor {
        const name = node.name || "";
        const nameToken = this.findNameToken(node);
        return {
            kind: "variable",
            name,
            visibility,
            isConstant,
            isProperty,
            /*
             * typeName у узла ставит parser и только там, где тип написан: `:
             * Тип`, ключевые слова ARRAY/FILE/RECORD, объект ошибки в ONERROR.
             * Иначе тип берётся из инициализатора — и декларацией не считается.
             */
            typeName: node.typeName
                ? normalizeType(node.typeName)
                : inferInitializerType(node),
            typeIsDeclared: !!node.typeName,
            value: initializerText(this.source, node),
            start: nameToken?.start ?? node.start,
            end: nameToken?.end ?? node.end,
            selectionStart: nameToken?.start ?? node.start,
            selectionEnd: nameToken?.end ?? node.end,
            startLine: nameToken?.line ?? 0,
            startCharacter: nameToken?.character ?? 0,
            endLine: nameToken?.endLine ?? 0,
            endCharacter: nameToken?.endCharacter ?? name.length,
            children: []
        };
    }

    private findNameToken(node: IRslSyntaxNode): IRslToken | undefined {
        const name = normalizeIdentifier(node.name || "");
        const firstIndex = lowerBoundTokenIndex(this.tokens, node.start);

        for (let index = firstIndex; index < this.tokens.length; index++) {
            const token = this.tokens[index];

            if (token.start > node.end) {
                break;
            }
            if (
                token.end <= node.end &&
                token.kind === "identifier" &&
                normalizeIdentifier(token.value) === name
            ) {
                return token;
            }
        }

        return undefined;
    }

    private readsArguments(node: IRslSyntaxNode): boolean {
        for (
            let at = lowerBoundTokenIndex(this.tokens, node.start);
            at < this.tokens.length && this.tokens[at].start < node.end;
            at++
        ) {
            if (isArgumentReader(this.tokens[at])) {
                return true;
            }
        }

        return false;
    }

    private parameterText(node: IRslSyntaxNode): string {
        return node.parameterListStart !== undefined &&
            node.parameterListEnd !== undefined
            ? this.source.substring(
                node.parameterListStart,
                node.parameterListEnd
            )
            : "";
    }

    private append(
        roots: IRslDeclarationDescriptor[],
        parent: IRslDeclarationDescriptor | undefined,
        descriptor: IRslDeclarationDescriptor
    ): void {
        if (!descriptor.name) {
            return;
        }
        if (parent) {
            parent.children.push(descriptor);
        } else {
            roots.push(descriptor);
        }
    }
}

function isSpecialVariableName(name: string): boolean {
    return /^\{[^}\r\n]+\}$/u.test(name);
}

function nodeVisibility(node: IRslSyntaxNode): RslSymbolVisibility {
    return node.modifier === "local"
        ? "local"
        : node.modifier === "private"
            ? "private"
            : "public";
}

function isDeclaration(node: IRslSyntaxNode): boolean {
    return node.kind === "VariableDeclaration" ||
        node.kind === "ArrayDeclaration" ||
        node.kind === "FileDeclaration" ||
        node.kind === "RecordDeclaration" ||
        node.kind === "MacroDeclaration" ||
        node.kind === "ClassDeclaration";
}

const normalizeType = canonicalTypeName;

/** Пустой тип — это тоже Variant: декларации нет. */
function isVariantTypeName(value: string | undefined): boolean {
    const normalized = normalizeIdentifier(value || "");
    return !normalized || normalized === "variant";
}

function inferInitializerType(node: IRslSyntaxNode): string {
    const first = node.tokens.find(token =>
        node.valueStart !== undefined &&
        node.valueEnd !== undefined &&
        token.start >= node.valueStart &&
        token.end <= node.valueEnd
    );
    if (!first) return "variant";
    if (first.kind === "string" || first.kind === "square") return "string";
    if (first.kind === "number") {
        return numericLiteralType(first.raw) || "variant";
    }
    if (
        first.kind === "identifier" &&
        ["true", "false"].includes(normalizeIdentifier(first.value))
    ) return "bool";
    return "variant";
}

function initializerText(
    source: string,
    node: IRslSyntaxNode
): string | undefined {
    if (node.valueStart === undefined || node.valueEnd === undefined) {
        return undefined;
    }
    const value = source.substring(node.valueStart, node.valueEnd)
        .replace(/\s+/g, " ")
        .trim();
    return shortValue(value) || undefined;
}

function shortValue(value: string): string {
    return value.length > 120
        ? value.substring(0, cutBefore(value, 117)) + "..."
        : value;
}
