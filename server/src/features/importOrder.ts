import type { TextEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { resolveRslImportContext } from "../analysis/resolvedImportContext";
import { findDoubledNames } from "../diagnostics/doubledNames";
import { GetImportDefinitionTargetsFromTokens } from "../execMacroDefinition";
import { lexRsl } from "../lexer";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { importKey } from "./importModel";

/**
 * Не меняет ли перестановка Import сработавшее объявление.
 *
 * Модули загружаются в порядке директив, вместе со своими Import. Если одно
 * имя объявлено в двух модулях, от порядка зависит, какое из них сработает.
 * Поэтому у таких модулей взаимный порядок загрузки обязан остаться прежним.
 *
 * Не доказано — значит нельзя: пока Import дочитываются или имя модуля ведёт
 * в несколько файлов, порядок не трогаем.
 */
export function importOrderIsSafe(
    module: IIndexedModule,
    index: WorkspaceIndex,
    edits: readonly TextEdit[]
): boolean {
    const before = importKeysOf(module.source);
    const after = importKeysOf(TextDocument.applyEdits(
        TextDocument.create(module.uri, "rsl", 0, module.source),
        [...edits]
    ));

    if (sameOrder(before, after)) {
        return true;
    }

    const context = resolveRslImportContext(index, module.uri);
    const closures = new Map(context.directImports.map(item =>
        [importKey(item.name), item.closureUris]));

    if (context.directImports.some(item =>
        item.kind === "ambiguous" || item.completeness === "loading")) {
        return false;
    }

    const old = loadOrder(before, closures);
    const next = loadOrder(after, closures);
    const modules = [...old.keys()]
        .map(uri => index.getModule(uri))
        .filter((item): item is IIndexedModule => item !== undefined);

    for (const owners of findDoubledNames(modules).values()) {
        for (let left = 0; left < owners.length; left++) {
            for (let right = left + 1; right < owners.length; right++) {
                if (!sameRelativeOrder(
                    owners[left].module.uri,
                    owners[right].module.uri,
                    old,
                    next
                )) {
                    return false;
                }
            }
        }
    }

    return true;
}

/** Через какой Import и каким по счёту модуль загружается впервые. */
type LoadOrder = Map<string, { key: string; at: number }>;

function loadOrder(
    keys: readonly string[],
    closures: ReadonlyMap<string, ReadonlySet<string>>
): LoadOrder {
    const result: LoadOrder = new Map();

    keys.forEach((key, at) => {
        for (const uri of closures.get(key) || []) {
            if (!result.has(uri)) {
                result.set(uri, { key, at });
            }
        }
    });

    return result;
}

/**
 * Два модуля одного Import загружаются в порядке, который задан внутри него,
 * — но только пока оба приходят через тот же самый Import.
 */
function sameRelativeOrder(
    left: string,
    right: string,
    old: LoadOrder,
    next: LoadOrder
): boolean {
    const [a, b, c, d] =
        [old.get(left), old.get(right), next.get(left), next.get(right)];

    if (!a || !b || !c || !d) {
        return false;
    }

    return a.at === b.at || c.at === d.at
        ? a.key === b.key && c.key === d.key && a.key === c.key
        : a.at < b.at === c.at < d.at;
}

function importKeysOf(source: string): string[] {
    return [...new Set(
        GetImportDefinitionTargetsFromTokens(lexRsl(source).tokens)
            .map(item => importKey(item.moduleName))
    )];
}

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length &&
        left.every((item, at) => item === right[at]);
}
