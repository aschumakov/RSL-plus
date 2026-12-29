/**
 * Чем в RSL запускают SQL: имена, по которым это видно без объявления.
 */

import { soundsLikeShowing } from "../shownText";

/**
 * Процедуры oralib и их копии: текст первым аргументом, массив вторым.
 *
 * Имя говорит о запуске, только пока не видно объявления.
 */
export const SQL_RUNNERS: ReadonlySet<string> = new Set([
    "execsql", "execsqlselect", "existssqlselect", "loansexecsql"
]);
/** Команда: текст последним аргументом, перед ним бывает соединение. */
export const SQL_COMMANDS: ReadonlySet<string> = new Set(["rsdcommand"]);
/**
 * Не команда, хотя и названа похоже: `CRsdCommand(текст, имя, значение, …,
 * тип)` из ora_func выполняет запрос сама и возвращает ответ.
 */
export const SQL_DIRECT: ReadonlySet<string> = new Set(["crsdcommand"]);
/** Выполнят запрос, если им отдали его текст, а не команду. */
export const SQL_RECORDSETS: ReadonlySet<string> = new Set([
    "rsdrecordset", "trsbdataset"
]);

/**
 * Что процедура делает с полученным текстом.
 *
 * text — выполняет; parameters — выполняет вместе с массивом SqlParam;
 * handed — отдаёт дальше, и что с ним будет, отсюда не видно.
 */
export type RslSqlRunner = "text" | "parameters" | "handed";

/** `addParams(cmd, params)`, `SetSqlParams(…)`, но не `PrintParams(…)`. */
const FILLS_COMMAND = /^_?(?:add|set|bind|fill|put|apply|append)\w*param/u;

/** С него в RslStoredSqlRunner начинается имя такой процедуры. */
export const FILLER = "+";

/** Похоже ли по имени, что процедура отдаёт команде массив параметров. */
export const mayFillCommand = (name: string): boolean =>
    FILLS_COMMAND.test(name);

/** О каких процедурах спрашивают, что они делают с текстом. */
export const mayRunSql = (name: string): boolean =>
    SQL_RUNNERS.has(name) || SQL_DIRECT.has(name) || soundsLikeShowing(name);

/**
 * Ответ по одному имени: объявления не видно.
 *
 * Названному как протокол верим: среди 630 таких процедур рабочего проекта не
 * нашлось ни одной, которая точно выполняет свой текст.
 */
export const sqlRunnerByName = (name: string): RslSqlRunner | undefined =>
    SQL_RUNNERS.has(name) ? "parameters"
        : SQL_DIRECT.has(name) ? "text" : undefined;
