import type { TextEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { resolveRslImportContext } from "../../analysis/resolvedImportContext";
import { findDoubledNames } from "../../diagnostics/doubledNames";
import { GetImportDefinitionTargetsFromTokens } from "../../execMacroDefinition";
import { lexRsl } from "../../parsing/lexer";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { importKey } from "./importModel";

/**
 * Не меняет ли перестановка Import сработавшее объявление.
 *
 * Модули загружаются в порядке директив, вместе со своими Import. Если одно
 * имя объявлено в двух модулях, от порядка зависит, какое из них сработает.
 * Поэтому у таких модулей взаимный порядок загрузки обязан остаться прежним.
 *
 * Добавленный модуль обязан загрузиться после прежних: иначе его функция
 * перехватит вызовы, которые шли в одноимённую из уже подключённого.
 *
 * Не доказано — значит нельзя: пока Import дочитываются или имя модуля ведёт
 * в несколько файлов, порядок не трогаем.
 */
export function importOrderIsSafe(
    module: IIndexedModule,
    index: WorkspaceIndex,
    edits: readonly TextEdit[]
): boolean {
    const names = importNamesOf(module.source);
    const nextNames = nextImportNames(module, edits);
    const before = [...names.keys()];
    const after = [...nextNames.keys()];

    if (sameOrder(before, after)) {
        return true;
    }

    const context = resolveRslImportContext(index, module.uri, {
        seedImports: [...new Map([...names, ...nextNames]).values()]
    });
    const closures = new Map(context.directImports.map(item =>
        [importKey(item.name), item.closureUris]));

    if (context.directImports.some(item =>
        item.kind === "ambiguous" || item.completeness === "loading")) {
        return false;
    }

    const old = loadOrder(before, closures);
    const next = loadOrder(after, closures);
    const modules = [...new Set([...old.keys(), ...next.keys()])]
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

/**
 * Остались ли прежние Import в своём порядке, а новые — после них.
 *
 * Верно и там, где модули ещё не прочитаны: что было подключено, загрузится
 * первым и в той же очерёдности.
 */
export function importOrderIsKept(
    module: IIndexedModule,
    edits: readonly TextEdit[]
): boolean {
    const after = [...nextImportNames(module, edits).keys()];
    const left = new Set(after);
    const before = [...importNamesOf(module.source).keys()]
        .filter(key => left.has(key));

    return sameOrder(before, after.slice(0, before.length));
}

function nextImportNames(
    module: IIndexedModule,
    edits: readonly TextEdit[]
): Map<string, string> {
    return importNamesOf(TextDocument.applyEdits(
        TextDocument.create(module.uri, "rsl", 0, module.source),
        [...edits]
    ));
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

    if (!a && !b) {
        /* Оба новые: прежних вызовов у них нет. */
        return true;
    }

    if (!c || !d) {
        return false;
    }

    if (!a || !b) {
        return a ? c.at < d.at : d.at < c.at;
    }

    return a.at === b.at || c.at === d.at
        ? a.key === b.key && c.key === d.key && a.key === c.key
        : a.at < b.at === c.at < d.at;
}

/** Имена модулей по порядку директив: ключ → как написано. */
function importNamesOf(source: string): Map<string, string> {
    const result = new Map<string, string>();

    for (const { moduleName } of GetImportDefinitionTargetsFromTokens(
        lexRsl(source).tokens
    )) {
        const key = importKey(moduleName);

        if (!result.has(key)) {
            result.set(key, moduleName);
        }
    }

    return result;
}

function sameOrder(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length &&
        left.every((item, at) => item === right[at]);
}
