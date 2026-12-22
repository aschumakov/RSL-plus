import type { Range, WorkspaceEdit } from "vscode-languageserver";

import { findRslReferencesInWorkspace } from "../analysis/references";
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
    getScopeChain,
    RSL_BUILTIN_URI,
    type RslScopeResolver
} from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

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
    const locations = await findRslReferencesInWorkspace(
        index,
        resolver,
        referenceIndex,
        module.uri,
        offset,
        true,
        isCancelled,
        referenceShards
    );
    if (isCancelled() || locations.length === 0) {
        return null;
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
            isAfterDot(tokens, at)
        ) {
            continue;
        }

        const used = resolver.resolveAt(
            module.uri,
            module.symbolTree,
            token.start
        );

        if (used && !(
            sameUri(used.uri, module.uri) &&
            used.symbol.range.start >= scope.range.start &&
            used.symbol.range.end <= scope.range.end
        )) {
            return `Имя ${newName} здесь уже используется: ` +
                `строка ${token.line + 1}, объявлено вне этой области`;
        }
    }

    return undefined;
}

/**
 * Место, где новое имя попало бы на чужое местное объявление.
 *
 * Функцию из одного файла вызывают в другом, а там рядом уже есть переменная
 * с новым именем: после переименования вызов достался бы ей. Читаются только
 * файлы, где новое имя вообще встречается, — остальные отсеивает индекс.
 */
export async function findRslUsageConflict(
    index: WorkspaceIndex,
    referenceIndex: ReferenceIndex,
    declarationUri: string,
    edit: WorkspaceEdit,
    newName: string,
    isCancelled: () => boolean = () => false
): Promise<string | undefined> {
    const changes = edit.changes || {};
    const closed: string[] = [];
    const check = (uri: string, module: IIndexedModule): string | undefined => {
        for (const { range: { start, end } } of changes[uri]) {
            const offset = module.lex.lineStarts[start.line] + start.character;
            const written = module.source.slice(
                offset,
                module.lex.lineStarts[end.line] + end.character
            );

            /* Сменился только регистр — конфликтовать не с чем. */
            if (sameName(written, newName) || isMemberAt(module, offset)) {
                continue;
            }

            const [root, ...inner] = getScopeChain(module.symbolTree, offset);
            const taken = (sameUri(uri, declarationUri) ? inner : [root, ...inner])
                .map(scope => declaredIn(scope, newName))
                .find(Boolean);

            if (taken) {
                return `Имя ${taken.name} уже объявлено там, где символ ` +
                    `используется: ${uriFileName(uri)}, строка ${start.line + 1}`;
            }
        }

        return undefined;
    };

    for (const uri of Object.keys(changes)) {
        const module = index.getModule(uri);

        if (!module?.isOpen) {
            closed.push(uri);
            continue;
        }

        const conflict = check(uri, module);

        if (conflict) {
            return conflict;
        }
    }

    for (const { uri, source } of await referenceIndex.findCandidates(
        normalizeIdentifier(newName),
        closed,
        isCancelled
    )) {
        const conflict = index.withTransientOpenModule(
            uri,
            source,
            module => check(uri, module)
        );

        if (conflict) {
            return conflict;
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

/** `document.status`: имя после точки местным объявлением не закрывается. */
function isMemberAt(module: IIndexedModule, offset: number): boolean {
    const tokens = module.syntax.tokens;

    return isAfterDot(tokens, lowerBoundTokenIndex(tokens, offset));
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
