/*
 * Имена макросов и файлов в строках: ExecMacro, ExecMacroFile, Import.
 *
 * Работает по готовым токенам и отвечает, что за имя под курсором и куда оно
 * ведёт. Отсюда же берут список Import файла.
 */

import { rslReceiverOffset, writtenText } from "./analysis/callSiteFacts";
import { withoutOuterParens } from "./language/argumentList";
import {
    isRslImportWord,
    startsRslImportDirective
} from "./language/importDirective";
import { isRslFileName, rslModuleItemName } from "./language/moduleName";
import {
    cachedSignificantTokens,
    IRslToken,
    isAfterDot,
    lexRsl
} from "./parsing/lexer";
import {
    callbackNameFromArgument,
    getProcedureCallbackSpec,
    isPositionalHandlerArgument,
    isProcedureCallbackArgument
} from "./language/procedureCallbackCatalog";

export type DynamicDefinitionKind =
    | "macro"
    | "fileMacro"
    | "file";

export interface IDynamicDefinitionTarget {
    kind: DynamicDefinitionKind;
    macroName?: string;
    moduleName?: string;
}

/**
 * Ссылка на файл модуля в директиве Import.
 *
 * Это ссылка на файл, а не на символ: её разрешает каталог проекта по имени
 * файла, и разбор для неё не нужен. Обычная строка с тем же текстом ссылкой не
 * является — `MsgBox("lib.mac")` остаётся текстом сообщения.
 */
export interface IImportDefinitionTarget {
    kind: "import-file";
    /** Имя, как оно написано в файле: без кавычек и без нормализации. */
    rawText: string;
    /** Имя файла модуля после нормализации: регистр, разделители, расширение. */
    moduleName: string;
    /**
     * Весь фрагмент директивы, включая кавычки.
     *
     * По нему диагностика подчёркивает импорт целиком, а переименование файла
     * заменяет ссылку вместе с кавычками.
     */
    start: number;
    end: number;
    /**
     * Точный диапазон самого имени: кавычки в него не входят.
     *
     * По нему решается, попал ли курсор в ссылку, и по нему же редактор
     * подсвечивает переход. Кавычка частью имени файла не является, и
     * подчёркивать её как ссылку незачем.
     */
    nameStart: number;
    nameEnd: number;
}

interface ICallArgument {
    tokens: readonly IRslToken[];
    stringToken?: IRslToken;
}

interface IParsedCall {
    name: string;
    nameToken: IRslToken;
    arguments: ICallArgument[];
    openIndex: number;
    closeIndex: number;
}

export interface IProcedureReferenceTarget {
    kind: "macro" | "method";
    name: string;
    /** Последнее слово объекта в R2M(object, "Method"). */
    receiverOffset?: number;
}

const DYNAMIC_CALLS: { [name: string]: boolean } = {
    execmacro: true,
    execmacro2: true,
    execmacrofile: true
};

/**
 * Определяет цель перехода для строковых параметров ExecMacro,
 * ExecMacro2 и ExecMacroFile.
 */
export function GetDynamicDefinitionTarget(
    source: string,
    offset: number
): IDynamicDefinitionTarget | undefined {
    return GetDynamicDefinitionTargetFromTokens(
        lexRsl(source || "").tokens,
        offset
    );
}

/** Использует уже готовый lexer-поток и не сканирует документ повторно. */
export function GetDynamicDefinitionTargetFromTokens(
    sourceTokens: IRslToken[],
    offset: number
): IDynamicDefinitionTarget | undefined {
    const tokens = cachedSignificantTokens(sourceTokens);
    const calls = findDynamicCalls(tokens);

    /*
     * Для вложенных вызовов сначала проверяем самый узкий диапазон.
     */
    calls.sort((left, right) =>
        (left.closeIndex - left.openIndex) -
        (right.closeIndex - right.openIndex)
    );

    for (const call of calls) {
        const selectedArgument = findSelectedStringArgument(
            call.arguments,
            offset
        );

        if (selectedArgument < 0) {
            continue;
        }

        if (
            call.name === "execmacro" ||
            call.name === "execmacro2"
        ) {
            if (selectedArgument !== 0) {
                continue;
            }

            const macroName = getStringArgument(call.arguments, 0);

            return macroName
                ? {
                    kind: "macro",
                    macroName
                }
                : undefined;
        }

        if (call.name === "execmacrofile") {
            if (selectedArgument !== 0 && selectedArgument !== 1) {
                continue;
            }

            const moduleName = getStringArgument(call.arguments, 0);

            if (!moduleName) {
                return undefined;
            }

            const macroName = getStringArgument(call.arguments, 1);

            return macroName
                ? {
                    kind: "fileMacro",
                    moduleName,
                    macroName
                }
                : {
                    kind: "file",
                    moduleName
                };
        }
    }

    return undefined;
}

/**
 * Определяет строковое имя callback-процедуры в документированных API RSL.
 * Ссылки вида @Proc обслуживает обычный resolver; здесь нужен именно переход
 * со строки и со второго параметра R2M.
 */
export function GetProcedureReferenceTargetFromTokens(
    sourceTokens: IRslToken[],
    offset: number
): IProcedureReferenceTarget | undefined {
    const tokens = cachedSignificantTokens(sourceTokens);
    const calls = findCalls(tokens, (name, at) =>
        name === "r2m" && !isAfterDot(tokens, at) ||
        !DYNAMIC_CALLS[name] && !!getProcedureCallbackSpec(name)
    ).sort((left, right) =>
        (left.closeIndex - left.openIndex) -
        (right.closeIndex - right.openIndex)
    );

    for (const call of calls) {
        const argumentIndex = findSelectedStringArgument(
            call.arguments,
            offset
        );
        if (argumentIndex < 0) {
            continue;
        }

        const name = getStringArgument(call.arguments, argumentIndex);
        if (!name) {
            continue;
        }

        if (call.name === "r2m" && argumentIndex === 1) {
            const receiverOffset = rslReceiverOffset(
                call.arguments[0].tokens
            );

            return receiverOffset === undefined
                ? undefined
                : { kind: "method", name, receiverOffset };
        }

        if (isProcedureCallbackArgument(call.name, argumentIndex)) {
            return { kind: "macro", name };
        }
    }

    return undefined;
}

/** Имена Macro, фактически переданных как позиционные обработчики. */
export function GetPositionalHandlerNamesFromTokens(
    sourceTokens: IRslToken[]
): Set<string> {
    const tokens = cachedSignificantTokens(sourceTokens);
    const result = new Set<string>();

    for (const call of findCalls(tokens, name =>
        getProcedureCallbackSpec(name)?.positionalHandler === true
    )) {
        for (let index = 0; index < call.arguments.length; index++) {
            if (!isPositionalHandlerArgument(call.name, index)) {
                continue;
            }
            const name = callbackNameFromArgument(call.arguments[index].tokens);
            if (name) {
                result.add(name.trim().toLowerCase());
            }
        }
    }

    return result;
}

/**
 * Определяет модуль Import, на имени которого находится курсор.
 *
 * Поддерживаются:
 *
 *     Import common, utils;
 *     Import "cards.mac";
 *     Import folder\payments;
 */
export function GetImportDefinitionTarget(
    source: string,
    offset: number
): IImportDefinitionTarget | undefined {
    return GetImportDefinitionTargetFromTokens(
        lexRsl(source || "").tokens,
        offset
    );
}

/** Использует уже готовый lexer-поток и не сканирует документ повторно. */
export function GetImportDefinitionTargetFromTokens(
    sourceTokens: IRslToken[],
    offset: number
): IImportDefinitionTarget | undefined {
    return getImportReferencesFromTokens(sourceTokens).find(reference =>
        reference.nameStart <= offset &&
        offset < reference.nameEnd
    );
}

export function GetDynamicMacroReferencesFromTokens(
    sourceTokens: IRslToken[]
): string[] {
    const tokens = cachedSignificantTokens(sourceTokens);
    const result: string[] = [];

    for (const call of findDynamicCalls(tokens)) {
        if (call.name !== "execmacro" && call.name !== "execmacro2") {
            continue;
        }

        const name = getStringArgument(call.arguments, 0);

        if (name) {
            result.push(name);
        }
    }

    return result;
}

/**
 * Ссылка на файл модуля строкой: первый аргумент ExecMacroFile.
 *
 * Именно первый и именно у этого вызова. Строка, равная имени файла, сама по
 * себе ссылкой не является: MsgBox("lib.mac") — это текст сообщения, и
 * переименование файла не имеет права его менять.
 */
export interface IRslMacroFileReference {
    /** Значение строки без кавычек. */
    value: string;
    /** То же, как написано: обратная черта пути в нём удвоена. */
    written: string;
    /** Место вместе с кавычками; у `"lib" + ".mac"` — всё выражение. */
    start: number;
    end: number;
    /** Строка или первый её кусок. */
    token: IRslToken;
    /** Само слово ExecMacroFile. */
    callee: IRslToken;
}

export function GetMacroFileReferencesFromTokens(
    sourceTokens: IRslToken[]
): IRslMacroFileReference[] {
    const tokens = cachedSignificantTokens(sourceTokens);
    const result: IRslMacroFileReference[] = [];

    for (const call of findDynamicCalls(tokens)) {
        if (call.name !== "execmacrofile") {
            continue;
        }

        const file = call.arguments[0]?.tokens || [];
        const written = writtenText(file);

        if (written !== undefined) {
            result.push({
                value: (file.length === 1 ? file[0].value : written).trim(),
                written,
                start: file[0].start,
                end: file[file.length - 1].end,
                token: file[0],
                callee: call.nameToken
            });
        }
    }

    return result;
}

/** ExecMacroFile с файлом и процедурой, названными целыми строками. */
export interface IRslMacroFileCall {
    /** Само слово ExecMacroFile. */
    name: IRslToken;
    file: string;
    macro: { value: string; token: IRslToken };
}

export function GetMacroFileCallsFromTokens(
    sourceTokens: IRslToken[]
): IRslMacroFileCall[] {
    const result: IRslMacroFileCall[] = [];

    for (const call of findDynamicCalls(cachedSignificantTokens(sourceTokens))) {
        const [file, macro] = call.arguments.map(argument =>
            argument.tokens.length === 1 ? argument.stringToken : undefined);

        if (call.name === "execmacrofile" && file?.value.trim() &&
            macro?.value.trim()) {
            result.push({
                name: call.nameToken,
                file: file.value.trim(),
                macro: { value: macro.value.trim(), token: macro }
            });
        }
    }

    return result;
}

/**
 * Вместо имени файла в `ExecMacroFile(file, "Run")`: какой это файл, станет
 * известно при запуске, а процедуру найти можно и сейчас.
 */
export const RSL_UNKNOWN_FILE_NAME = "*";

/**
 * Имена файлов, на которые файл ссылается строкой.
 *
 * Только имя файла, в нижнем регистре и без пути: каталогу нужен ключ поиска,
 * а точный диапазон правки считается заново по тексту при переименовании.
 */
export function GetMacroFileReferenceNamesFromTokens(
    sourceTokens: IRslToken[]
): string[] {
    const result = new Set<string>();

    for (const call of findDynamicCalls(cachedSignificantTokens(sourceTokens))) {
        const [file, macro] = call.arguments;

        if (call.name !== "execmacrofile" || !file) {
            continue;
        }

        const written = writtenText(file.tokens)?.trim();
        const normalized = (written || "").split("\\").join("/");
        const name = normalized.slice(normalized.lastIndexOf("/") + 1);

        if (name) {
            result.add(name.toLowerCase());
        } else if (!written && macro && writtenText(macro.tokens)) {
            result.add(RSL_UNKNOWN_FILE_NAME);
        }
    }

    return [...result].sort();
}

export function GetImportDefinitionTargetsFromTokens(
    sourceTokens: IRslToken[]
): IImportDefinitionTarget[] {
    return getImportReferencesFromTokens(sourceTokens);
}

/**
 * Возвращает имена файлов из директив Import.
 */
export function GetImportedMacroFiles(source: string): string[] {
    return GetImportedMacroFilesFromTokens(
        lexRsl(source || "").tokens
    );
}

export function GetImportedMacroFilesFromTokens(
    sourceTokens: IRslToken[]
): string[] {
    const result: string[] = [];
    const seen = new Set<string>();

    for (const reference of getImportReferencesFromTokens(sourceTokens)) {
        const normalized = reference.moduleName
            .replace(/\\/g, "/")
            .toLowerCase();

        if (seen.has(normalized)) {
            continue;
        }

        seen.add(normalized);
        result.push(reference.moduleName);
    }

    return result;
}

/*
 * Ссылки Import запоминаются на версию token stream.
 *
 * Их спрашивают несколько проверок диагностики, и каждая заново фильтровала
 * весь поток токенов и заново обходила его. В профиле диагностики это была
 * самая дорогая опознаваемая строка. Ключ — сам массив токенов: каждый lex
 * возвращает новый, поэтому устаревший ответ отдать невозможно.
 */
const importReferencesCache = new WeakMap<
    readonly IRslToken[],
    IImportDefinitionTarget[]
>();

function getImportReferencesFromTokens(
    sourceTokens: IRslToken[]
): IImportDefinitionTarget[] {
    const known = importReferencesCache.get(sourceTokens);

    if (known) {
        return known;
    }

    const references = computeImportReferences(sourceTokens);
    importReferencesCache.set(sourceTokens, references);
    return references;
}

export interface IRslImportReferenceScanner {
    /*
     * Поток, по которому сканер считает индексы шагов.
     *
     * Отдаёт его сам сканер, а не тот, кто его обходит. Прежде поток выбирал
     * вызывающий, и один из двух этапов диагностики подавал полный поток вместо
     * потока значимых токенов. Индексы разъезжались, имена файлов склеивались из
     * чужих токенов, и этот мусор оставался в кэше ссылок Import — после чего
     * Ctrl+Click по `Import "имя.mac";` перестаёт работать до следующего lex.
     */
    readonly tokens: readonly IRslToken[];
    step(token: IRslToken, index: number): void;
    finish(): IImportDefinitionTarget[];
}

/**
 * Поиск директив Import, который можно прервать.
 *
 * Обход значимых токенов сам по себе стоит около пяти миллисекунд на файле
 * 700 КБ — не из-за разбора директив, которых в файле десяток, а из-за самой
 * длины потока. Фоновому расчёту это нельзя делать одним куском, поэтому
 * состояние обхода живёт в замыкании: разобранная директива отмечает, до какого
 * токена дальше идти нечего.
 */
export function createImportReferenceScanner(
    sourceTokens: IRslToken[]
): IRslImportReferenceScanner {
    /* Тот же отфильтрованный поток, что и у остальных: он уже посчитан. */
    const tokens = cachedSignificantTokens(sourceTokens);
    const result: IImportDefinitionTarget[] = [];
    let resumeAt = 0;

    const step = (token: IRslToken, index: number): void => {
        if (
            index < resumeAt ||
            !isRslImportWord(token) ||
            !startsRslImportDirective(tokens[index - 1], tokens[index + 1])
        ) {
            return;
        }

        let current: IRslToken[] = [];

        for (let cursor = index + 1; cursor < tokens.length; cursor++) {
            const part = tokens[cursor];

            if (
                part.kind === "symbol" &&
                (part.raw === "," || part.raw === ";")
            ) {
                addImportReference(current, result);
                current = [];

                if (part.raw === ";") {
                    resumeAt = cursor + 1;
                    return;
                }

                continue;
            }

            /*
             * В повреждённом коде без ; не захватываем следующую
             * директиву Import как часть имени предыдущего файла.
             */
            if (current.length > 0 && isRslImportWord(part)) {
                addImportReference(current, result);
                resumeAt = cursor;
                return;
            }

            current.push(part);
        }

        /* Директива не закрыта до конца файла: дальше искать нечего. */
        addImportReference(current, result);
        resumeAt = tokens.length;
    };

    return {
        tokens,
        step,
        finish: () => {
            importReferencesCache.set(sourceTokens, result);

            return result;
        }
    };
}

function computeImportReferences(
    sourceTokens: IRslToken[]
): IImportDefinitionTarget[] {
    const scanner = createImportReferenceScanner(sourceTokens);
    const tokens = cachedSignificantTokens(sourceTokens);

    for (let index = 0; index < tokens.length; index++) {
        scanner.step(tokens[index], index);
    }

    return scanner.finish();
}

function addImportReference(
    tokens: IRslToken[],
    result: IImportDefinitionTarget[]
): void {
    if (tokens.length === 0) {
        return;
    }

    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    let raw: string;
    let nameStart = first.start;
    let nameEnd = last.end;

    if (tokens.length === 1 && first.kind === "string") {
        /*
         * Разбор написания общий на всех пятерых: см. language/moduleName.
         *
         * Значение строки от лексера здесь не годится — обратная косая черта
         * понята им как escape, и `"sub\lib.mac"` превращается в `sublib.mac`.
         * Исходный текст тоже не годится: в проекте такие пути пишут удвоенным
         * слешем, и `"..\\user\\lib.mac"` оставался с обоими.
         */
        raw = rslModuleItemName([first]);
        nameStart = first.start + 1;
        nameEnd = last.end - 1;
    } else {
        raw = rslModuleItemName(tokens);
    }

    if (!raw) {
        return;
    }

    const value = isRslFileName(raw) ? raw : raw + ".mac";

    result.push({
        kind: "import-file",
        rawText: raw,
        moduleName: value,
        start: first.start,
        end: last.end,
        nameStart,
        nameEnd
    });
}

/**
 * Имя модуля для человека: `osfile.d32`, а не `osfile.d32.mac` — к чужому
 * расширению `.mac` дописывает разбор.
 */
export function importTitle(
    { moduleName, rawText }: Pick<IImportDefinitionTarget, "moduleName" | "rawText">
): string {
    return /\.(?:d32|dlm|rsm)$/iu.test(rawText) ? rawText : moduleName;
}

function findDynamicCalls(tokens: IRslToken[]): IParsedCall[] {
    return findCalls(
        tokens,
        /* `obj.ExecMacroFile(…)` — метод объекта, а не запуск файла. */
        (name, at) => !!DYNAMIC_CALLS[name] && !isAfterDot(tokens, at)
    );
}

function findCalls(
    tokens: IRslToken[],
    accepts: (name: string, at: number) => boolean
): IParsedCall[] {
    const result: IParsedCall[] = [];

    for (let index = 0; index < tokens.length - 1; index++) {
        const nameToken = tokens[index];
        const openToken = tokens[index + 1];

        if (
            nameToken.kind !== "identifier" ||
            openToken.kind !== "symbol" ||
            openToken.raw !== "("
        ) {
            continue;
        }

        const name = nameToken.value.toLowerCase();

        if (!accepts(name, index)) {
            continue;
        }

        const parsed = parseCallArguments(tokens, index + 1);

        if (!parsed) {
            continue;
        }

        result.push({
            name,
            nameToken,
            arguments: parsed.arguments,
            openIndex: openToken.start,
            closeIndex: tokens[parsed.closeIndex].end
        });
    }

    return result;
}

function parseCallArguments(
    tokens: IRslToken[],
    openIndex: number
): { arguments: ICallArgument[]; closeIndex: number } | undefined {
    const result: ICallArgument[] = [];
    let current: IRslToken[] = [];
    let parenthesisDepth = 1;
    let braceDepth = 0;

    for (let index = openIndex + 1; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind === "symbol") {
            if (token.raw === "(") {
                parenthesisDepth++;
                current.push(token);
                continue;
            }

            if (token.raw === ")") {
                parenthesisDepth--;

                if (parenthesisDepth === 0) {
                    if (current.length > 0 || result.length > 0) {
                        result.push(createArgument(current));
                    }

                    return {
                        arguments: result,
                        closeIndex: index
                    };
                }

                current.push(token);
                continue;
            }

            if (token.raw === "{") {
                braceDepth++;
                current.push(token);
                continue;
            }

            if (token.raw === "}" && braceDepth > 0) {
                braceDepth--;
                current.push(token);
                continue;
            }

            if (
                token.raw === "," &&
                parenthesisDepth === 1 &&
                braceDepth === 0
            ) {
                result.push(createArgument(current));
                current = [];
                continue;
            }
        }

        current.push(token);
    }

    return undefined;
}

function createArgument(written: readonly IRslToken[]): ICallArgument {
    const tokens = withoutOuterParens(written);

    return {
        tokens,
        stringToken:
            tokens.length === 1 && tokens[0].kind === "string"
                ? tokens[0]
                : undefined
    };
}

function findSelectedStringArgument(
    argumentsList: ICallArgument[],
    offset: number
): number {
    for (let index = 0; index < argumentsList.length; index++) {
        const token = argumentsList[index].stringToken;

        if (
            token &&
            token.start <= offset &&
            offset <= token.end
        ) {
            return index;
        }
    }

    return -1;
}

function getStringArgument(
    argumentsList: ICallArgument[],
    index: number
): string {
    if (
        index < 0 ||
        index >= argumentsList.length ||
        !argumentsList[index].stringToken
    ) {
        return "";
    }

    return argumentsList[index].stringToken!.value.trim();
}
