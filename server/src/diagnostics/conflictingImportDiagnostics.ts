import * as fs from "fs";
import { fileURLToPath } from "url";
import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import type { IRslDirectImport } from "../analysis/resolvedImportContext";
import { moduleIdOf } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { uriFileName } from "../core/uriFileName";
import { GetImportDefinitionTargetsFromTokens } from "../execMacroDefinition";
import { collectRslImportClosure } from "../indexing/importClosure";
import { lexRsl, normalizeIdentifier, type IRslToken } from "../lexer";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { createImportDiagnostic } from "./diagnosticFactory";

/**
 * Две одноимённые функции сошлись в одном файле через его Import.
 *
 * Файл подключает — сам или по цепочке — два модуля, где объявлена функция с
 * одним именем, а вызывает её третий модуль, который знал только про одну.
 * Какая сработает, зависит от порядка загрузки, и по самому вызывающему
 * модулю этого не видно: он написан правильно.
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
    callers: Set<string>;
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
    const doubled = doubledFunctions(module, visible);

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
            if (declaring.filter(item =>
                seen.has(item.module.uri)).length !== 1) {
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
                callers: new Set<string>()
            };

            conflict.names.add(declaring[0].name);
            conflict.callers.add(uriFileName(caller.uri));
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

    for (const conflict of conflicts.values()) {
        const reference = references.get(
            moduleIdOf(conflict.item.name) as string
        );

        if (reference) {
            result.push(createImportDiagnostic(
                module,
                reference,
                DiagnosticSeverity.Warning,
                conflictMessage(conflict),
                RSL_CONFLICTING_IMPORT_CODE
            ));
        }
    }

    return result;
}

function conflictMessage(conflict: IRslImportConflict): string {
    const names = [...conflict.names];
    const listed = names.slice(0, MAX_LISTED_NAMES).join(", ") +
        (names.length > MAX_LISTED_NAMES
            ? ` и ещё ${names.length - MAX_LISTED_NAMES}`
            : "");
    const several = names.length > 1;
    const files = conflict.declaring
        .map(item => uriFileName(item.uri))
        .sort()
        .join(" и ");

    return `${several ? "Функции" : "Функция"} ${listed} ` +
        `${several ? "объявлены" : "объявлена"} в ${files}, ` +
        `а вызывает ${several ? "их" : "её"} ` +
        `${[...conflict.callers].sort().join(", ")}: ` +
        "какая сработает, зависит от порядка загрузки";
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

/** Публичные функции, объявленные больше чем в одном видимом модуле. */
function doubledFunctions(
    module: IIndexedModule,
    visible: readonly IIndexedModule[]
): Map<string, { module: IIndexedModule; name: string }[]> {
    const first = new Map<string, { module: IIndexedModule; name: string }>();
    const doubled = new Map<
        string,
        { module: IIndexedModule; name: string }[]
    >();

    for (const item of visible) {
        for (const symbol of item.symbolTree.children) {
            if (
                symbol.kind !== CompletionItemKind.Function ||
                symbol.isPrivate
            ) {
                continue;
            }

            const name = normalizeIdentifier(symbol.name);
            const known = first.get(name);

            if (!known) {
                first.set(name, { module: item, name: symbol.name });
                continue;
            }

            const list = doubled.get(name) || [known];

            if (!list.some(value => value.module === item)) {
                list.push({ module: item, name: symbol.name });
                doubled.set(name, list);
            }
        }
    }

    /* Своё объявление сильнее любого из импортированных. */
    module.symbolTree.children.forEach(symbol =>
        doubled.delete(normalizeIdentifier(symbol.name)));

    return doubled;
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
            fs.readFileSync(fileURLToPath(module.uri))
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
