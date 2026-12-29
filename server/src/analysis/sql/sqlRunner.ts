/**
 * Запуски SQL в файле и ответ, что делает со своим текстом вызванная процедура.
 *
 * Одно место на все проверки: Problems, отчёт о качестве и готовую замену на
 * SqlParam. Имя говорит о процедуре, пока объявления не видно: своя
 * `ExecSql(text)` вправе просто показать текст, а `RunLogSql` — выполнить.
 */

import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import { isCallableKind } from "../../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import { createSqlCallScan, type ISqlCallScan } from "./sqlCalls";
import { mayRunSql, sqlRunnerByName, type RslSqlRunner } from "./sqlNames";

/** undefined — текст, отданный этому вызову, в базу не уйдёт. */
export function sqlRunnerAt(
    module: IIndexedModule,
    { value, start }: IRslToken,
    index?: WorkspaceIndex
): RslSqlRunner | undefined {
    const name = normalizeIdentifier(value);

    if (!mayRunSql(name)) {
        return undefined;
    }

    const found = projectDeclaration(module, value, start, index);

    /* Что делает с текстом свой класс, по объявлению не видно. */
    return found && isCallableKind(found.symbol.kind)
        ? found.symbol.sqlRunner : sqlRunnerByName(name);
}

/** undefined — запускать в файле нечего. */
export const createModuleSqlScan = (
    module: IIndexedModule,
    index?: WorkspaceIndex
): ISqlCallScan | undefined => createSqlCallScan(
    module.syntax.tokens, name => sqlRunnerAt(module, name, index)
);
