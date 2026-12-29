/**
 * Запускает ли SQL вызов `ExecSql` и ему подобных: ответ для всех проверок.
 *
 * Имя говорит о запуске, пока объявления не видно. Своя `ExecSql(text)`
 * вправе просто показать текст, и судить о нём как о запросе нельзя.
 */

import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import { SQL_RUNNERS, type RslSqlRunner } from "./sqlRunnerBody";

export function sqlRunnerAt(
    module: IIndexedModule,
    { value, start }: IRslToken,
    index?: WorkspaceIndex
): RslSqlRunner | undefined {
    if (!SQL_RUNNERS.has(normalizeIdentifier(value))) {
        return undefined;
    }

    const found = projectDeclaration(module, value, start, index);

    return found ? found.symbol.sqlRunner : "parameters";
}
