import * as fs from "fs";
import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import { uriToPath } from "../core/identity/filePath";
import type { IRslDirectImport } from "../analysis/resolvedImportContext";
import { moduleIdOf } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { uriFileName } from "../core/uriFileName";
import { GetImportDefinitionTargetsFromTokens } from "../execMacroDefinition";
import {
    collectRslImportClosure,
    rslModuleLoadOrder
} from "../indexing/importClosure";
import { lexRsl, normalizeIdentifier, type IRslToken } from "../parsing/lexer";
import type { RslScopeResolver } from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { createImportDiagnostic } from "./diagnosticFactory";
import { findDoubledNames } from "../analysis/imports/doubledNames";

/**
 * Две одноимённые функции сошлись в одном файле через его Import.
 *
 * Файл подключает — сам или по цепочке — два модуля, где объявлена функция с
 * одним именем, а вызывает её третий модуль, который знал только про одну.
 * По самому вызывающему модулю этого не видно: он написан правильно.
 *
 * Проверено на интерпретаторе: функции всех подключённых модулей лежат в одном
 * списке. Из исходников второе объявление останавливает макрос с ошибкой
 * «переопределение идентификатора». Оттранслированный модуль (.rsm) молча
 * уступает загруженному раньше, и вызывающий получает чужую функцию. Есть ли
 * рядом .rsm, проверка не смотрит: код обязан работать и без него.
 *
 * Второй случай — функция объявлена и в самом файле, и в его Import. Своя
 * загружается последней, поэтому запуск из исходника останавливается всегда,
 * даже когда подключённые модули оттранслированы. Приватная в общий список не
 * попадает: каждый вызывает свою. И то и другое проверено.
 *
 * Вызов в самом файле сюда не относится: о нём говорит ambiguous-reference.
 *
 * Сообщается только там, где конфликт ВОЗНИКАЕТ. Если его целиком приносит
 * один Import — файл проекта, — предупреждение стоит в том файле, а не
 * повторяется в каждом, кто его подключил.
 */

export const RSL_CONFLICTING_IMPORT_CODE = "conflicting-import";

/** Сколько имён перечислять в одном сообщении. */
const MAX_LISTED_NAMES = 3;
/** Сколько файлов читать ради одного ответа: больше не бывает и близко. */
const MAX_CALLERS_READ = 60;

interface IRslImportConflict {
    item: IRslDirectImport;
    declaring: readonly IIndexedModule[];
    names: Set<string>;
    /** Кто вызывает -> модуль, на который он рассчитан. */
    callers: Map<string, string>;
}

export function buildConflictingImportDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver
): Diagnostic[] {
    const index = resolver.workspaceIndex;
    const context = resolver.getResolvedImportContext(module.uri);

    if (context.completeness === "loading") {
        return [];
    }

    const direct = context.directImports
        .filter(item => item.certainUris.size > 0);
    const visible = visibleModules(module, index, direct);
    const doubled = findDoubledNames(visible, symbol =>
        symbol.kind === CompletionItemKind.Function);

    const result = ownConflictDiagnostics(module, index, visible, direct);

    /* О своей функции уже сказано; приватная чужому конфликту не мешает. */
    module.symbolTree.children
        .filter(symbol => !symbol.isPrivate)
        .forEach(symbol => doubled.delete(normalizeIdentifier(symbol.name)));

    if (doubled.size === 0) {
        return result;
    }

    const closures = new Map<string, ReadonlySet<string>>();
    const conflicts = new Map<string, IRslImportConflict>();
    let filesRead = 0;

    for (const caller of visible) {
        for (const [name, declaring] of doubled) {
            if (declaring.some(item => item.module.uri === caller.uri)) {
                continue;
            }

            const seen = certainClosure(index, caller.uri, closures);

            /*
             * Не видит ни одной — имя у него своё. Видит обе — неоднозначен
             * он сам, и предупреждение стоит у него.
             */
            const expected = declaring.filter(item =>
                seen.has(item.module.uri));

            if (expected.length !== 1) {
                continue;
            }

            if (direct.some(item =>
                item.uri !== undefined &&
                index.hasWorkspaceFile(item.uri) &&
                item.certainUris.has(caller.uri) &&
                declaring.filter(found =>
                    item.certainUris.has(found.module.uri)).length > 1)) {
                continue;
            }

            if (!knownCalls(caller) && ++filesRead > MAX_CALLERS_READ) {
                continue;
            }

            if (!calledFunctions(caller).has(name)) {
                continue;
            }

            const modules = declaring.map(item => item.module);
            const item = conflictingImport(direct, modules);

            if (!item) {
                continue;
            }

            const key = item.name + "\u0000" +
                modules.map(value => value.uri).sort().join("\u0000");
            const conflict = conflicts.get(key) || {
                item,
                declaring: modules,
                names: new Set<string>(),
                callers: new Map<string, string>()
            };

            conflict.names.add(declaring[0].name);
            conflict.callers.set(caller.uri, expected[0].module.uri);
            conflicts.set(key, conflict);
        }
    }

    if (conflicts.size === 0) {
        return result;
    }

    const references = importReferences(module);
    const order = rslModuleLoadOrder(index, module.uri);

    for (const conflict of conflicts.values()) {
        const reference = references.get(
            moduleIdOf(conflict.item.name) as string
        );

        if (reference) {
            result.push(createImportDiagnostic(
                module,
                reference,
                DiagnosticSeverity.Warning,
                conflictMessage(
                    conflict, module.uri, order,
                    loadedFirst(modulesOf(conflict), order, uri =>
                        certainClosure(index, uri, closures))
                ),
                RSL_CONFLICTING_IMPORT_CODE
            ));
        }
    }

    return result;
}

const modulesOf = ({ declaring }: IRslImportConflict): string[] =>
    declaring.map(item => item.uri);

/**
 * То же о функции, которую файл зовёт сам: где объявлена и чья сработает.
 *
 * «a.mac, b.mac. Из исходников макрос остановится …; после трансляции
 * сработает из a.mac».
 */
export function functionConflictText(
    index: WorkspaceIndex,
    main: string
): (declaring: readonly string[]) => string {
    /* Одни на файл: неоднозначных имён в нём бывают десятки. */
    const closures = new Map<string, ReadonlySet<string>>();
    let order: ReadonlyMap<string, string> | undefined;

    return declaring => {
        const first = loadedFirst(
            declaring,
            order ??= rslModuleLoadOrder(index, main),
            uri => certainClosure(index, uri, closures)
        );

        return [...new Set(declaring.map(uriFileName))].sort().join(", ") +
            ". " + STOPS + "после трансляции " + (first === undefined
            ? "ответ зависит от порядка загрузки"
            : "сработает из " + uriFileName(first));
    };
}

const STOPS =
    "Из исходников макрос остановится: «переопределение идентификатора»; ";

function importReferences(
    module: IIndexedModule
): Map<string, ReturnType<typeof GetImportDefinitionTargetsFromTokens>[number]> {
    return new Map(
        GetImportDefinitionTargetsFromTokens(module.lex.tokens)
            .map(item => [moduleIdOf(item.moduleName) as string, item])
    );
}

/** Функции самого файла, которые уже объявил кто-то из подключённых. */
function ownConflictDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    visible: readonly IIndexedModule[],
    direct: readonly IRslDirectImport[]
): Diagnostic[] {
    const isPublicFunction = (symbol: RslSymbol): boolean =>
        symbol.kind === CompletionItemKind.Function && !symbol.isPrivate;
    const own = new Set(module.symbolTree.children
        .filter(isPublicFunction)
        .map(symbol => normalizeIdentifier(symbol.name)));

    if (own.size === 0) {
        return [];
    }

    const result: Diagnostic[] = [];
    let references: ReturnType<typeof importReferences> | undefined;
    let order: ReadonlyMap<string, string> | undefined;

    for (const other of visible) {
        const names = other.symbolTree.children
            .filter(symbol => isPublicFunction(symbol) &&
                own.has(normalizeIdentifier(symbol.name)))
            .map(symbol => symbol.name);

        if (names.length === 0) {
            continue;
        }

        references ??= importReferences(module);
        order ??= rslModuleLoadOrder(index, module.uri);

        const item = direct.find(value => value.certainUris.has(other.uri));
        const reference = item &&
            references.get(moduleIdOf(item.name) as string);

        if (reference) {
            result.push(createImportDiagnostic(
                module,
                reference,
                DiagnosticSeverity.Warning,
                declaredIn(names, [
                    "в этом файле", moduleTitle(other.uri, module.uri, order)
                ]) + "Запущенный из исходника, макрос остановится: " +
                    "«переопределение идентификатора». " +
                    (names.length > 1
                        ? "Если они нужны только здесь, объявите их Private"
                        : "Если она нужна только здесь, объявите её Private"),
                RSL_CONFLICTING_IMPORT_CODE
            ));
        }
    }

    return result;
}

/** «Функция X объявлена и …, и …. » */
function declaredIn(
    names: readonly string[],
    places: readonly string[]
): string {
    const several = names.length > 1;
    const listed = names.slice(0, MAX_LISTED_NAMES).join(", ") +
        (names.length > MAX_LISTED_NAMES
            ? ` и ещё ${names.length - MAX_LISTED_NAMES}`
            : "");

    return `${several ? "Функции" : "Функция"} ${listed} ` +
        `${several ? "объявлены" : "объявлена"} и ${places.join(", и ")}. `;
}

/** «в lib.mac (через via.mac)»: кто его привёл, если не сам файл. */
function moduleTitle(
    uri: string,
    main: string,
    order: ReadonlyMap<string, string>
): string {
    const parent = order.get(uri);

    return "в " + uriFileName(uri) + (parent && parent !== main
        ? ` (через ${uriFileName(parent)})` : "");
}

/**
 * Чьё объявление загрузится первым; undefined — по Import не определить.
 *
 * Если один из модулей подключает другой, порядок не проверялся.
 */
function loadedFirst(
    uris: readonly string[],
    order: ReadonlyMap<string, string>,
    closure: (uri: string) => ReadonlySet<string>
): string | undefined {
    if (uris.some(uri => !order.has(uri) ||
        uris.some(other => other !== uri && closure(uri).has(other)))) {
        return undefined;
    }

    return [...order.keys()].find(uri => uris.includes(uri));
}

function conflictMessage(
    conflict: IRslImportConflict,
    main: string,
    order: ReadonlyMap<string, string>,
    first: string | undefined
): string {
    const names = [...conflict.names];
    /* Первым — тот, кого приносит подчёркнутый Import: он и виноват. */
    const files = modulesOf(conflict)
        .sort((left, right) => uriFileName(left).localeCompare(uriFileName(right)))
        .sort((left, right) =>
            Number(conflict.item.certainUris.has(right)) -
            Number(conflict.item.certainUris.has(left)))
        .map(uri => moduleTitle(uri, main, order));

    return declaredIn(names, files) +
        STOPS + "после трансляции " + outcome(conflict, first, names.length > 1);
}

/** Что получат вызывающие; обманутые важнее тех, кому повезло с порядком. */
function outcome(
    { callers }: IRslImportConflict,
    first: string | undefined,
    several: boolean
): string {
    const work = several ? "сработают" : "сработает";
    const list = (items: ReadonlyArray<[string, string]>): string =>
        [...new Set(items.map(([uri]) => uriFileName(uri)))].sort().join(", ");

    if (first === undefined) {
        return (several ? "какие сработают у " : "какая сработает у ") + list([...callers]) +
            ", зависит от порядка загрузки";
    }

    const deceived = [...callers].filter(([, uri]) => uri !== first);

    if (deceived.length === 0) {
        return `${work} из ${uriFileName(first)}, как и нужно ` +
            list([...callers]);
    }

    return `${work} из ${uriFileName(first)}, а ${list(deceived)} ` +
        (deceived.length > 1 ? "рассчитаны" : "рассчитан") + " на " +
        [...new Set(deceived.map(([, uri]) => uriFileName(uri)))]
            .sort().join(", ");
}

function visibleModules(
    module: IIndexedModule,
    index: WorkspaceIndex,
    direct: readonly IRslDirectImport[]
): IIndexedModule[] {
    const uris = new Set<string>();

    direct.forEach(item => item.certainUris.forEach(uri => uris.add(uri)));
    uris.delete(module.uri);

    return [...uris]
        .map(uri => index.getModule(uri))
        .filter((item): item is IIndexedModule => item !== undefined);
}

/**
 * Какой Import назвать: тот, что приносит ВТОРОЕ объявление.
 *
 * Первое пришло раньше и до него ничему не мешало.
 */
function conflictingImport(
    direct: readonly IRslDirectImport[],
    declaring: readonly IIndexedModule[]
): IRslDirectImport | undefined {
    const first = direct.find(item =>
        declaring.some(value => item.certainUris.has(value.uri)));

    return first && (direct.find(item =>
        declaring.some(value =>
            item.certainUris.has(value.uri) &&
            !first.certainUris.has(value.uri))) || first);
}

function certainClosure(
    index: WorkspaceIndex,
    uri: string,
    closures: Map<string, ReadonlySet<string>>
): ReadonlySet<string> {
    const known = closures.get(uri);

    if (known) {
        return known;
    }

    const built = new Set(
        collectRslImportClosure(index, uri, { skipAmbiguous: true })
            .modules.map(item => item.uri)
    );

    closures.set(uri, built);

    return built;
}

/*
 * Что вызывает закрытый модуль.
 *
 * В его сводке только объявления, поэтому текст читается заново — но лишь у
 * тех, кто видит одно из повторённых имён: на рабочем проекте такие имена
 * встречаются у девяти файлов из 5800. Ключ — отпечаток содержимого.
 */
const CALLS_CACHE_LIMIT = 200;
const callsByModule = new Map<
    string,
    { fingerprint: string | undefined; calls: ReadonlySet<string> }
>();

function knownCalls(module: IIndexedModule): boolean {
    return module.isOpen ||
        callsByModule.get(module.uri)?.fingerprint === module.fingerprint;
}

function calledFunctions(module: IIndexedModule): ReadonlySet<string> {
    if (module.isOpen) {
        return callsIn(module.syntax.tokens);
    }

    const known = callsByModule.get(module.uri);

    if (known && known.fingerprint === module.fingerprint) {
        return known.calls;
    }

    let calls: ReadonlySet<string> = new Set<string>();

    try {
        const source = decodeRslSourceText(
            fs.readFileSync(uriToPath(module.uri))
        );

        calls = callsIn(lexRsl(source, { includeTrivia: false }).tokens);
    } catch (_error) {
        /* Файл не прочитался: сказать о его вызовах нечего. */
    }

    if (callsByModule.size >= CALLS_CACHE_LIMIT) {
        callsByModule.clear();
    }

    callsByModule.set(module.uri, { fingerprint: module.fingerprint, calls });

    return calls;
}

/** Имена вызовов без тех, что модуль объявил сам, хоть и приватно. */
function callsIn(tokens: readonly IRslToken[]): ReadonlySet<string> {
    const calls = new Set<string>();
    const own = new Set<string>();

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind !== "identifier") {
            continue;
        }

        const previous = tokens[at - 1];

        if (
            previous?.kind === "identifier" &&
            normalizeIdentifier(previous.value) === "macro"
        ) {
            own.add(normalizeIdentifier(token.value));
        } else if (
            tokens[at + 1]?.raw === "(" &&
            !(previous?.kind === "symbol" && previous.raw === ".")
        ) {
            calls.add(normalizeIdentifier(token.value));
        }
    }

    own.forEach(name => calls.delete(name));

    return calls;
}
