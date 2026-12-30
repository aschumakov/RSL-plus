/**
 * Запуски SQL в файле и ответ, что делает со своим текстом вызванная процедура.
 *
 * Одно место на все проверки: Problems, отчёт о качестве и готовую замену на
 * SqlParam. Имя говорит о процедуре, пока объявления не видно: своя
 * `ExecSql(text)` вправе просто показать текст, а `RunLogSql` — выполнить.
 */

import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import { isCallableKind, type RslSymbol } from "../../symbols/rslSymbol";
import type {
    IIndexedModule,
    IIndexedSymbol,
    WorkspaceIndex
} from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import { createSqlCallScan, type ISqlCallScan } from "./sqlCalls";
import {
    FILLER,
    mayRunSql,
    sqlRunnerByName,
    type RslSqlRunner
} from "./sqlNames";

/** undefined — текст, отданный этому вызову, в базу не уйдёт. */
export const sqlRunnerAt = (
    module: IIndexedModule,
    { value, start }: IRslToken,
    index?: WorkspaceIndex
): RslSqlRunner | undefined =>
    runnerOf(module, normalizeIdentifier(value), start, index, {
        runners: new Map(), fillers: new Map()
    });

/**
 * Что уже выяснили за один вопрос.
 *
 * Процедуры зовут и друг друга, и по нескольку раз одни и те же: без записей
 * обход рос бы вдвое с каждым шагом цепочки. Пока процедура не разобрана, за
 * неё отвечает её собственное тело, а решает всё равно та, с которой начали:
 * до неё доходит ответ каждой.
 */
interface IAsked {
    runners: Map<RslSymbol, RslSqlRunner | undefined>;
    fillers: Map<RslSymbol, boolean>;
}

function runnerOf(
    module: IIndexedModule,
    name: string,
    offset: number,
    index: WorkspaceIndex | undefined,
    asked: IAsked
): RslSqlRunner | undefined {
    if (!mayRunSql(name)) {
        return undefined;
    }

    const found = projectDeclaration(module, name, offset, index);

    /* Что делает с текстом свой класс, по объявлению не видно. */
    if (!found || !isCallableKind(found.symbol.kind)) {
        return sqlRunnerByName(name);
    }

    const { symbol } = found;
    const { answer: runner, runners, fillers } = storedIn(symbol);

    if (runner === "fills") {
        return undefined;
    }

    if (asked.runners.has(symbol)) {
        return asked.runners.get(symbol);
    }

    asked.runners.set(symbol, runner);

    /* Текст отдают дальше: `ExecSql` зовёт `ExecSqlSelect` своего файла. */
    const inside = placeIn(found, module, index);
    const answers = runners.map(other => !other
        ? runner
        : inside
            ? runnerOf(inside.module, other, inside.offset, index, asked)
            : sqlRunnerByName(other));
    const answer = runner === "parameters" &&
        answers.every(answer => answer === "parameters") &&
        fillers.every(filler =>
            fillsCommand(inside, filler, index, asked.fillers))
        ? "parameters"
        : answers.some(answer => answer && answer !== "handed")
            ? "text"
            : answers.find(answer => answer);

    asked.runners.set(symbol, answer);
    return answer;
}

interface IPlaceInside {
    module: IIndexedModule;
    offset: number;
}

/** Внутри этой процедуры: вложенные в неё оттуда тоже видны. */
function placeIn(
    { symbol, uri }: IIndexedSymbol,
    from: IIndexedModule,
    index: WorkspaceIndex | undefined
): IPlaceInside | undefined {
    const module = uri === from.uri ? from : index?.getModule(uri);

    return module && { module, offset: symbol.range.end - 1 };
}

/**
 * Отдаёт ли `addParams(cmd, params)` команде весь массив по порядку.
 *
 * Объявления не видно — верим имени: так её зовут и в oralib.
 */
function fillsCommand(
    place: IPlaceInside | undefined,
    name: string,
    index: WorkspaceIndex | undefined,
    asked: IAsked["fillers"]
): boolean {
    const found = place &&
        projectDeclaration(place.module, name, place.offset, index);

    if (!found) {
        return true;
    }

    const { symbol } = found;
    const known = asked.get(symbol);

    if (known !== undefined) {
        return known;
    }

    /* Зовёт сама себя — отдаёт массив не один раз. */
    asked.set(symbol, false);

    const { answer, fillers } = storedIn(symbol);
    const isFilled = answer === "fills" && fillers.every(filler =>
        fillsCommand(placeIn(found, place.module, index), filler, index, asked));

    asked.set(symbol, isFilled);
    return isFilled;
}

/** Разобрать RslStoredSqlRunner. */
function storedIn({ sqlRunner }: RslSymbol): {
    answer: RslSqlRunner | "fills" | undefined;
    /** Кому достался текст; пустое имя — своей команде. */
    runners: readonly string[];
    fillers: readonly string[];
} {
    const [answer, called] = (sqlRunner || "").split(":");
    const names = (called || "").split(",");

    return {
        answer: (answer || undefined) as RslSqlRunner | "fills" | undefined,
        runners: names.filter(name => !name.startsWith(FILLER)),
        fillers: names.filter(name => name.startsWith(FILLER))
            .map(name => name.slice(FILLER.length))
    };
}

/** undefined — запускать в файле нечего. */
export const createModuleSqlScan = (
    module: IIndexedModule,
    index?: WorkspaceIndex
): ISqlCallScan | undefined => createSqlCallScan(
    module.syntax.tokens, name => sqlRunnerAt(module, name, index)
);
