/*
 * Общие типы сервера; настройки — из shared/protocol.
 *
 * Новые типы кладите рядом с их кодом, а не сюда.
 */

/* Настройки описаны в shared/protocol: их собирает клиент. */
export type {
    IRslCodeLensSettings,
    IRslDiagnosticSettings,
    IRslFormatSettings,
    IRslSettings,
    RslLanguageDialect,
    RslSpecialVariablesSetting,
    RslUnknownVariablesSetting,
    RslWorkspaceIndexingMode
} from "../../shared/protocol/settings";

/**
 * Диапазон в абсолютных смещениях документа.
 */
export interface IRange {
    start: number;
    end: number;
}
