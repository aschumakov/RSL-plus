/**
 * Чем в RSL запускают SQL: имена, по которым это видно без объявления.
 */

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

/** parameters — принимает и массив SqlParam; text — только текст. */
export type RslSqlRunner = "text" | "parameters";
