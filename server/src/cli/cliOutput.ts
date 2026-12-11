/** Коды выхода и вывод командной строки: общие для всех команд. */
export const RSL_CHECK_EXIT = {
    ok: 0,
    badArguments: 2,
    unreadableFile: 3,
    internalFailure: 4
} as const;

export interface IRslCheckOutput {
    /** Результат выбранного формата: только он и ничего больше. */
    stdout(line: string): void;
    /** Прогресс, предупреждения и описания сбоев. */
    stderr(line: string): void;
}
