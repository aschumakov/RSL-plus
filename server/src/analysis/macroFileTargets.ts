/*
 * ExecMacroFile("файл", "Процедура"): есть ли в файле такая процедура.
 *
 * Для интерпретатора это обычный вызов, но имена в нём — строки, поэтому
 * после переименования или удаления процедуры ошибку видят только при
 * запуске.
 */

import * as fs from "fs";

import { uriToPath } from "../core/identity/filePath";
import { decodeRslSourceText } from "../core/textDecoding";
import {
    GetMacroFileCallsFromTokens,
    type IRslMacroFileCall
} from "../execMacroDefinition";
import { moduleReferenceKey } from "../language/moduleName";
import { lexRsl, normalizeIdentifier, type IRslToken } from "../parsing/lexer";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";
import {
    extractCompactDeclarations,
    type IRslDeclarationDescriptor
} from "./declarationExtractor";
import { RslImportLinks } from "./imports/importLinks";

export interface IMissingMacroTarget extends IRslMacroFileCall {
    /** Файл, в котором процедуры нет. */
    uri: string;
}

const PLAIN_NAME = /^[\p{L}_][\p{L}\d_]*$/u;
/** Библиотека на C: процедур RSL в ней нет. */
const NATIVE = /\.(?:d32|dlm|dll)$/iu;

/**
 * Вызовы процедур, которых в названном файле нет.
 *
 * Молчит, если файл не найден или их несколько, если процедура приходит туда
 * через Import и если часть Import файла прочитать нельзя. Private не ошибка:
 * такие вызовы в рабочем проекте есть и работают.
 */
export function findMissingMacroTargets(
    module: IIndexedModule,
    resolver: RslScopeResolver
): IMissingMacroTarget[] {
    const calls = GetMacroFileCallsFromTokens(module.lex.tokens);
    const index = resolver.workspaceIndex;

    if (calls.length === 0 || !index.ensureImportersKnown()) {
        return [];
    }

    const platform = resolver.platformModuleCatalog;
    const links = new RslImportLinks(index, platform);

    /*
     * Состав файла с диска: библиотечных модулей и закрытых процедур в каталоге
     * нет. До этого доходит только имя, которого в файле не видно, — в
     * рабочем проекте таких вызовов полтора десятка.
     */
    const read = (uri: string): IFileMacros | undefined =>
        links.once("macros " + uri, () => readMacros(index.getModule(uri), uri));

    /** Видит ли файл имя: своё, в том числе private, или через Import. */
    const knows = (target: string, name: string): boolean => {
        const owners = index.projectExports.callable(name);

        if (owners.has(target) || !!platform?.modulesDeclaring(name).length ||
            read(target)?.names.has(name) !== false) {
            return true;
        }

        const files = new Set([target]);

        for (const uri of files) {
            const known = index.catalog.has(uri);
            const file = known ? undefined : read(uri);

            if (owners.has(uri) || !known && !file || file?.names.has(name)) {
                return true;
            }

            for (const written of file?.imports || links.view.importsOf(uri)) {
                const name = moduleReferenceKey(written);

                if (platform?.knowsModule(name) || NATIVE.test(name)) {
                    continue;
                }

                const found = links.view.resolveModule(written);

                if (found.kind === "resolved") {
                    files.add(found.value);
                } else if (found.kind === "ambiguous") {
                    found.candidates.forEach(item => files.add(item));
                } else {
                    return true;
                }
            }
        }

        return false;
    };

    return calls.flatMap(call => {
        /* `"GetDealID(i)"` — не имя: что с ним сделает вызов, неизвестно. */
        if (!PLAIN_NAME.test(call.macro.value) || isOwnMacroFileCall(module, resolver, call.name)) {
            return [];
        }

        const target = index.resolveWorkspaceFile(call.file);

        return target.kind === "resolved" &&
            !knows(target.value, normalizeIdentifier(call.macro.value.trim()))
            ? [{ ...call, uri: target.value }]
            : [];
    });
}

/**
 * Зовут ли здесь свою процедуру с именем ExecMacroFile: что она делает со
 * строками, неизвестно.
 */
export function isOwnMacroFileCall(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    name: IRslToken
): boolean {
    return resolver.resolveName(
        module.uri, module.symbolTree, name.value, name.start
    )?.uri.startsWith("file:") === true;
}

interface IFileMacros {
    /** Процедуры и классы, и закрытые тоже. */
    names: ReadonlySet<string>;
    imports: readonly string[];
}

/** undefined — файл не прочитался. */
function readMacros(
    module: IIndexedModule | undefined,
    uri: string
): IFileMacros | undefined {
    let tokens: IRslToken[];

    try {
        tokens = module?.isOpen
            ? module.syntax.tokens
            : lexRsl(decodeRslSourceText(fs.readFileSync(uriToPath(uri))), {
                includeTrivia: false
            }).tokens.filter(token => token.kind !== "comment");
    } catch (_error) {
        return undefined;
    }

    const { declarations, imports } = extractCompactDeclarations("", {
        tokens,
        includePrivate: true,
        includeNestedCallables: true,
        skipReturnHints: true
    });
    const names = new Set<string>();
    /* Метод класса и переменную ExecMacroFile не запустит. */
    const add = (items: readonly IRslDeclarationDescriptor[]): void =>
        items.forEach(item => {
            if (item.kind !== "variable") {
                names.add(normalizeIdentifier(item.name));
            }

            if (item.kind === "macro") {
                add(item.children);
            }
        });

    add(declarations);

    return { names, imports };
}
