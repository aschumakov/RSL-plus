/*
 * Что клиент сообщает серверу при запуске и о смене файла.
 *
 * По признаку клиента сервер понимает, ждать ли уведомлений расширения или
 * вести себя как с любым другим редактором.
 */

import type { IRslSettings } from "./settings";

/**
 * Клиент — расширение RSL-plus для VS Code.
 *
 * Только оно шлёт clientReady и activeDocumentChanged и передаёт настройки
 * при запуске. С любым другим клиентом LSP сервер ведёт себя сам.
 */
export type RslEditorClient = "vscode-rsl-plus";

/** initializationOptions расширения. */
export interface IRslInitializationOptions {
    client?: RslEditorClient;
    /**
     * Каталог индекса: настройка rslPlus.index.directory. Пусто —
     * каталог по умолчанию, см. core/indexDirectory.
     */
    indexDirectory?: string;
    performanceLogFile?: string;
    initialSettings?: IRslSettings;
    activeDocumentUri?: string | null;
}

/** Уведомление activeDocumentChanged. */
export interface IRslActiveDocumentState {
    uri?: string | null;
    settings?: IRslSettings;
    clientAtMs?: number;
}

/** Уведомление clientPerformance: событие и его поля. */
export interface IRslClientPerformanceEvent {
    [name: string]: string | number | boolean | null | undefined;
    event?: string;
    clientAtMs?: number;
}
