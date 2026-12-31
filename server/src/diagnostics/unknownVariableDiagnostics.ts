/*
 * Имя, которого нигде нет: ни в файле, ни в Import, ни у платформы.
 *
 * Межфайловая фаза: ждёт, пока прочитаны все Import. Присваивание
 * необъявленной переменной проверяет undeclaredAssignmentDiagnostics.
 */

import { RslTypeEngine } from "../analysis/typeEngine";
import {
    CompletionItemKind,
    Diagnostic,
    DiagnosticSeverity
} from "vscode-languageserver";

import { RslImporterNames } from "../analysis/imports/importerNames";
import {
    isFullyKnownImportContext,
    type RslImportContextCompleteness
} from "../analysis/importContextState";
import {
    createWorkSlice,
    runSteps,
    runStepsChunked,
    type IRslWorkSlice
} from "../core/timeSlice";
import {
    isSymbolToken,
    normalizeIdentifier,
    previousCodeTokenIndex,
    type IRslToken
} from "../parsing/lexer";
import {
    collectRslDeclarationStarts,
    collectRslFileRecordRanges,
    collectRslImportRanges,
    createRslAssignmentCheckFacts,
    enclosingRslClassScope,
    isInsideRslImport,
    isInsideVarScope,
    isRslDeclaredVariableName,
    isRslExpressionIdentifier,
    isRslSimpleAssignmentTarget,
    readKnownGlobals,
    rslScopePathAt
} from "./nameCheckScopes";

/* Реэкспорт: список известных имён читают и другие проверки. */
export { readKnownGlobals };
import {
    createRslMemberChecker,
    type IRslMemberFinding
} from "./unknownMemberDiagnostics";
import { rslClassAncestry } from "./undeclaredAssignmentDiagnostics";
import type { RslScopeResolver } from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Неразрешённые идентификаторы: всё, чему в файле не нашлось объявления.
 *
 * Компилятор RSL разрешает имена ещё и из RSM, DLM, встроенных модулей и
 * собственного контекста сборки, которых в workspace нет вообще: отсутствие
 * объявления в проекте само по себе не означает, что имени не существует.
 * Поэтому проверка идёт в межфайловой фазе и включается сознательно.
 *
 *   off    — не проверять;
 *   safe   — по умолчанию: этой проверки нет вовсе, работает соседняя, про
 *            необъявленную переменную слева от «=» (см.
 *            undeclaredAssignmentDiagnostics);
 *   strict — все неразрешённые имена; пользователь берёт неполный контекст
 *            на себя.
 *
 * Режим audit не публикует Problems, а собирает отчёт: на реальном репозитории
 * макросов правило надо сначала прогнать и посмотреть на ложные срабатывания, а
 * не включать по умолчанию.
 */
export type RslUnknownVariablesMode = "off" | "safe" | "strict";

export interface IRslUnknownVariableOptions {
    mode: RslUnknownVariablesMode;
    /**
     * Сколько находок нужно вызывающему.
     *
     * Обход прекращается на этом числе. Без него проверка проходила весь поток
     * токенов и копила все находки, а лишнее отбрасывалось уже после: на файле
     * 709 КБ с 30 тысячами неизвестных имён это 234 мс работы, из которой в
     * Problems попадали первые двести.
     *
     * Audit-режиму нужен полный отчёт, поэтому он передаёт Infinity.
     */
    limit?: number;
    /**
     * Расчёт больше не нужен: файл покинули или изменили.
     *
     * Проверяется раз в CANCEL_CHECK_INTERVAL токенов. Между порциями внешнего
     * расчёта управление уже возвращалось event loop, поэтому к этому моменту
     * состояние действительно могло измениться.
     */
    isCancelled?(): boolean;
    /**
     * Файл со списком известных глобальных переменных, процедур и классов.
     *
     * Одно имя на строку; `#` начинает комментарий. Такой файл — единственный
     * способ рассказать расширению про имена, которые компилятор берёт извне
     * workspace: без него правило в strict неизбежно ругается на них.
     */
    knownGlobalsFile?: string;
    /**
     * Проверять состав полностью известных классов.
     *
     * Идёт тем же обходом токенов: имена после точки этот обход и так
     * встречает, отдельного прохода по файлу не появляется. Настройка своя
     * (unknownMembers), поэтому проверка членов работает и при mode = safe.
     */
    checkMembers?: boolean;
    /**
     * Проверять базы классов: от настройки членов это не зависит.
     * По умолчанию — вместе с именами, то есть в strict.
     */
    checkBases?: boolean;
}

/** Причина, по которой имя признано неразрешённым. */
export type RslUnknownVariableReason =
    | "no-declaration"
    | "incomplete-context";

export interface IRslUnknownVariableFinding {
    uri: string;
    /**
     * Члена у класса нет; член — метод, а ему присваивают; база класса.
     * Пусто — обычное имя.
     */
    kind?: "member" | "method" | "base";
    /** Класс получателя: только у находок о членах. */
    className?: string;
    /** Члена нет наверняка: см. IRslMemberFinding. */
    isCertain?: boolean;
    name: string;
    start: number;
    end: number;
    line: number;
    character: number;
    /** Имя ближайшей области: Macro, метод или класс; пусто для модуля. */
    scope: string;
    /** Есть ли в этом файле хотя бы одно явное VAR. */
    hasExplicitVar: boolean;
    importContext: RslImportContextCompleteness;
    reason: RslUnknownVariableReason;
}

export function normalizeUnknownVariablesMode(
    value: unknown
): RslUnknownVariablesMode {
    if (value === "off" || value === "safe" || value === "strict") {
        return value;
    }

    /*
     * Значение по умолчанию — safe.
     *
     * Настройка может не дойти до сервера вовсе: старый клиент её не
     * присылает. Тогда действует то же значение, что и в окне параметров, —
     * иначе проверка была бы включена в интерфейсе и выключена на деле.
     */
    return "safe";
}

/**
 * Кандидаты на «неразрешённое имя» — без публикации.
 *
 * Один и тот же обход используют и диагностика, и audit-отчёт: иначе отчёт
 * описывал бы не то правило, которое потом включат.
 */
export function collectUnknownVariables(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    options: IRslUnknownVariableOptions
): IRslUnknownVariableFinding[] {
    const steps = unknownVariableSteps(module, resolver, options);
    return runSteps(steps);
}

/**
 * Тот же обход порциями.
 *
 * Нужен audit-режиму: ему требуются ВСЕ находки, а полный проход по файлу в
 * 700 КБ с тридцатью тысячами неизвестных имён занимает секунды — каждое имя
 * разрешается по всем правилам видимости. Одним куском такая работа держала бы
 * event loop, а значит и все интерактивные запросы.
 */
export async function collectUnknownVariablesChunked(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    options: IRslUnknownVariableOptions,
    slice: IRslWorkSlice = createWorkSlice()
): Promise<IRslUnknownVariableFinding[]> {
    const steps = unknownVariableSteps(module, resolver, options);
    return runStepsChunked(steps, slice);
}

/**
 * Один обход, два способа исполнения: см. semanticTokenSteps.
 *
 * Генератор отдаёт управление на тех же границах, где проверяется отмена, —
 * порционный вызов вставляет туда паузу, синхронный просто прокручивает.
 */
function* unknownVariableSteps(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    options: IRslUnknownVariableOptions
): Generator<void, IRslUnknownVariableFinding[], void> {
    /*
     * Имена проверяет только strict.
     *
     * safe — это другая проверка, «переменная не объявлена в текущей области»:
     * она смотрит одни цели присваивания и живёт в локальной фазе.
     */
    const checkNames = options.mode === "strict";
    const members = options.checkMembers
        ? createRslMemberChecker({
            module,
            resolver,
            imports: module.imports,
            /*
             * Полноту состава прикладного класса заявляет каталог, а не
             * догадка по наличию файла: часть модулей описана в справке
             * прозой, и отсутствие члена там ничего не доказывает.
             */
            platformMembersComplete: key =>
                resolver.platformModuleCatalog?.membersComplete(key) === true,
            /*
             * Тип получателя-цепочки — общим слоем. Своего разбора звеньев
             * у проверки нет и быть не должно: он один на всех.
             */
            receiverTypeAt: offset => {
                const type = memberTypes(resolver)
                    .resolveReceiverType(module.uri, offset);

                return type.kind === "class" ? type.name : "";
            }
        })
        : undefined;

    /* Обходить файл ради одних баз незачем, если их в нём нет. */
    const checkBases = (options.checkBases ?? checkNames) &&
        hasBaseClass(module.symbolTree);

    if (!checkNames && !members && !checkBases) {
        return [];
    }

    const state = resolver.getImportContextState(module.uri);
    const tokens = module.syntax.tokens;
    /*
     * Области с VAR — чтобы не сказать об одном присваивании дважды.
     *
     * Простая цель присваивания в такой области принадлежит проверке
     * «переменная не объявлена»: она отвечает точнее — называет
     * нарушенное правило области, а не отсутствие идентификатора. Обе
     * работают в strict, поэтому здесь такие имена пропускаются.
     */
    const facts = checkNames
        ? createRslAssignmentCheckFacts(module, options.knownGlobalsFile)
        : undefined;
    const known = readKnownGlobals(options.knownGlobalsFile);
    const declarationStarts = collectRslDeclarationStarts(module);
    const importRanges = collectRslImportRanges(module);
    /*
     * Объявления FILE и RECORD: внутри них имён-выражений нет —
     * см. collectRslFileRecordRanges.
     */
    const fileRanges = collectRslFileRecordRanges(module);
    const result: IRslUnknownVariableFinding[] = [];
    const contextKnown = isFullyKnownImportContext(state);
    const reason: RslUnknownVariableReason = contextKnown
        ? "no-declaration"
        : "incomplete-context";
    const limit = options.limit ?? Number.POSITIVE_INFINITY;

    if (limit <= 0) {
        return [];
    }

    /*
     * Указатель по диапазонам Import вместо поиска по всем для каждого имени.
     *
     * Диапазоны отсортированы, токены тоже, поэтому достаточно двигать один
     * указатель вперёд. Раньше на каждый идентификатор перебирались все Import
     * файла — на файле с двумя десятками Import это перебор длиной в два
     * десятка на каждое имя.
     */
    let importIndex = 0;
    let fileIndex = 0;
    /* Имена от подключивших: состав проекта читается по первому вопросу. */
    let importerNames: RslImporterNames | undefined;
    const fromImporters = new Map<string, boolean>();
    const importers = (): RslImporterNames =>
        importerNames ||= new RslImporterNames(
            resolver.workspaceIndex, resolver.platformModuleCatalog
        );
    const comesFromImporters = (name: string): boolean => {
        const index = resolver.workspaceIndex;
        const key = normalizeIdentifier(name);
        let found = fromImporters.get(key);

        if (found === undefined) {
            found = index.ensureImportersKnown() &&
                importers().comesFromEveryImporter(module.uri, name);
            fromImporters.set(key, found);
        }

        return found;
    };
    /* Все ли базы класса видны: спрашивается на каждую находку в нём. */
    const knownAncestry = new Map<RslSymbol, boolean>();

    for (let index = 0; index < tokens.length; index++) {
        if (index % CANCEL_CHECK_INTERVAL === 0 && index > 0) {
            /* Пауза перед проверкой отмены: см. semanticTokenSteps. */
            yield;

            if (options.isCancelled?.()) {
                return result;
            }
        }

        const token = tokens[index];

        while (
            importIndex < importRanges.length &&
            importRanges[importIndex].end < token.start
        ) {
            importIndex++;
        }

        while (
            fileIndex < fileRanges.length &&
            fileRanges[fileIndex].end < token.start
        ) {
            fileIndex++;
        }

        if (token.kind !== "identifier" ||
            isInsideRslImport(importRanges, importIndex, token) ||
            isInsideRslImport(fileRanges, fileIndex, token)) {
            continue;
        }

        const receiver = receiverBeforeDot(tokens, index);

        if (receiver) {
            /*
             * Имя после точки — член объекта. Искать его среди объявлений
             * файла бессмысленно, а проверить состав класса можно — но
             * только когда класс известен целиком.
             */
            const found = members?.check(tokens, index, receiver);

            /*
             * Незаконченное `obj.` в конце строки — обычное состояние при
             * наборе, и имя под ним может к нему не относиться. Сказать
             * «такого члена нет» нельзя, а метод, которому присваивают, у
             * класса есть: совпасть случайно он не мог.
             */
            if (found && (found.assignsMethod ||
                tokens[index - 1].line === token.line)) {
                result.push(memberFinding(module.uri, found, state));

                if (result.length >= limit) {
                    return result;
                }
            }

            continue;
        }

        /*
         * Имя базы ищется снаружи класса, и неизвестная база — ошибка сама
         * по себе. Поэтому оно проверяется и без strict, но только когда
         * видно всё, откуда класс мог прийти.
         */
        const isBase = isBaseClassName(tokens, index);

        if (isBase ? !contextKnown || !checkBases : !checkNames) {
            continue;
        }

        if (
            !isRslExpressionIdentifier(tokens, index, declarationStarts) ||
            known.has(normalizeIdentifier(token.value))
        ) {
            continue;
        }

        if (facts) {
            /*
             * Объявление есть в самом файле — сообщать не о чем.
             *
             * Разрешение имени по позиции этого не покрывает: VAR ниже
             * использования и переменная заголовка `for (i = 0; …)` им не
             * находятся, а объявлениями являются. О порядке говорит
             * проверка «использование выше объявления».
             */
            if (isRslDeclaredVariableName(facts, token.start, token.value)) {
                continue;
            }

            /* Простая цель присваивания — дело точной проверки. */
            if (
                facts.varScopes.length > 0 &&
                isInsideVarScope(facts.varScopes, token.start) &&
                isRslSimpleAssignmentTarget(tokens, index)
            ) {
                continue;
            }
        }

        /*
         * Имя даёт ядро, или его модуль известен справке. О втором говорит
         * platform-module-not-imported — и говорит точнее: называет модуль.
         */
        if (
            resolver.platformModuleCatalog?.isKernelName(token.value) ||
            resolver.platformModuleCatalog
                ?.modulesDescribing(token.value).length === 1
        ) {
            continue;
        }

        if (resolver.resolveAt(module.uri, module.symbolTree, token.start)) {
            continue;
        }

        if (isBase
            ? !importers().isNowhere(module.uri, token.value)
            : comesFromImporters(token.value)) {
            continue;
        }

        const enclosing = !isBase && facts &&
            enclosingRslClassScope(facts, token.start);

        if (enclosing) {
            let basesKnown = knownAncestry.get(enclosing);

            if (basesKnown === undefined) {
                basesKnown = rslClassAncestry(module, resolver, enclosing)
                    .complete;
                knownAncestry.set(enclosing, basesKnown);
            }

            /* База не видна: имя может быть унаследовано от неё. */
            if (!basesKnown) {
                continue;
            }
        }

        result.push({
            uri: module.uri,
            kind: isBase ? "base" : undefined,
            isCertain: isBase,
            name: token.value,
            start: token.start,
            end: token.end,
            line: token.line,
            character: token.character,
            /*
             * Имя области берётся из индекса, а не обходом дерева.
             *
             * Прежний rslScopeNameAt искал вложенную область перебором детей:
             * у модуля с четырьмя тысячами процедур это четыре тысячи
             * сравнений на КАЖДУЮ находку. По профилю на него уходило 64%
             * времени строгого режима — он и давал сверхлинейный рост.
             */
            scope: facts ? rslScopePathAt(facts, token.start) : "",
            hasExplicitVar: true,
            importContext: state.completeness,
            reason
        });

        if (result.length >= limit) {
            return result;
        }
    }

    return result;
}

/**
 * Как часто проверяется отмена: раз в тысячу токенов.
 *
 * На каждом токене проверка заметна на файле в сотни килобайт, а раз в тысячу —
 * нет: отклик на отмену остаётся внутри одной-двух миллисекунд работы.
 */
const CANCEL_CHECK_INTERVAL = 1000;

export function buildUnknownVariableDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    options: IRslUnknownVariableOptions
): Diagnostic[] {
    return collectUnknownVariables(module, resolver, options).map(finding => ({
        severity: finding.isCertain
            ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        range: {
            start: { line: finding.line, character: finding.character },
            end: {
                line: finding.line,
                character: finding.character + (finding.end - finding.start)
            }
        },
        /*
         * Формулировка компилятора, а не своя. Неизвестным здесь может
         * оказаться и вызов процедуры, и имя класса: `MissingProc()` — не
         * переменная, а компилятор на всё это отвечает «неопределенный
         * идентификатор».
         */
        ...codeAndMessage(finding),
        source: "RSL parser",
        data: {
            start: finding.start,
            end: finding.end,
            name: finding.name
        }
    }));
}

function codeAndMessage(
    { kind, name, className }: IRslUnknownVariableFinding
): { code: string; message: string } {
    switch (kind) {
        case "member":
            return {
                code: "unknown-member",
                message: `У ${className} нет члена ${name}`
            };
        case "method":
            return {
                code: "assignment-to-method",
                message: `${name} — метод ${className}, присвоить ему ` +
                    "значение нельзя: «присвоение методу объекта»"
            };
        case "base":
            return {
                code: "unknown-base-class",
                message: `Базовый класс ${name} не найден: макрос не ` +
                    "запустится, «неверное имя базового класса»"
            };
        default:
            return {
                code: "unknown-variable",
                message: `Идентификатор ${name} не определён`
            };
    }
}

/** Имя в скобках заголовка: `Class (База) Имя`. */
function isBaseClassName(tokens: readonly IRslToken[], index: number): boolean {
    const bracket = previousCodeTokenIndex(tokens, index);

    return isSymbolToken(tokens[bracket], "(") && normalizeIdentifier(
        tokens[previousCodeTokenIndex(tokens, bracket)]?.value || ""
    ) === "class";
}

/** Получатель перед точкой: имя, к члену которого обращаются. */
function receiverBeforeDot(
    tokens: readonly IRslToken[],
    index: number
): IRslToken | undefined {
    /*
     * Индексы, а не поиск токена в массиве.
     *
     * Прежде здесь стоял tokens.indexOf(dot) — просмотр от начала файла на
     * КАЖДОЕ обращение через точку. На файле с восемью тысячами таких
     * обращений проверка занимала 73 мс вместо 6, и платился этот счёт при
     * каждом пересчёте Problems.
     */
    const dotIndex = previousCodeTokenIndex(tokens, index);
    const dot = dotIndex >= 0 ? tokens[dotIndex] : undefined;

    if (!dot || dot.kind !== "symbol" || dot.raw !== ".") {
        return undefined;
    }

    /*
     * Перед точкой бывает не только имя.
     *
     * `command.Execute().MoooveNext()` — получатель здесь целая
     * цепочка, и кончается она закрывающей скобкой. Прежде поиск
     * получателя на этом останавливался, и такие обращения не
     * проверялись вовсе. Разбирать цепочку здесь незачем — это
     * сделает общий слой, — но признать её получателем надо.
     */
    const receiverIndex = previousCodeTokenIndex(tokens, dotIndex);
    const receiver = receiverIndex >= 0
        ? tokens[receiverIndex]
        : undefined;

    /*
     * Перенос строки у точки обращения не прерывает — как и в
     * readRslAccessChain. Кроме `End.`: такое в рабочих
     * макросах есть, и имя под ним — следующий оператор.
     */
    if (receiver?.kind === "identifier" &&
        BLOCK_WORDS.has(normalizeIdentifier(receiver.value))) {
        return undefined;
    }

    /*
     * Имя — простой получатель; закрывающая скобка — конец цепочки вида
     * `command.Execute()`. Что там за цепочка, здесь не разбирается: тип
     * такого получателя спросит общий слой.
     */
    return receiver?.kind === "identifier" || isSymbolToken(receiver, ")")
        ? receiver
        : undefined;
}

/** Слова, после которых точка — опечатка, а не обращение к члену. */
const BLOCK_WORDS = new Set(["end", "else"]);

/** Наследует ли в файле хоть один класс, в том числе вложенный. */
function hasBaseClass(scope: RslSymbol): boolean {
    return scope.children.some(child =>
        child.kind === CompletionItemKind.Class &&
            child.baseClassNames.length > 0 ||
        hasBaseClass(child));
}

function memberFinding(
    uri: string,
    found: IRslMemberFinding,
    state: { completeness: RslImportContextCompleteness }
): IRslUnknownVariableFinding {
    return {
        uri,
        kind: found.assignsMethod ? "method" : "member",
        className: found.className,
        isCertain: found.isCertain,
        name: found.name,
        start: found.start,
        end: found.end,
        line: found.line,
        character: found.character,
        scope: "",
        hasExplicitVar: true,
        importContext: state.completeness,
        reason: "no-declaration"
    };
}

/**
 * Слой типов для проверки состава.
 *
 * Один на пересчёт: у движка свои кэши, и создавать его на каждое
 * обращение через точку значило бы каждый раз начинать с холодного.
 */
let typesResolver: RslScopeResolver | undefined;
let typesEngine: RslTypeEngine | undefined;

function memberTypes(resolver: RslScopeResolver): RslTypeEngine {
    if (!typesEngine || typesResolver !== resolver) {
        typesResolver = resolver;
        typesEngine = new RslTypeEngine(resolver.workspaceIndex, resolver);
    }

    return typesEngine;
}
