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

    /* Своё объявление сильнее любого из импортированных. */
    module.symbolTree.children.forEach(symbol =>
        doubled.delete(normalizeIdentifier(symbol.name)));

    if (doubled.size === 0) {
        return [];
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
        return [];
    }

    const references = new Map(
        GetImportDefinitionTargetsFromTokens(module.lex.tokens)
            .map(item => [moduleIdOf(item.moduleName) as string, item])
    );
    const result: Diagnostic[] = [];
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
                    loadedFirst(conflict, order, uri =>
                        certainClosure(index, uri, closures))
                ),
                RSL_CONFLICTING_IMPORT_CODE
            ));
        }
    }

    return result;
}

/**
 * Чьё объявление загрузится первым; undefined — по Import не определить.
 *
 * Если один из модулей подключает другой, порядок не проверялся.
 */
function loadedFirst(
    { declaring }: IRslImportConflict,
    order: ReadonlyMap<string, string>,
    closure: (uri: string) => ReadonlySet<string>
): string | undefined {
    const uris = declaring.map(item => item.uri);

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
    const several = names.length > 1;
    const listed = names.slice(0, MAX_LISTED_NAMES).join(", ") +
        (names.length > MAX_LISTED_NAMES
            ? ` и ещё ${names.length - MAX_LISTED_NAMES}`
            : "");
    /* Первым — тот, кого приносит подчёркнутый Import: он и виноват. */
    const files = conflict.declaring.map(item => item.uri)
        .sort((left, right) => uriFileName(left).localeCompare(uriFileName(right)))
        .sort((left, right) =>
            Number(conflict.item.certainUris.has(right)) -
            Number(conflict.item.certainUris.has(left)))
        .map(uri => {
            const parent = order.get(uri);

            return uriFileName(uri) + (parent && parent !== main
                ? ` (через ${uriFileName(parent)})` : "");
        });

    return `${several ? "Функции" : "Функция"} ${listed} ` +
        `${several ? "объявлены" : "объявлена"} и в ${files.join(", и в ")}. ` +
        "Из исходников макрос остановится: «переопределение идентификатора»; " +
        "после трансляции " + outcome(conflict, first, several);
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
