/**
 * Запускает ли SQL процедура с именем `ExecSql` и ему подобным.
 *
 * Имя говорит о запуске, пока объявления не видно или оно похоже на
 * процедуру oralib: своя `ExecSql(text)` вправе просто показать текст, и
 * судить о нём как о запросе нельзя. Копии oralib есть в разных модулях, и у
 * всех первым идёт текст, а вторым — параметры.
 */

import { countRslParameters } from "../../language/argumentList";
import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import { isCallableKind } from "../../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import { SQL_COMMANDS, SQL_RUNNERS } from "./sqlCalls";

const RUNS_SQL = new Set([
    ...SQL_RUNNERS, ...SQL_COMMANDS, "rsdrecordset", "trsbdataset", "execute"
]);

export function isSqlRunner(
    module: IIndexedModule,
    { value, start }: IRslToken,
    index?: WorkspaceIndex
): boolean {
    if (!SQL_RUNNERS.has(normalizeIdentifier(value))) {
        return false;
    }

    const found = projectDeclaration(module, value, start, index);

    if (!found) {
        return true;
    }

    const { symbol, uri } = found;

    return isCallableKind(symbol.kind) &&
        countRslParameters(symbol.parameterText || "") > 1 &&
        /* Тело чужого файла может быть не прочитано: верим подписи. */
        (uri !== module.uri || module.syntax.tokens.some(token =>
            token.kind === "identifier" &&
            token.start > symbol.selectionRange.end &&
            token.end <= symbol.range.end &&
            RUNS_SQL.has(normalizeIdentifier(token.value))));
}
