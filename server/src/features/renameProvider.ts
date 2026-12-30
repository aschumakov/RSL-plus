/*
 * Переименование символа (F2): допустимо ли имя и какие места править.
 *
 * Здесь правки и конфликты имён в своём файле; места по проекту даёт поиск
 * ссылок, чужие файлы проверяет renameConflicts.
 */

import type { Range, WorkspaceEdit } from "vscode-languageserver";

import {
    findRslReferencesInWorkspace,
    type RslReferenceDoubts
} from "../analysis/references";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import type {
    RslReferenceShardStore
} from "../analysis/referenceShards";
import { isReservedWord } from "../language/rslLanguageReference";
import { sameUri } from "../core/identity/uriKey";
import { uriFileName } from "../core/uriFileName";
import {
    isAfterDot,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import {
    RSL_BUILTIN_URI,
    type RslScopeResolver
} from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

/** Переименование невозможно: причину нужно показать пользователю. */
export class RslRenameRefusal extends Error {}

export interface IRslPrepareRenameResult {
    range: Range;
    placeholder: string;
}

export function prepareRslRename(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    offset: number
): IRslPrepareRenameResult | null {
    const resolved = resolver.resolveAt(module.uri, module.symbolTree, offset);
    if (!resolved || resolved.uri === RSL_BUILTIN_URI) {
        return null;
    }
    return {
        range: {
            start: {
                line: resolved.token.line,
                character: resolved.token.character
            },
            end: {
                line: resolved.token.endLine,
                character: resolved.token.endCharacter
            }
        },
        placeholder: resolved.token.value
    };
}

export async function buildRslRenameEdit(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    referenceIndex: ReferenceIndex,
    offset: number,
    newName: string,
    isCancelled: () => boolean = () => false,
    /* Постоянные записи о ссылках, если сервер их ведёт. */
    referenceShards?: RslReferenceShardStore
): Promise<WorkspaceEdit | null> {
    const target = resolver.resolveAt(module.uri, module.symbolTree, offset);
    if (
        !target ||
        target.uri === RSL_BUILTIN_URI ||
        !isValidRename(target.symbol.name, newName)
    ) {
        return null;
    }
    const uncertain: RslReferenceDoubts = new Map();
    const locations = await findRslReferencesInWorkspace(
        index,
        resolver,
        referenceIndex,
        module.uri,
        offset,
        true,
        isCancelled,
        referenceShards,
        uncertain
    );
    if (isCancelled() || locations.length === 0) {
        return null;
    }
    if (uncertain.size > 0) {
        /*
         * Файл без своего Import получает имя от того, кто его подключил, а
         * подключают его по-разному: под одной программой вызов ведёт сюда,
         * под другой — к одноимённой процедуре другого модуля. Переименовав
         * такой вызов, правка сломала бы второй запуск. То же со строкой
         * `ExecMacro("Calc")`, когда подключены два модуля с Calc.
         */
        const [[uri, doubt]] = [...uncertain].sort();
        const place = `${target.symbol.name} в ${uriFileName(uri)}`;

        throw new RslRenameRefusal(doubt === "importers"
            ? `Вызов ${place} может ` +
                "вести и к одноимённой процедуре другого модуля: подключены " +
                "оба, файл подключают из разных мест или подключающих " +
                "слишком много, чтобы проверить всех"
            : doubt === "file"
                ? `ExecMacroFile запускает ${place} из файла, чьё имя ` +
                    "известно только при запуске: возможно, эту процедуру"
                : `${place} стоит внутри With: это может быть и член ` +
                    "объекта With, и внешнее имя");
    }
    const changes: NonNullable<WorkspaceEdit["changes"]> = {};
    for (const location of locations) {
        (changes[location.uri] ||= []).push({
            range: location.range,
            newText: newName
        });
    }
    return { changes };
}

/**
 * Причина, по которой переименование выполнять нельзя, или undefined.
 *
 * Проверяется ДО правок: Rename меняет файлы, и обнаружить конфликт после — это
 * уже испорченный код. Проверка та же, что у диагностики повторных объявлений:
 * конфликтом считается имя, занятое в ТОЙ ЖЕ области. Одноимённые объявления в
 * разных Macro и пара глобальное/локальное конфликтом не являются — RSL их
 * допускает, и запрещать их здесь значило бы запрещать больше, чем язык.
 *
 * Имя из импортированного модуля здесь не проверяется намеренно: оно даёт не
 * ошибку, а неоднозначную ссылку, о которой отдельно сообщает ambiguous-reference
 * — решение остаётся за автором.
 */
export function findRslRenameConflict(
    module: IIndexedModule,
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    offset: number,
    newName: string
): string | undefined {
    if (!isValidRslIdentifier(newName)) {
        return `«${newName}» не является допустимым именем RSL`;
    }

    if (isReservedWord(newName)) {
        return `«${newName}» — зарезервированное слово RSL`;
    }

    const target = resolver.resolveAt(module.uri, module.symbolTree, offset);

    if (!target || target.uri === RSL_BUILTIN_URI) {
        return undefined;
    }

    if (!isValidRename(target.symbol.name, newName)) {
        return target.symbol.name.startsWith("{")
            ? "Общесистемная спецпеременная не может стать обычным именем"
            : "Обычное имя не может стать общесистемной спецпеременной";
    }

    if (sameName(target.symbol.name, newName)) {
        /* Меняется только регистр: имя для RSL то же самое. */
        return undefined;
    }

    /* Область ищется там, где символ объявлен, а не там, где нажали F2. */
    const owner = sameUri(target.uri, module.uri)
        ? module
        : index.getModule(target.uri);

    if (!owner) {
        return undefined;
    }

    const scope = findDeclaringScope(owner.symbolTree, target.symbol) ||
        owner.symbolTree;
    const taken = declaredIn(scope, newName, target.symbol);

    if (taken) {
        return owner === module
            ? `В этой же области уже объявлено имя ${taken.name}`
            : `Имя ${taken.name} уже объявлено в ${uriFileName(owner.uri)}`;
    }

    return scope === owner.symbolTree || owner !== module
        ? undefined
        : capturedName(module, resolver, scope, newName);
}

/**
 * Местное имя закрыло бы внешнее, которым эта же область уже пользуется.
 *
 * `Var total;` нельзя назвать Calc, если рядом вызывают функцию Calc.
 */
function capturedName(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    scope: RslSymbol,
    newName: string
): string | undefined {
    const wanted = normalizeIdentifier(newName);
    const tokens = module.syntax.tokens;

    for (
        let at = lowerBoundTokenIndex(tokens, scope.range.start);
        at < tokens.length && tokens[at].start < scope.range.end;
        at++
    ) {
        const token = tokens[at];

        if (
            token.kind !== "identifier" ||
            normalizeIdentifier(token.value) !== wanted ||
            token.start === scope.selectionRange.start ||
            isAfterDot(tokens, at)
        ) {
            continue;
        }

        const used = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            token.start
        );

        /* Не нашлось — имя даёт подключивший файл либо запуск. */
        if (!(
            used && sameUri(used.uri, module.uri) &&
            /* Сама процедура объявлена снаружи: её рекурсивный вызов тоже. */
            used.symbol.id !== scope.id &&
            used.symbol.range.start >= scope.range.start &&
            used.symbol.range.end <= scope.range.end
        )) {
            return `Имя ${newName} здесь уже используется: ` +
                `строка ${token.line + 1}, объявлено вне этой области`;
        }
    }

    return undefined;
}

function sameName(left: string, right: string): boolean {
    return normalizeIdentifier(left) === normalizeIdentifier(right);
}

function declaredIn(
    scope: RslSymbol,
    name: string,
    except?: RslSymbol
): RslSymbol | undefined {
    const wanted = normalizeIdentifier(name);

    return scope.children.find(child =>
        child !== except && normalizeIdentifier(child.name) === wanted);
}

/** Область, в которой символ объявлен непосредственно. */
function findDeclaringScope(
    scope: RslSymbol,
    target: RslSymbol
): RslSymbol | undefined {
    if (scope.children.includes(target)) {
        return scope;
    }

    for (const child of scope.children) {
        if (child.isContainer) {
            const found = findDeclaringScope(child, target);

            if (found) {
                return found;
            }
        }
    }

    return undefined;
}

export function isValidRslIdentifier(value: string): boolean {
    return /^\{[^}\r\n]+\}$/u.test(value) ||
        /^[A-Za-zА-Яа-яЁё_][A-Za-zА-Яа-яЁё0-9_]{0,79}$/u.test(value);
}

function isValidRename(oldName: string, newName: string): boolean {
    if (!isValidRslIdentifier(newName)) {
        return false;
    }
    /* Смена семейства сделала бы локальное имя глобальным SPNAME и наоборот. */
    return oldName.startsWith("{") === newName.startsWith("{");
}
