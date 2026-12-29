/**
 * Запуски SQL в файле и ответ, что делает со своим текстом вызванная процедура.
 *
 * Одно место на все проверки: Problems, отчёт о качестве и готовую замену на
 * SqlParam. Имя говорит о процедуре, пока объявления не видно: своя
 * `ExecSql(text)` вправе просто показать текст, а `RunLogSql` — выполнить.
 */

import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import { isCallableKind, type RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import { createSqlCallScan, type ISqlCallScan } from "./sqlCalls";
import { mayRunSql, sqlRunnerByName, type RslSqlRunner } from "./sqlNames";

/** undefined — текст, отданный этому вызову, в базу не уйдёт. */
export const sqlRunnerAt = (
    module: IIndexedModule,
    { value, start }: IRslToken,
    index?: WorkspaceIndex
): RslSqlRunner | undefined =>
    runnerOf(module, normalizeIdentifier(value), start, index, []);

function runnerOf(
    module: IIndexedModule,
    name: string,
    offset: number,
    index: WorkspaceIndex | undefined,
    /** Через какие объявления сюда пришли: процедуры зовут и друг друга. */
    path: readonly RslSymbol[]
): RslSqlRunner | undefined {
    if (!mayRunSql(name)) {
        return undefined;
    }

    const found = projectDeclaration(module, name, offset, index);

    /* Что делает с текстом свой класс, по объявлению не видно. */
    if (!found || !isCallableKind(found.symbol.kind)) {
        return sqlRunnerByName(name);
    }

    const { symbol, uri } = found;
    const [runner, others] = (symbol.sqlRunner || "").split(":") as [
        RslSqlRunner | "", string | undefined
    ];

    if (others === undefined || path.includes(symbol)) {
        return runner || undefined;
    }

    /* Текст отдают дальше: `ExecSql` зовёт `ExecSqlSelect` своего файла. */
    const owner = uri === module.uri ? module : index?.getModule(uri);
    const answers = others.split(",").map(other => !other
        ? "parameters"
        : owner
            ? runnerOf(
                owner, other, symbol.range.start, index, [...path, symbol]
            )
            : sqlRunnerByName(other));

    return runner === "parameters" &&
        answers.every(answer => answer === "parameters")
        ? "parameters"
        : answers.some(answer => answer && answer !== "handed")
            ? "text"
            : answers.find(answer => answer);
}

/** undefined — запускать в файле нечего. */
export const createModuleSqlScan = (
    module: IIndexedModule,
    index?: WorkspaceIndex
): ISqlCallScan | undefined => createSqlCallScan(
    module.syntax.tokens, name => sqlRunnerAt(module, name, index)
);
