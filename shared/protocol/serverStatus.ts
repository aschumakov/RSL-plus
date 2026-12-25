/*
 * Запросы о состоянии сервера и индекса.
 *
 * Команды — в client/src/commands/inspectors, отчёты — в
 * features/inspectorReports.
 */

export interface IRslStatusEntry {
    name: string;
    /** Сколько записей: файлов, документов, символов. */
    count: number;
    /** Учтённый объём в байтах, если он известен. */
    bytes?: number;
    /** Предел, при достижении которого начинается вытеснение. */
    limit?: number;
    /** Чем измеряются записи: для читаемости отчёта. */
    unit?: string;
}

export interface IRslServerStatus {
    entries: IRslStatusEntry[];
    /** Почему вытеснялись внешние сводки. */
    evictions: {
        byCount: number;
        byBytes: number;
        /** Сколько раз вытеснение остановилось: всё остальное закреплено. */
        blockedByPinned: number;
    };
    memory: {
        heapUsedBytes: number;
        heapTotalBytes: number;
        rssBytes: number;
        /** Собран ли мусор перед замером: без --expose-gc нет. */
        collected: boolean;
    };
}

export interface IRslServerStatusAnswer {
    status: IRslServerStatus;
    report: string;
}

/** Где лежит индекс проекта и кто его пишет. */
export interface IRslIndexDirectoryAnswer {
    directory?: string;
    writable: boolean;
    /** Процесс, который держит индекс, если это не сервер. */
    owner?: number;
}

/** О чём отчёт инспектора. */
export type RslInspectorKind =
    | "syntaxTree"
    | "symbolTree"
    | "moduleInterface"
    | "importClosure"
    | "explainSymbol"
    | "explainType";

export interface IRslInspectorRequest {
    kind: RslInspectorKind;
    uri: string;
    /** Смещение курсора; нужно только для двух последних отчётов. */
    offset?: number;
}

export interface IRslInspectorAnswer {
    report: string;
}
