import type { TextEdit } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import {
    importNamesOf,
    RslImportChange,
    sameKeys,
    type RslImportNames
} from "../../analysis/imports/importChange";
import { lexRsl } from "../../parsing/lexer";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";

/**
 * Не меняет ли перестановка Import сработавшее объявление.
 *
 * Не доказано — значит нельзя: пока Import дочитываются или имя модуля ведёт
 * в несколько файлов, порядок не трогаем.
 */
export function importOrderIsSafe(
    module: IIndexedModule,
    index: WorkspaceIndex,
    edits: readonly TextEdit[]
): boolean {
    const before = importNamesOf(module.lex.tokens);
    const after = nextImportNames(module, edits);

    if (sameKeys([...before.keys()], [...after.keys()])) {
        return true;
    }

    const change = new RslImportChange(
        index, module.uri, before, { added: after }
    );

    return !change.unknown() && !change.problem(after);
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
    const before = [...importNamesOf(module.lex.tokens).keys()]
        .filter(key => left.has(key));

    return sameKeys(before, after.slice(0, before.length));
}

function nextImportNames(
    module: IIndexedModule,
    edits: readonly TextEdit[]
): RslImportNames {
    return importNamesOf(lexRsl(TextDocument.applyEdits(
        TextDocument.create(module.uri, "rsl", 0, module.source),
        [...edits]
    )).tokens);
}
