/*
 * К какому объявлению ведёт вызов по имени в строке.
 *
 * Обычный вызов `Foo()` сюда не попадает: его разрешает resolver. Один ответ
 * для поиска ссылок, графа, иерархии вызовов и F2.
 */

import type { IRslCallSite } from "./callSiteFacts";
import { lowerBoundTokenIndex, normalizeIdentifier } from "../parsing/lexer";
import { normalizeModuleName } from "../language/moduleName";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

import { isCallableKind, type RslSymbol } from "../symbols/rslSymbol";
import { RSL_ANY_FILE, RSL_UNSEEN } from "./referenceGraph";

/** Куда ведёт место вызова. */
export interface IRslCallTarget {
    uri: string;
    symbol: RslSymbol;
}

/** Имя, чьё объявление решают не здесь: см. RSL_UNSEEN и RSL_ANY_FILE. */
export interface IRslNamedTarget {
    uri: typeof RSL_UNSEEN | typeof RSL_ANY_FILE;
    name: string;
}

/**
 * Куда ведёт имя в строке: к объявлению или к имени, о котором файл сам
 * ответить не может. undefined — это просто строка.
 *
 * Один ответ для графа, записей о ссылках и F2.
 */
export function rslStringCallLink(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    module: IIndexedModule,
    site: IRslCallSite
): IRslCallTarget | IRslNamedTarget | undefined {
    const found = resolveRslStringCallSite(index, resolver, module, site);

    if (found) {
        return found;
    }

    const uri = site.isModuleUnknown
        ? RSL_ANY_FILE
        : unseenNameOf(site) !== undefined ? RSL_UNSEEN : undefined;

    return uri && !isRslOwnCall(module, resolver, site.calleeOffset)
        ? { uri, name: site.targetName }
        : undefined;
}

/**
 * Зовут ли здесь свою процедуру или свой метод с именем библиотечного —
 * ExecMacro, Sort: что они делают со строкой, неизвестно.
 */
export function isRslOwnCall(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    offset: number | undefined
): boolean {
    if (offset === undefined) {
        return false;
    }

    /* Внутри With это может быть и метод объекта. */
    if (resolver.hasWith(module)) {
        const { tokens } = module.syntax;
        const { value } = tokens[lowerBoundTokenIndex(tokens, offset)];

        if (resolver.withMembersAt(module, offset, value)?.members.length) {
            return true;
        }
    }

    return resolver.resolveAt(
        module.uri, module.symbolTree, offset
    )?.uri.startsWith("file:") === true;
}

/**
 * Разрешение места вызова, записанного строкой.
 *
 * Обычный вызов `Foo()` разрешает resolver по смещению идентификатора — там
 * работают области видимости, и подменять его здесь нечем. А у строковых форм
 * идентификатора нет вовсе: `ExecMacro("Foo")` — это строка, и resolver про
 * неё ничего не скажет. Имя ищется среди процедур своего модуля и подключённых,
 * а `ExecMacroFile("lib.mac", "Foo")` — в названном файле.
 *
 * Ничего не угадывается: если имя не нашлось однозначно, ответа нет.
 */
export function resolveRslStringCallSite(
    index: WorkspaceIndex,
    resolver: RslScopeResolver,
    module: IIndexedModule,
    site: IRslCallSite
): IRslCallTarget | undefined {
    if (!site.staticallyResolvable || !site.targetName) {
        return undefined;
    }

    const wanted = normalizeIdentifier(site.targetName);

    if (
        !wanted || site.isModuleUnknown ||
        isRslOwnCall(module, resolver, site.calleeOffset)
    ) {
        return undefined;
    }

    /* `R2M(d, "Old")` — метод объекта: процедуры с этим именем ни при чём. */
    if (site.kind === "r2m") {
        return site.receiverOffset === undefined
            ? undefined
            : resolver.resolveMemberReference(
                module.uri, module.symbolTree, site.receiverOffset, wanted
            );
    }

    /*
     * Названный файл или модуль имеет преимущество: там имя искали явно.
     */
    if (site.moduleName) {
        const named = index.importedModule(normalizeModuleName(site.moduleName));
        const found = named && findCallable(named, wanted);

        return found ? { uri: named.uri, symbol: found } : undefined;
    }

    const own = findCallable(module, wanted);

    if (own) {
        return { uri: module.uri, symbol: own };
    }

    const imported = index.findImportedSymbols(module.uri, wanted)
        .filter(item => isCallableKind(item.symbol.kind));

    /*
     * Неоднозначное имя — не ответ. Показать один из двух одноимённых модулей
     * значило бы утверждать то, чего мы не знаем.
     */
    return imported.length === 1
        ? { uri: imported[0].uri, symbol: imported[0].symbol }
        : undefined;
}

/** Имя без модуля и объекта, если его надо искать у подключившего файла. */
export function unseenNameOf(site: IRslCallSite): string | undefined {
    return site.staticallyResolvable && !site.moduleName &&
        !site.isModuleUnknown && site.kind !== "r2m"
        ? site.targetName
        : undefined;
}

/** Публичная процедура модуля с этим именем. */
function findCallable(
    module: IIndexedModule,
    wanted: string
): RslSymbol | undefined {
    for (const symbol of module.symbolTree.children) {
        if (
            isCallableKind(symbol.kind) &&
            normalizeIdentifier(symbol.name) === wanted
        ) {
            return symbol;
        }
    }

    return undefined;
}
