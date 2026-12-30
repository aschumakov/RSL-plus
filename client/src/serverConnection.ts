import * as path from "path";

import {
    Uri,
    window,
    workspace,
    type ExtensionContext,
    type TextEditor
} from "vscode";
import {
    LanguageClient,
    LanguageClientOptions,
    ServerOptions,
    TransportKind
} from "vscode-languageclient/node";

import type {
    IRslActiveDocumentState,
    IRslClientPerformanceEvent,
    IRslInitializationOptions
} from "../../shared/protocol/session";
import type { RslFilesGlob } from "../../shared/protocol/rslFiles";
import { readRslSettings, readSetting } from "./clientSettings";
import { updateStatusBarItem } from "./macroList";

/**
 * Соединение с language server: запуск, остановка и сообщения ему.
 */

let client: LanguageClient;
let languageClientStarted = false;
let activeEditor: TextEditor | undefined = window.activeTextEditor;

/** Для команд, которые есть и до запуска сервера. */
export const serverEnvironment = {
    getClient: () => client,
    isClientReady: () => languageClientStarted
};

function activeRslDocumentUri(): string | null {
    if (
        activeEditor === undefined ||
        activeEditor.document.languageId !== "rsl"
    ) {
        return null;
    }

    return activeEditor.document.uri.toString();
}

function sendClientPerformance(
    event: string,
    fields: IRslClientPerformanceEvent = {}
): void {
    if (!languageClientStarted || client === undefined) {
        return;
    }

    client.sendNotification("clientPerformance", {
        event,
        clientAtMs: Date.now(),
        ...fields
    }).then(
        undefined,
        error => console.error(
            "RSL: client performance notification failed",
            error
        )
    );
}

/*
 * Пауза, за которую серия переключений вкладок склеивается в одно уведомление.
 *
 * Пролистывание по Ctrl+Tab даёт событие на каждую вкладку, а серверу важна
 * только последняя: на промежуточные он начинал разбор и расчёт Problems,
 * которые тут же становились ненужными. Значение маленькое намеренно — при
 * обычном переходе в файл задержка не должна быть заметна.
 */
const ACTIVE_DOCUMENT_COALESCE_MS = 60;

let activeDocumentTimer: NodeJS.Timeout | undefined;
let activeDocumentSentAtMs = 0;

/**
 * Language server использует активный URI, чтобы Problems не терял текущий
 * файл среди групп, которые VS Code сортирует самостоятельно. Resource-
 * настройки вычисляются здесь же, без workspace/configuration round-trip.
 *
 * ПЕРВОЕ уведомление уходит сразу, склеиваются только следующие за ним
 * быстрые переключения (см. ACTIVE_DOCUMENT_COALESCE_MS). Раньше задержке
 * подвергалось любое уведомление, включая одиночный переход в файл: сервер
 * узнавал об активной вкладке с опозданием и до этого продолжал считать
 * покинутый файл — то самое время, которого ждёт пользователь.
 *
 * Настройки читаются в момент отправки, то есть один раз на серию, а не на
 * каждую вкладку.
 */
function notifyActiveDocumentSoon(): void {
    if (activeDocumentTimer) {
        clearTimeout(activeDocumentTimer);
        activeDocumentTimer = undefined;
    }

    const sinceLastMs = Date.now() - activeDocumentSentAtMs;

    if (sinceLastMs >= ACTIVE_DOCUMENT_COALESCE_MS) {
        sendActiveDocumentNotification();
        return;
    }

    activeDocumentTimer = setTimeout(
        () => {
            activeDocumentTimer = undefined;
            sendActiveDocumentNotification();
        },
        ACTIVE_DOCUMENT_COALESCE_MS - sinceLastMs
    );
}

function sendActiveDocumentNotification(): void {
    activeDocumentSentAtMs = Date.now();
    notifyActiveDocument().then(
        undefined,
        error => console.error(
            "RSL: active document notification failed",
            error
        )
    );
}

async function notifyActiveDocument(): Promise<void> {
    if (!languageClientStarted || client === undefined) {
        return;
    }

    const uri = activeRslDocumentUri();
    const resource = uri ? Uri.parse(uri) : undefined;
    const clientAtMs = Date.now();

    await client.sendNotification("activeDocumentChanged", {
        uri,
        settings: resource ? readRslSettings(resource) : undefined,
        clientAtMs
    } satisfies IRslActiveDocumentState);
}

/** Создаёт клиент и запускает сервер; готовности не ждёт. */
export function startLanguageClient(context: ExtensionContext): LanguageClient {
    const serverModule = context.asAbsolutePath(
        path.join("server", "out", "server.js")
    );

    /*
     * Для стабильного повседневного запуска не используем
     * фиксированный --inspect=6009.
     *
     * Когда потребуется отладка именно language server,
     * можно временно вернуть:
     * execArgv: ["--nolazy", "--inspect=6009"]
     */
    const debugOptions = {
        execArgv: ["--nolazy"]
    };

    const serverOptions: ServerOptions = {
        run: {
            module: serverModule,
            transport: TransportKind.ipc
        },
        debug: {
            module: serverModule,
            transport: TransportKind.ipc,
            options: debugOptions
        }
    };

    const macroFileWatcher =
        workspace.createFileSystemWatcher(
            "**/*.{[mM][aA][cC],[iI][nN][cC]}" satisfies RslFilesGlob
        );
    /*
     * .editorconfig тоже наблюдается: из него берётся отступ при
     * форматировании, и правка файла обязана действовать сразу, а не
     * после перезапуска редактора.
     */
    const editorConfigWatcher =
        workspace.createFileSystemWatcher("**/.editorconfig");
    /*
     * Настройка проекта тоже наблюдается: она задаёт область поиска
     * модулей, и её правка обязана действовать сразу, а не после
     * перезапуска редактора.
     */
    const projectConfigWatcher =
        workspace.createFileSystemWatcher("**/.rslplus.json");
    const performanceLogFile = readSetting(
        "performance.logFile",
        ""
    ).trim();
    const initialSettings = readRslSettings();

    context.subscriptions.push(
        macroFileWatcher,
        editorConfigWatcher,
        projectConfigWatcher
    );

    const clientOptions: LanguageClientOptions = {
        documentSelector: [
            {
                scheme: "file",
                language: "rsl"
            }
        ],
        synchronize: {
            fileEvents: [
                macroFileWatcher,
                editorConfigWatcher,
                projectConfigWatcher
            ]
        },
        middleware: {
            provideDocumentSymbols: async (document, token, next) => {
                const startedAtMs = Date.now();
                sendClientPerformance("client.outline.request", {
                    uri: document.uri.toString()
                });
                const result = await next(document, token);
                sendClientPerformance("client.outline.response", {
                    uri: document.uri.toString(),
                    durationMs: Date.now() - startedAtMs
                });
                return result;
            }
        },
        initializationOptions: {
            /*
             * Каталог индекса вычисляет сервер — одинаково для VS Code,
             * Claude Code и командной строки: %LOCALAPPDATA%\rsl-plus\index.
             * Прежде здесь передавались пути в workspaceStorage: каталог в
             * Roaming, свой у каждого клиента. Настройка только
             * переопределяет место.
             */
            indexDirectory: readSetting<string>("index.directory", "") ||
                undefined,
            performanceLogFile: performanceLogFile || undefined,
            initialSettings,
            activeDocumentUri: activeRslDocumentUri(),
            /*
             * Признак клиента: только он шлёт clientReady и
             * activeDocumentChanged. Без признака сервер считает клиента
             * сторонним (Claude Code, другой редактор) и ведёт себя сам —
             * см. editorClient в server.ts.
             */
            client: "vscode-rsl-plus"
        } satisfies IRslInitializationOptions
    };

    client = new LanguageClient(
        "RSTyleLanguage",
        "R-Style Language Server",
        serverOptions,
        clientOptions
    );
    /*
     * Начиная с vscode-languageclient 8.x обработчики можно и нужно
     * регистрировать до запуска клиента. Это исключает потерю ранних
     * сообщений от language server.
     */
    registerServerNotifications(context);

    client.start().then(
        async () => {
            languageClientStarted = true;

            /* Активный файл известен серверу до фонового обхода workspace. */
            await notifyActiveDocument();

            await client.sendNotification("clientReady");
        },
        error => {
            console.error(
                "RSL language client start failed",
                error
            );

            window.showErrorMessage(
                "Не удалось запустить RSL language server. " +
                "Смотри Output → R-Style Language Server."
            );

            return undefined;
        }
    ).then(
        undefined,
        error => {
            console.error(
                "RSL clientReady notification failed",
                error
            );
        }
    );

    /*
     * Неиспользуемые объявления теперь рассчитываются language server
     * и выводятся как Diagnostics в панели Problems.
     */
    context.subscriptions.push(
        window.onDidChangeActiveTextEditor(editor => {
            activeEditor = editor;
            /* Серия быстрых переключений уходит одним уведомлением. */
            notifyActiveDocumentSoon();
        }),
        workspace.onDidChangeConfiguration(event => {
            if (!event.affectsConfiguration("rslPlus")) {
                return;
            }
            notifyActiveDocument().then(
                undefined,
                error => console.error(
                    "RSL: active settings notification failed",
                    error
                )
            );
        })
    );

    return client;
}

/**
 * Регистрирует сообщения, которые сервер отправляет клиенту.
 *
 * Обработчики регистрируются до client.start(), поэтому сервер не
 * может прислать раннее сообщение до появления соответствующего
 * обработчика на стороне расширения.
 */
function registerServerNotifications(
    context: ExtensionContext
): void {
    context.subscriptions.push(
        client.onNotification(
            "updateStatusBar",
            (value: number) => {
                updateStatusBarItem(value);
            }
        ),
        client.onNotification(
            "noRootFolder",
            () => {
                window.showErrorMessage(
                    "Импорт макросов недоступен. " +
                    "Для полноценной работы необходимо " +
                    "открыть папку или рабочую область."
                );
            }
        )
    );
}

export function stopLanguageClient(): Promise<void> | undefined {
    languageClientStarted = false;

    /* Отложенное уведомление отправлять уже некуда. */
    if (activeDocumentTimer) {
        clearTimeout(activeDocumentTimer);
        activeDocumentTimer = undefined;
    }

    if (client === undefined) {
        return undefined;
    }

    return client.stop();
}
