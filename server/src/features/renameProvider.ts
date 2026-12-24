import type { Range, TextEdit, WorkspaceEdit } from "vscode-languageserver";

import { findRslReferencesInWorkspace } from "../analysis/references";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import type {
    RslReferenceShardStore
} from "../analysis/referenceShards";
import { isReservedWord } from "../language/rslLanguageReference";
import { sameUri, uriKey } from "../core/identity/uriKey";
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
    const uncertain = new Set<string>();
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
         * такой вызов, правка сломала бы второй запуск.
         */
        const [first] = [...uncertain].sort();

        throw new RslRenameRefusal(
            `Вызов ${target.symbol.name} в ${uriFileName(first)} может ` +
                "вести и к одноимённой процедуре другого модуля: файл " +
                "подключают из разных мест, или подключающих слишком много, " +
                "чтобы проверить всех"
        );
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
    isCancelled: () => boolean = () => false,
    /** С ним проверяется и то, что прежние обращения не сменят владельца. */
    resolver?: RslScopeResolver,
    /** Начало имени в объявлении. */
    declaration?: number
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

    return resolver && declaration !== undefined
        ? capturedUses(
            index, referenceIndex, resolver, declarationUri, declaration,
            edit, newName, isCancelled
        )
        : undefined;
}

/**
 * Обращение, которое уже носит новое имя или переименовано, и после правки
 * поведёт к другому объявлению.
 *
 * `Before` переименовали в `Calc`, а рядом зовут `Calc` из подключённого
 * модуля: теперь этот вызов достанется своей процедуре. То же со встроенной
 * функцией, переменной и методом наследника: `d.Pay()` после переименования
 * `Base.Pay` в `Save` вёл бы к уже существующему `Child.Save`.
 *
 * Файлы с правкой разбираются заново во временных моделях, индекс не
 * меняется. Каталог имён проекта при этом прежний, поэтому файлу, который
 * подключает объявление, новое имя из подключённого модуля не видно: там
 * обращение к чужому объявлению с новым именем считается конфликтом сразу.
 */
async function capturedUses(
    index: WorkspaceIndex,
    referenceIndex: ReferenceIndex,
    resolver: RslScopeResolver,
    declarationUri: string,
    declaration: number,
    edit: WorkspaceEdit,
    newName: string,
    isCancelled: () => boolean
): Promise<string | undefined> {
    const changes = edit.changes || {};
    const wanted = normalizeIdentifier(newName);
    const sources = new Map<string, string>();

    for (const uri of Object.keys(changes)) {
        const module = index.getModule(uri);

        if (module?.isOpen) {
            sources.set(uri, module.source);
        }
    }

    for (const { uri, source } of await referenceIndex.findCandidates(
        wanted,
        Object.keys(changes).filter(uri => !sources.has(uri)),
        isCancelled
    )) {
        sources.set(uri, source);
    }

    /* Объявление проверяется всегда: его правка и есть переименование. */
    if (!sources.has(declarationUri)) {
        const source = index.getModule(declarationUri)?.source;

        if (source !== undefined) {
            sources.set(declarationUri, source);
        }
    }

    if (isCancelled()) {
        return undefined;
    }

    const files = [...sources].map(([uri, source]) => ({
        uri,
        source,
        edits: changes[uri] || [],
        shift: offsetShift(source, changes[uri] || [], newName)
    }));
    const placeOf = (uri: string, found: IResolved | undefined): string =>
        found ? uriKey(found.uri) + "@" + (sameUri(found.uri, uri) ||
            sameUri(found.uri, declarationUri)
            ? String(found.start)
            : found.id) : "-";
    /* До правки: куда ведёт каждое обращение с новым именем. */
    const before = new Map<string, string[]>();

    for (const file of files) {
        before.set(file.uri, index.withTransientOpenModule(
            file.uri, file.source, module =>
                namedUses(module, wanted).map(at =>
                    placeOf(file.uri, resolvedAt(resolver, module, at)))));
    }

    const target = "" + uriKey(declarationUri) + "@" +
        String(shiftOf(files, declarationUri, declaration));

    return withTransientModules(index, files.map(file => ({
        uri: file.uri,
        source: applyTextEdits(file.source, file.edits)
    })), () => {
        for (const file of files) {
            const module = index.getModule(file.uri);

            if (!module) {
                continue;
            }

            const was = before.get(file.uri) || [];
            let old = 0;

            for (const at of namedUses(module, wanted)) {
                const token = module.syntax.tokens[at];
                const renamed = file.shift.renamed.has(token.start);
                const found = resolvedAt(resolver, module, at);
                const now = placeOf(file.uri, found);
                const expected = renamed
                    ? target
                    : shiftPlace(files, was[old++] || "-");
                /* Чужой модуль с новым именем: каталог об этом не знает. */
                const imported = !renamed && found !== undefined &&
                    !sameUri(found.uri, file.uri) &&
                    !sameUri(found.uri, declarationUri) &&
                    !sameUri(file.uri, declarationUri);

                if (renamed && token.start === file.shift.forward(
                    sameUri(file.uri, declarationUri) ? declaration : -1
                )) {
                    continue;
                }

                /*
                 * Переименованное место в другом файле: каталог имён во
                 * временных моделях прежний, и новое имя там может не
                 * найтись. Конфликт — только если оно нашлось у другого.
                 */
                if (renamed && found === undefined &&
                    !sameUri(file.uri, declarationUri)) {
                    continue;
                }

                if (now !== expected || imported) {
                    return `Имя ${newName} здесь уже занято: ` +
                        `${uriFileName(file.uri)}, строка ${token.line + 1} — ` +
                        "после переименования обращение поведёт к другому " +
                        "объявлению";
                }
            }
        }

        return undefined;
    });
}

interface IResolved {
    uri: string;
    start: number;
    id: string;
}

function resolvedAt(
    resolver: RslScopeResolver,
    module: IIndexedModule,
    at: number
): IResolved | undefined {
    const found = resolver.resolveAt(
        module.uri, module.symbolTree, module.syntax.tokens[at].start
    );

    return found && {
        uri: found.uri,
        start: found.symbol.selectionRange.start,
        id: String(found.symbol.id)
    };
}

/** Обращения с этим именем; после точки — тоже: `d.Save()`. */
function namedUses(module: IIndexedModule, wanted: string): number[] {
    const result: number[] = [];

    module.syntax.tokens.forEach((token, at) => {
        if (
            token.kind === "identifier" &&
            normalizeIdentifier(token.value) === wanted
        ) {
            result.push(at);
        }
    });

    return result;
}

interface IOffsetShift {
    /** Смещения переименованных мест в новом тексте. */
    renamed: Set<number>;
    forward(offset: number): number;
}

/** Где после правки окажется смещение старого текста. */
function offsetShift(
    source: string,
    edits: readonly TextEdit[],
    newName: string
): IOffsetShift {
    const starts = lineStartsOf(source);
    const spans = edits
        .map(({ range }) => ({
            start: starts[range.start.line] + range.start.character,
            end: starts[range.end.line] + range.end.character
        }))
        .sort((left, right) => left.start - right.start);
    const forward = (offset: number): number => {
        let delta = 0;

        for (const span of spans) {
            if (span.start >= offset) {
                break;
            }

            delta += newName.length - (span.end - span.start);
        }

        return offset + delta;
    };

    return {
        renamed: new Set(spans.map(span => forward(span.start))),
        forward
    };
}

function shiftOf(
    files: ReadonlyArray<{ uri: string; shift: IOffsetShift }>,
    uri: string,
    offset: number
): number {
    return files.find(file => sameUri(file.uri, uri))?.shift.forward(offset) ??
        offset;
}

/** Место до правки — в координатах после неё. */
function shiftPlace(
    files: ReadonlyArray<{ uri: string; shift: IOffsetShift }>,
    place: string
): string {
    const at = place.lastIndexOf("@");
    const offset = Number(place.slice(at + 1));
    const file = files.find(item => uriKey(item.uri) === place.slice(0, at));

    return at < 0 || !file || !/^\d+$/u.test(place.slice(at + 1))
        ? place
        : place.slice(0, at + 1) + String(file.shift.forward(offset));
}

function lineStartsOf(source: string): number[] {
    const result = [0];

    for (let at = 0; at < source.length; at++) {
        if (source.charCodeAt(at) === 10) {
            result.push(at + 1);
        }
    }

    return result;
}

function applyTextEdits(source: string, edits: readonly TextEdit[]): string {
    const starts = lineStartsOf(source);
    const offset = (position: { line: number; character: number }): number =>
        starts[position.line] + position.character;
    let result = source;

    for (const item of [...edits].sort((left, right) =>
        offset(right.range.start) - offset(left.range.start))) {
        result = result.slice(0, offset(item.range.start)) + item.newText +
            result.slice(offset(item.range.end));
    }

    return result;
}

/** Все файлы сразу: имя одного разрешается через другой. */
function withTransientModules<T>(
    index: WorkspaceIndex,
    files: ReadonlyArray<{ uri: string; source: string }>,
    action: () => T,
    from = 0
): T {
    return from >= files.length
        ? action()
        : index.withTransientOpenModule(files[from].uri, files[from].source,
            () => withTransientModules(index, files, action, from + 1));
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
