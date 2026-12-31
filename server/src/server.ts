/*
 * Языковой сервер: запуск, связь служб, события документов.
 *
 * Здесь только порядок: что создать, что начать после подключения, как
 * ответить на открытие, правку и закрытие файла. Обработчики запросов — в
 * features, проверки — в diagnostics.
 */

import {
    FileChangeType,
    InitializeParams,
    ProposedFeatures, createConnection,
    TextDocuments
} from "vscode-languageserver/node";

import * as fs from "fs";
import * as nodePath from "path";

import { TextDocument } from "vscode-languageserver-textdocument";

import { uriToPath } from "./core/identity/filePath";
import {
    readRslProjectSettings,
    RSL_PROJECT_SETTINGS_FILE
} from "./config/projectSettingsFile";
import { readEditorLibraryPaths } from "./core/editorSettingsFile";
import {
    cancelRslGitSnapshots,
    readRslGitSnapshot
} from "./indexing/gitSnapshot";
import { RslCompactFactsSink } from "./analysis/compactFactsSink";
import { RslSymbol } from "./symbols/rslSymbol";
import { RslDiagnosticEngine } from "./diagnostics/diagnosticEngine";
import { DiagnosticsCoordinator } from "./diagnostics/diagnosticsCoordinator";
import {
    DocumentAnalysisService,
    type ParseWaitMode
} from "./services/documentAnalysisService";
import {
    connectionWithChangeLog,
    RslDocumentChangeLog
} from "./services/documentChangeLog";
import { RslDefinitionProvider } from "./features/navigation/definitionProvider";
import {
    buildRslFileRenameEdit
} from "./features/fileRenameProvider";
import { DEFAULT_DIAGNOSTIC_SETTINGS } from "./diagnostics";
import {
    UnknownVariableAudit
} from "./diagnostics/unknownVariableAudit";
import { RslLanguageFeatureRegistry } from "./features/languageFeatureRegistry";
import { RslScopeResolver } from "./scopeResolver";
import {
    PlatformModuleCatalog
} from "./builtins/platformModuleCatalog";
import { IRslSettings } from "./interfaces";
import { RslSettingsService } from "./services/settingsService";
import { DEFAULT_QUALITY_SETTINGS } from "./quality/qualityTypes";
import { WorkspaceIndex } from "./workspaceIndex";
import { WorkspaceModuleLoader } from "./indexing/workspaceModuleLoader";
import {
    RslCatalogWarmupService
} from "./indexing/catalogWarmupService";
import {
    CompactModuleWorkerService
} from "./indexing/compactModuleWorkerService";
import { WorkspaceModuleResolver } from "./indexing/workspaceModuleResolver";
import {
    WorkspaceFileDiscoveryService
} from "./indexing/workspaceFileDiscoveryService";
import {
    shouldHandleWatchedFileChange
} from "./indexing/watchedFileRouting";
import { ReferenceIndex } from "./analysis/referenceIndex";
import {
    RslReferenceShardStore
} from "./analysis/referenceShards";
import { RslCatalogStore } from "./indexing/catalogStore";
import { RslReferenceGraphService } from "./application/referenceGraphService";
import {
    collectRslServerStatus,
    formatRslServerStatus
} from "./features/serverStatus";
import {
    PerformanceLogger,
    type IPerformanceFields
} from "./performanceLogger";

import type {
    IRslActiveDocumentState,
    IRslClientPerformanceEvent,
    IRslInitializationOptions,
    RslEditorClient
} from "../../shared/protocol/session";
import { errorDetails } from "./core/errorText";
import { registerRslToolRequests } from "./features/toolRequests";
import { RslCatalogStartup } from "./indexing/catalogStartup";
import {
    textFromDiskIfMangled,
    reportClientEncoding
} from "./services/documentEncoding";
import {
    RslIndexStorageService,
    IRslIndexStorageOptions
} from "./services/indexStorageService";
import { RSL_SERVER_CAPABILITIES } from "./services/serverCapabilities";
import { onRslRequest } from "./features/rslRequests";
const connection = createConnection(ProposedFeatures.all);
/*
 * Документы клиента — с поправкой на кодировку для клиентов, кроме VS Code.
 *
 * VS Code открывает файлы CP866 и UTF-16 правильно: расширение задаёт ему
 * кодировку. Другой клиент (Claude Code) читает файл как UTF-8, и вся
 * кириллица CP866 приходит символами замены: имена с ней не находятся ни
 * переходом, ни ссылками. Такой текст заменяется прочитанным с диска.
 *
 * Позиции клиента при этом остаются верными: в CP866 буква — один байт, а
 * одиночный байт старше 0x7F в UTF-8 недопустим и даёт ровно один символ
 * замены. Строки и столбцы совпадают.
 */
const documents = new TextDocuments<TextDocument>({
    create(uri, languageId, version, content) {
        return TextDocument.create(
            uri,
            languageId,
            version,
            editorClient ? content : textFromDiskIfMangled(uri, content, logMessage)
        );
    },
    update(document, changes, version) {
        /*
         * Полная замена текста (так шлёт изменения Claude Code после правки
         * файла на диске) проходит ту же поправку, что и открытие.
         */
        const last = changes[changes.length - 1];

        if (!editorClient && last && !("range" in last)) {
            return TextDocument.create(
                document.uri,
                document.languageId,
                version,
                textFromDiskIfMangled(document.uri, last.text, logMessage)
            );
        }

        return TextDocument.update(document, changes, version);
    }
});
const workspaceIndex = new WorkspaceIndex();
/*
 * Каталог прикладных модулей читается лениво: см. ensureLoaded ниже, он
 * вызывается по готовности списка Import, а не из обработчика Completion.
 */
const platformModules = new PlatformModuleCatalog({
    log: message => logMessage(message)
});
const scopeResolver = new RslScopeResolver(
    workspaceIndex,
    undefined,
    platformModules
);
const defaultSettings: IRslSettings = {
    language: { dialect: "rsBank" },
    imports: { enabled: true, libraryPaths: [] },
    autoImport: { enabled: true },
    analysis: { workspaceIndexing: "activeImports" },
    semanticHighlighting: { maxFileSizeKb: 512 },
    inlayHints: { variableTypes: false, parameterNames: true },
    format: {
        keywordCase: "asIs",
        spaceAroundOperators: true,
        alignAssignments: true,
        useEditorConfig: true,
        indentStyle: "editor",
        indentSize: 0,
        maxLineLength: 128
    },
    codeLens: { references: false },
    quality: DEFAULT_QUALITY_SETTINGS,
    diagnostics: DEFAULT_DIAGNOSTIC_SETTINGS
};
const settingsService = new RslSettingsService(defaultSettings);
/*
 * Audit-отчёты по путям из настроек.
 *
 * Правило о необъявленных переменных по умолчанию выключено, и включать его
 * следует не раньше, чем прогон по репозиторию макросов покажет, что ложных
 * срабатываний в полном контексте не осталось. Отчёт — вход в это решение.
 */
const unknownVariableAudits = new Map<string, UnknownVariableAudit>();
const diagnosticEngine = new RslDiagnosticEngine({
    audit: (auditFile, findings) => {
        let audit = unknownVariableAudits.get(auditFile);

        if (!audit) {
            audit = new UnknownVariableAudit(auditFile, { log: logMessage });
            unknownVariableAudits.set(auditFile, audit);
        }
        audit.append(findings);
    }
});
const referenceIndex = new ReferenceIndex({ log: logMessage });
/*
 * Куда попадают факты одного настоящего чтения файла.
 *
 * Читают файл двое — загрузчик Import и достройка каталога, — и оба
 * получают ответ целиком. Приёмник один: одно сканирование кормит всех,
 * кому эти факты нужны.
 */
const compactFacts = new RslCompactFactsSink(referenceIndex);

/*
 * Постоянные записи о разрешённых ссылках.
 *
 * Find All References читает и разбирает каждый файл-кандидат заново: на
 * проверенном проекте популярное имя даёт 2533 кандидата и 4,2 секунды одного
 * только разбора — при каждом запросе. Записи появляются тогда, когда файл всё
 * равно пришлось разобрать, и живут до его изменения.
 */
const referenceShards = new RslReferenceShardStore({ log: logMessage });
const performanceLogger = new PerformanceLogger(message => logMessage(message));

let hasWorkspaceFolderCapability = false;
/*
 * Клиент умеет перезапрашивать semantic tokens по просьбе сервера. Без этого
 * подсветка обновится только со следующей правкой документа, поэтому просить
 * бессмысленно.
 */
let hasSemanticTokensRefreshCapability = false;
let hasCodeLensRefreshCapability = false;
let workFolderOpened = false;
let clientReady = false;
/*
 * Клиент — расширение RSL-plus для VS Code.
 *
 * Только оно шлёт clientReady и activeDocumentChanged и передаёт настройки
 * в initializationOptions. Любой другой клиент LSP (Claude Code, другой
 * редактор) этого не делает, и прежде сервер с ним не начинал обход
 * проекта и не грузил Import открытого файла: переход и поиск символов
 * отвечали пусто. Для такого клиента сервер ведёт себя сам — см.
 * startWithoutEditorClient.
 */
let editorClient = false;
const RSL_EDITOR_CLIENT: RslEditorClient = "vscode-rsl-plus";
let activeDocumentUri: string | undefined;
let lastReportedModuleCount = -1;
let moduleCountTimer: NodeJS.Timeout | undefined;

/*
 * Журнал в файл — для клиентов, у которых журнал сервера не увидеть
 * (Claude Code): RSL_PLUS_LOG_FILE=<путь>.
 */
const RSL_PLUS_LOG_FILE = (process.env.RSL_PLUS_LOG_FILE || "").trim();

function logMessage(message: string): void {
    const line = `[${new Date().toISOString()}] PID=${process.pid} ${message}`;

    connection.console.log(line);

    if (RSL_PLUS_LOG_FILE) {
        try {
            fs.appendFileSync(RSL_PLUS_LOG_FILE, line + "\n", "utf8");
        } catch (_error) {
            /* Журнал — вспомогательный: его сбой работе не мешает. */
        }
    }
}

const indexStorage = new RslIndexStorageService(logMessage);

logMessage(`Language server started. Node=${process.version}`);

process.on("unhandledRejection", reason => {
    logMessage(`UNHANDLED REJECTION\n${errorDetails(reason)}`);
});

process.on("uncaughtException", error => {
    logMessage(`UNCAUGHT EXCEPTION\n${errorDetails(error)}`);
});

process.on("exit", code => {
    logMessage(`Language server exited. Code=${code}`);
});

function sendClientNotification(method: string, params?: unknown): void {
    connection.sendNotification(method, params).then(
        undefined,
        error => logMessage(
            `Client notification failed: ${method}\n${errorDetails(error)}`
        )
    );
}

function notifyClient(method: string, params?: unknown): void {
    if (clientReady) {
        sendClientNotification(method, params);
    }
}

function notifyModuleCount(force: boolean = false): void {
    const publish = (): void => {
        moduleCountTimer = undefined;
        const count = workspaceIndex.size;

        if (!force && count === lastReportedModuleCount) {
            return;
        }

        lastReportedModuleCount = count;
        notifyClient("updateStatusBar", count);
    };

    if (force) {
        if (moduleCountTimer) {
            clearTimeout(moduleCountTimer);
            moduleCountTimer = undefined;
        }
        publish();
        return;
    }

    if (!moduleCountTimer) {
        moduleCountTimer = setTimeout(publish, 250);
    }
}

let languageFeatures: RslLanguageFeatureRegistry;

function invalidateProviderCaches(uri: string): void {
    languageFeatures?.invalidate(uri);
}

let diagnosticsCoordinator: DiagnosticsCoordinator;

/*
 * Внешние файлы читает и сканирует отдельный поток: это единственная работа,
 * вынос которой в worker подтверждён замерами (компактный ответ вместо AST,
 * npm run bench --scenario=external). Поток создаётся лениво первым запросом.
 */
const compactModules = new CompactModuleWorkerService({ log: logMessage });

/** Import активного файла загружается в первую очередь. */
function enqueueActiveImports(
    uri: string,
    imports: readonly string[]
): void {
    if (uri === activeDocumentUri) {
        moduleLoader.enqueueImports(imports, "foreground");
    }
}

const moduleLoader = new WorkspaceModuleLoader(
    workspaceIndex,
    {
        log: logMessage,
        performance: performanceLogger,
        compactModules,
        onModuleLoaded: module => {
            refreshOpenDependents(module.uri);
        },
        onModuleCountChanged: () => notifyModuleCount(),
        /* Факты чтения — в общий приёмник, а не мимо него. */
        onCompactFacts: response => compactFacts.accept(response)
    },
    referenceIndex
);

/*
 * Достройка каталога проекта.
 *
 * Идёт при любом режиме индексации: каталог отвечает на Ctrl+T, Go to
 * Implementation и переименование файла, и его полнота не должна зависеть
 * от того, какие файлы пользователь успел задеть в этом сеансе.
 */
/*
 * Сохранённый состав проекта между запусками.
 *
 * Каталог собирается фоновым обходом всего проекта: на проверенном проекте это
 * 6165 файлов и 104 МБ чтения, и до конца обхода Ctrl+T видит только
 * прочитанное. Сохранённый состав даёт полный ответ сразу, а обход идёт следом
 * и читает только изменившиеся файлы.
 */
const catalogStore = new RslCatalogStore({ log: logMessage });
const referenceGraph = new RslReferenceGraphService({
    referenceIndex,
    catalogStore,
    isOpen: uri => workspaceIndex.getModule(uri)?.isOpen === true,
    log: logMessage,
    onAffected: uri => referenceShards.invalidate(uri),
    /* Счёт использований над процедурами был неполным или устарел. */
    onChanged: () => refreshCodeLensesLater()
});

let codeLensRefreshTimer: NodeJS.Timeout | undefined;

/*
 * Одна просьба на серию: при git checkout граф меняется на каждом прочитанном
 * файле, а каждая просьба заставляет редактор заново спросить строки всех
 * видимых файлов — по 40–90 мс на файл.
 */
function refreshCodeLensesLater(): void {
    if (
        codeLensRefreshTimer || !hasCodeLensRefreshCapability ||
        !settingsService.getWorkspaceSnapshot().codeLens?.references
    ) {
        return;
    }

    codeLensRefreshTimer = setTimeout(() => {
        codeLensRefreshTimer = undefined;
        void connection.sendRequest("workspace/codeLens/refresh")
            .catch(() => undefined);
    }, 1000);
}

referenceShards.graph = referenceGraph.graph;

const catalogWarmup = new RslCatalogWarmupService({
    index: workspaceIndex,
    log: logMessage,
    store: catalogStore,
    /*
     * Обход читает файл целиком, и его ответ несёт всё, что посчитал
     * worker. Прежде хэши идентификаторов здесь выбрасывались, и индекс
     * ссылок добывал то же самое сам, читая файл второй раз.
     */
    onCompactFacts: response => {
        compactFacts.accept(response);
        referenceGraph.facts(response);
    },
    /*
     * Чтение и сканирование — в том же worker, что у фоновой индексации, с
     * фоновым приоритетом: навигация и Import активного файла его
     * обгоняют.
     */
    read: uri => compactModules.index({
        uri,
        generation: 0,
        priority: "background"
    }),
    onCatalogChanged: () => scheduleWorkspaceRefreshForOpenDocuments(),
    onProgress: progress => {
        if (progress.complete) {
            logMessage(
                "Каталог проекта достроен: файлов " + progress.done +
                ", пропущено " + progress.skipped
            );
            indexStorage.updateManifest(true);
            referenceGraph.settle();
        }
    }
});

/*
 * Каталог пополнился — межфайловые ответы могли устареть.
 *
 * Неоднозначная ссылка и неизвестное имя — это ответы про весь проект:
 * появление модуля в каталоге меняет их, не меняя ни текста открытого
 * файла, ни его импортов. Ключ межфайловой фазы включает ревизию каталога,
 * поэтому достаточно попросить пересчёт — он сам решит, нужен ли он.
 */
let workspaceRefreshTimer: NodeJS.Timeout | undefined;

function scheduleWorkspaceRefreshForOpenDocuments(): void {
    if (workspaceRefreshTimer) {
        return;
    }

    workspaceRefreshTimer = setTimeout(() => {
        workspaceRefreshTimer = undefined;

        for (const document of documents.all()) {
            diagnosticsCoordinator.scheduleWorkspace(document.uri, 0);
        }
    }, 750);
    workspaceRefreshTimer.unref?.();
}

const catalogStartup = new RslCatalogStartup({
    index: workspaceIndex,
    store: catalogStore,
    warmup: catalogWarmup,
    graph: referenceGraph,
    onRestored: scheduleWorkspaceRefreshForOpenDocuments,
    log: logMessage
});

const workspaceDiscovery = new WorkspaceFileDiscoveryService({
    log: logMessage,
    performance: performanceLogger,
    onFiles: uris => {
        moduleLoader.registerWorkspaceFiles(uris);
        /*
         * Корни известны — значит известно и то, какая библиотека лежит
         * внутри проекта: по такой отдельный указатель не строится.
         */
        workspaceIndex.setWorkspaceRoots(workspaceDiscovery.rootPaths());
        diagnosticsCoordinator.workspaceReady();
        schedulePrewarmLibraries();
        void catalogStartup.start(uris);
        definitionProvider?.clearCaches();
    }
});

/*
 * Журнал правок: где именно менялся документ.
 *
 * Редактор присылает точные диапазоны, и без журнала они пропадали — служба
 * искала изменение заново сравнением префикса и суффикса двух версий текста.
 */
const documentChangeLog = new RslDocumentChangeLog();
const documentAnalysis = new DocumentAnalysisService(
    documents,
    workspaceIndex,
    settingsService,
    {
        log: logMessage,
        performance: performanceLogger,
        changedSpan: (uri, from, to, previousLength, nextLength) =>
            documentChangeLog.changedSpan(
                uri,
                from,
                to,
                previousLength,
                nextLength
            ),
        invalidateProviderCaches,
        /*
         * Разбор своего файла запускает обе волны: локальные ошибки сразу,
         * межфайловые — отложенно, но обязательно для той же версии.
         *
         * Загрузка чужого модуля тоже задевает обе: проверка необъявленной
         * переменной признаёт объявлением и переменную импортированного
         * модуля. Лишней работы это не создаёт — ключ локальной фазы
         * включает состояние импортов, и без его изменения расчёт не
         * повторяется (см. refreshOpenDependents).
         */
        onParsed: (module, wasKnown) => {
            diagnosticsCoordinator.scheduleLocal(module.uri, 0);
            diagnosticsCoordinator.scheduleWorkspace(module.uri);
            notifyModuleCount();
            /* Подсветка, отданная до готовности модели, теперь уточняется. */
            languageFeatures?.notifyParsed(module.uri);

            if (!wasKnown) {
                refreshOpenDependents(module.uri);
            }
        },
        onImports: (uri, imports) => {
            /*
             * Здесь AST уже построен, то есть список Import окончателен и
             * транзитивные Import разобранных файлов видны. Диагностика
             * сообщает те же Import позже и своего вызова не делает: он был бы
             * повторным для того же файла.
             */
            void preparePlatformModules([uri]);
            enqueueActiveImports(uri, imports);
        }
    }
);

diagnosticsCoordinator = new DiagnosticsCoordinator(
    connection,
    documents,
    workspaceIndex,
    settingsService,
    diagnosticEngine,
    {
        isParseBusy: uri => documentAnalysis.isBusyFor(uri),
        waitForIdle: uri => documentAnalysis.whenIdle(uri),
        log: logMessage,
        performance: performanceLogger,
        /* Прикладные модули готовит onImports после разбора: см. выше. */
        onImports: enqueueActiveImports,
        /*
         * Тот же resolver, что у интерактивных запросов: у него есть каталог
         * прикладных модулей, без которого Import-контекст любого файла с
         * `Import CommonInter` выглядел бы неполным.
         */
        resolver: scopeResolver
    }
);

/*
 * Resource-настройки приходят вместе с уведомлением об активном документе.
 * Пересчитываем Problems только при реальном изменении snapshot.
 */
settingsService.onDidResolve((uri, settings) => {
    const document = documents.get(uri);

    workspaceIndex.setImportsEnabled(settings.imports.enabled);
    workspaceIndex.setLibraryPaths(settings.imports.libraryPaths);
    moduleLoader.setIndexingMode(settings.analysis.workspaceIndexing);

    const module = document &&
        workspaceIndex.getCurrentModule(uri, document.version);

    if (!document || !module) {
        return;
    }

    if (uri === activeDocumentUri && settings.imports.enabled) {
        moduleLoader.enqueueImports(module.imports, "foreground");
    }

    diagnosticsCoordinator.scheduleLocal(uri, 0);
    diagnosticsCoordinator.scheduleWorkspace(uri, 0);
});

connection.onNotification("clientReady", () => {
    clientReady = true;
    /* По умолчанию загружается только транзитивная цепочка Import открытых файлов. */
    notifyModuleCount(true);
    startWorkspaceDiscovery();
});

/**
 * Обход проекта; без папки обходить нечего, и состав известен сразу — пуст.
 *
 * Иначе файл, открытый сам по себе, ждал бы обхода всегда: Import из папок
 * библиотек не читались бы, а проверки имён молчали.
 */
function startWorkspaceDiscovery(): void {
    if (workspaceDiscovery.rootPaths().length > 0) {
        workspaceDiscovery.schedule();

        return;
    }

    moduleLoader.registerWorkspaceFiles([]);
    diagnosticsCoordinator.workspaceReady();
    schedulePrewarmLibraries();
}

connection.onNotification(
    "activeDocumentChanged",
    (value: IRslActiveDocumentState | string | null | undefined) => {
        let state: IRslActiveDocumentState;

        if (typeof value === "string") {
            state = { uri: value };
        } else if (value == null) {
            state = { uri: null };
        } else {
            state = value;
        }
        activateDocument(state);
    }
);

/** Активный документ сменился: см. activeDocumentChanged и didOpen. */
function activateDocument(state: IRslActiveDocumentState): void {
    {
        const uri = state.uri || undefined;
        activeDocumentUri = uri;

        if (uri && state.settings) {
            settingsService.updateResource(uri, state.settings);
        }

        const settings = uri
            ? settingsService.getAvailable(uri)
            : settingsService.getWorkspaceSnapshot();
        workspaceIndex.setImportsEnabled(settings.imports.enabled);
        workspaceIndex.setLibraryPaths(settings.imports.libraryPaths);
        referenceGraph.setLibraryPaths(
            settingsService.getWorkspaceSnapshot().imports.libraryPaths
        );
        moduleLoader.setIndexingMode(settings.analysis.workspaceIndexing);
        moduleLoader.beginForegroundGeneration();
        moduleLoader.noteInteractiveActivity();
        workspaceDiscovery.noteInteractiveActivity();
        documentAnalysis.setActiveDocument(uri);
        diagnosticsCoordinator.setActiveDocument(uri);
        workspaceIndex.setTemporaryLibraryRoot(
            uri ? directoryOutsideWorkspace(uri) : undefined
        );

        const module = uri ? workspaceIndex.getModule(uri) : undefined;
        if (module && settings.imports.enabled) {
            moduleLoader.enqueueImports(module.imports, "foreground");
        }

        performanceLogger.mark("activeDocument.changed", {
            uri: uri ?? null,
            settingsSource: state.settings ? "clientSnapshot" : "cached",
            clientToServerMs: typeof state.clientAtMs === "number"
                ? Math.max(0, Date.now() - state.clientAtMs)
                : undefined
        });
    }
}

/**
 * Клиент не расширение VS Code: сервер сам делает то, о чём расширение
 * сообщает уведомлениями.
 *
 * - обход проекта начинается сразу после initialized — как по clientReady;
 * - активным считается последний открытый документ — см. didOpen;
 * - настройки читаются из rsl-plus.json в корне проекта, как у командной
 *   строки: настроек редактора у такого клиента нет.
 *
 * Свои уведомления (счётчик модулей, состояние сервера) такому клиенту не
 * шлются: он о них не знает.
 */
function startWithoutEditorClient(): void {
    startWorkspaceDiscovery();
}

function applyProjectSettingsFile(): void {
    const root = workspaceDiscovery.rootPaths()[0];

    if (!root) {
        return;
    }

    const file = readRslProjectSettings(
        nodePath.join(root, RSL_PROJECT_SETTINGS_FILE),
        root
    );
    /* Библиотеки, не заданные в rsl-plus.json, — из настроек VS Code. */
    const editorLibraries = file?.libraryPaths
        ? undefined
        : readEditorLibraryPaths(root);

    if (!file && !editorLibraries) {
        return;
    }

    for (const problem of file?.problems || []) {
        logMessage(problem);
    }

    settingsService.updateFromConfiguration({
        rslPlus: {
            diagnostics: file?.diagnostics,
            quality: file?.quality,
            imports: { libraryPaths: file?.libraryPaths ?? editorLibraries }
        }
    });

    if (file) {
        logMessage("Настройки проекта: " + file.file);
    }

    if (editorLibraries) {
        logMessage("Библиотеки из настроек VS Code: " + editorLibraries.join(", "));
    }
}

connection.onNotification(
    "clientPerformance",
    (value: IRslClientPerformanceEvent | undefined) => {
        if (!value || typeof value.event !== "string") {
            return;
        }

        const fields: IPerformanceFields = {};
        for (const [name, fieldValue] of Object.entries(value)) {
            if (
                name !== "event" &&
                name !== "clientAtMs" &&
                (
                    typeof fieldValue === "string" ||
                    typeof fieldValue === "number" ||
                    typeof fieldValue === "boolean" ||
                    fieldValue === null
                )
            ) {
                fields[name] = fieldValue;
            }
        }
        if (typeof value.clientAtMs === "number") {
            fields.clientToServerMs = Math.max(
                0,
                Date.now() - value.clientAtMs
            );
        }
        performanceLogger.mark(value.event, fields);
    }
);

function getCurDoc(uri: string): TextDocument | undefined {
    return documents.get(uri);
}

/**
 * Единственный путь от имени модуля к файлу проекта.
 *
 * Каталог отвечает всегда; обход диска нужен только пока каталог строится, и
 * найденное сразу в него попадает. См. workspaceModuleResolver.
 */
const moduleFileResolver = new WorkspaceModuleResolver({
    catalog: {
        resolveWorkspaceFile: name => workspaceIndex.resolveWorkspaceFile(name),
        registerWorkspaceFile: uri => workspaceIndex.registerWorkspaceFile(uri),
        workspaceFilesReady: () => workspaceIndex.workspaceFilesReady
    },
    roots: () => workspaceDiscovery.rootPaths(),
    /*
     * Исключения — та же политика, что у обхода состава проекта.
     *
     * Иначе адресный поиск нашёл бы файл, исключённый настройкой, и один и
     * тот же Import разрешался бы по-разному до и после построения каталога.
     */
    isExcluded: full => workspaceDiscovery.searchPolicy().isExcluded(full),
    /* После прохода по корням проекта — и только после него. */
    library: name => workspaceIndex.resolveLibraryFile(name),
    log: logMessage
});

const definitionProvider = new RslDefinitionProvider({
    getOpenDocument: getCurDoc,
    ensureDocumentParsed,
    getLoadedModules: () => workspaceIndex.getModules(),
    getImportedModules: uri => workspaceIndex.getImportedModules(uri),
    findWorkspaceFileUri: name =>
        workspaceIndex.findWorkspaceFileUri(name),
    resolveWorkspaceFileUri: name =>
        workspaceIndex.resolveWorkspaceFile(name),
    resolveModuleFile: name => moduleFileResolver.resolve(name),
    invalidateModuleFiles: () => moduleFileResolver.invalidate(),
    ensureModuleByName: name => moduleLoader.ensureLoadedByName(name),
    ensureImportedSymbol: (uri, symbolName) =>
        moduleLoader.ensureImportedSymbol(uri, symbolName),
    getDefinitionRange: (uri, object) =>
        workspaceIndex.getDefinitionRange(uri, object),
    liveSymbol: (uri, object) =>
        workspaceIndex.liveSymbol(uri, object),
    resolveMethodReference: (uri, tree, receiverOffset, methodName) => {
        const resolved = scopeResolver.resolveMemberReference(
            uri,
            tree,
            receiverOffset,
            methodName
        );
        return resolved
            ? { uri: resolved.uri, symbol: resolved.symbol }
            : undefined;
    },
    log: logMessage
});

languageFeatures = new RslLanguageFeatureRegistry({
    connection,
    documents,
    index: workspaceIndex,
    resolver: scopeResolver,
    definitionProvider,
    canOpenLibraryPages: () => editorClient,
    resolveModuleFile: name => moduleFileResolver.resolve(name),
    referenceIndex,
    referenceShards,
    getFastDocumentSnapshot: document =>
        documentAnalysis.getFastSnapshot(document),
    ensureDocumentParsed,
    requestDocumentParse,
    ensureImportedSymbol: (uri, symbolName) =>
        moduleLoader.ensureImportedSymbol(uri, symbolName),
    findAutoImportModules: (symbolName, options) =>
        moduleLoader.findModulesExportingSymbol(symbolName, 10, options),
    getSettings: uri => settingsService.getAvailable(uri),
    getProblems: uri => diagnosticsCoordinator.currentProblems(uri),
    supportsRefresh: () => hasSemanticTokensRefreshCapability,
    noteInteractiveActivity: () => {
        moduleLoader.noteInteractiveActivity();
        workspaceDiscovery.noteInteractiveActivity();
        documentAnalysis.noteInteractiveActivity();
        catalogWarmup.suspend();
    },
    log: logMessage,
    performance: performanceLogger
});
languageFeatures.register();

connection.onInitialize((params: InitializeParams) => {
    const capabilities = params.capabilities;
    const initializationOptions = params.initializationOptions as
        IRslIndexStorageOptions & IRslInitializationOptions | undefined;
    editorClient = initializationOptions?.client === RSL_EDITOR_CLIENT;
    const storage = indexStorage.configure(params, initializationOptions);
    const { location } = indexStorage;

    if (location) {
        /*
         * Снимок git — сразу, параллельно с обходом каталогов: к моменту,
         * когда сохранённый состав начнут читать, он обычно готов.
         */
        catalogStore.useGitSnapshot(readRslGitSnapshot(location.contextRoot, {
            log: logMessage,
            inWorker: true
        })
            .then(snapshot => {
                if (snapshot) {
                    logMessage(
                        "git: неизменённых файлов " + snapshot.cleanCount +
                        " за " + snapshot.elapsedMs + " мс"
                    );
                }

                return snapshot;
            }));
    }

    referenceIndex.configurePersistence(storage.referenceIndex);
    referenceShards.configurePersistence(storage.referenceShards);
    catalogStore.configurePersistence(storage.catalogStore);
    compactModules.configureCache(storage.compactModules);
    referenceGraph.configure(storage.referenceGraph, location);
    performanceLogger.configure(
        initializationOptions?.performanceLogFile
    );
    definitionProvider.configureWorkspace(params);
    workspaceDiscovery.configure(params);
    activeDocumentUri = initializationOptions?.activeDocumentUri || undefined;
    documentAnalysis.setActiveDocument(activeDocumentUri);
    workFolderOpened = !!(
        (params.workspaceFolders && params.workspaceFolders.length > 0) ||
        params.rootUri ||
        params.rootPath
    );
    hasWorkspaceFolderCapability = !!(
        capabilities.workspace &&
        capabilities.workspace.workspaceFolders
    );
    hasSemanticTokensRefreshCapability = !!(
        capabilities.workspace &&
        capabilities.workspace.semanticTokens &&
        capabilities.workspace.semanticTokens.refreshSupport
    );
    hasCodeLensRefreshCapability =
        capabilities.workspace?.codeLens?.refreshSupport === true;
    settingsService.updateFromConfiguration({
        rslPlus: initializationOptions?.initialSettings
    });

    if (!editorClient) {
        applyProjectSettingsFile();
    }

    const initialSettings = settingsService.getWorkspaceSnapshot();
    workspaceIndex.setImportsEnabled(initialSettings.imports.enabled);
    /* Прогрев указателей уступает тому же окну тишины, что и обход. */
    workspaceIndex.setInteractiveProbe(
        () => workspaceDiscovery.interactiveBusy
    );
    workspaceIndex.setWorkspaceRoots(workspaceDiscovery.rootPaths());
    workspaceIndex.setLibraryPaths(
        initialSettings.imports.libraryPaths
    );
    referenceGraph.setLibraryPaths(initialSettings.imports.libraryPaths);
    moduleLoader.setIndexingMode(
        initialSettings.analysis.workspaceIndexing
    );

    return { capabilities: RSL_SERVER_CAPABILITIES };
});

connection.onInitialized(() => {
    if (!editorClient) {
        startWithoutEditorClient();
    } else if (!workFolderOpened) {
        sendClientNotification("noRootFolder");
    }

    if (hasWorkspaceFolderCapability) {
        connection.workspace.onDidChangeWorkspaceFolders(event => {
            definitionProvider.clearCaches();
            workspaceDiscovery.updateWorkspaceFolders(
                event.added,
                event.removed
            );
            /*
             * Состав проекта собран по прежнему набору папок: удалённая
             * папка не должна продолжать находиться, а добавленная —
             * считаться пустой до конца нового обхода.
             */
            workspaceIndex.resetWorkspaceFiles();
            moduleFileResolver.invalidate();
        });
    }

    onRslRequest(connection, "getMacros", () =>
        workspaceIndex.getWorkspaceFileUris()
    );

    onRslRequest(connection, "rsl/indexDirectory", () =>
        indexStorage.describe()
    );

    registerRslToolRequests({
        connection,
        documents,
        index: workspaceIndex,
        referenceIndex,
        resolver: scopeResolver,
        platformModules
    });

    /*
     * Что сервер держит в памяти.
     *
     * Общая цифра heap не отвечает ни на вопрос «кто занял», ни на вопрос
     * «почему выросло»: постоянных структур стало много, и каждая молча
     * добавляет к сумме.
     */
    onRslRequest(connection, "rsl/serverStatus", () => {
        const status = collectRslServerStatus({
            openModels: () => documents.all().length,
            externalModules: () => ({
                count: workspaceIndex.size,
                bytes: workspaceIndex.externalModuleBytes,
                limit: workspaceIndex.externalModuleLimit
            }),
            catalog: () => ({
                modules: workspaceIndex.catalog.stats.modules,
                symbols: workspaceIndex.catalog.stats.symbols,
                bytes: workspaceIndex.catalog.stats.approximateBytes
            }),
            referenceIndex: () => {
                const stats = referenceIndex.getStats();

                return {
                    files: stats.indexedFiles,
                    identifiers: stats.indexedIdentifiers,
                    persisted: stats.persistedFiles
                };
            },
            referenceShards: () => {
                const stats = referenceShards.stats;

                return {
                    files: stats.files,
                    names: stats.names,
                    buckets: stats.loadedBuckets
                };
            },
            referenceGraph: () => referenceGraph.graph.stats,
            catalogStore: () => ({
                files: catalogStore.stats.files,
                pendingDeclarations: catalogStore.stats.pendingDeclarations,
                loaded: catalogStore.stats.loaded
            }),
            importContexts: () => workspaceIndex.importCacheSize,
            diagnosticCache: () => diagnosticEngine.unitCacheStats,
            semanticTokens: () =>
                languageFeatures?.semanticTokenCacheSize ?? 0,
            pinnedModules: () => workspaceIndex.pinnedModuleCount,
            changeLogSteps: () => documentChangeLog.size,
            evictions: () => workspaceIndex.evictionStats
        });
        const report = formatRslServerStatus(status);

        logMessage(report);

        return { status, report };
    });

    /*
     * Переименование файла: ссылки правятся до самого переименования,
     * поэтому VS Code показывает предварительный просмотр и умеет
     * отменить всё вместе.
     */
    connection.workspace.onWillRenameFiles((event, token) =>
        buildRslFileRenameEdit(
            {
                index: workspaceIndex,
                resolver: scopeResolver,
                getDocument: uri => documents.get(uri),
                log: logMessage,
                warn: message => connection.window.showWarningMessage(message)
            },
            event.files,
            () => token.isCancellationRequested
        ));
});

documents.onDidOpen(event => {
    workspaceIndex.markOpen(event.document.uri);
    documentAnalysis.open(event.document);

    if (!editorClient) {
        /* Активным считается последний открытый: см. editorClient. */
        reportClientEncoding(
            event.document.uri,
            event.document.getText(),
            logMessage
        );
        activateDocument({ uri: event.document.uri });
    }
});

documents.onDidClose(event => {
    const uri = event.document.uri;
    settingsService.clear(uri);
    documentAnalysis.close(uri);
    documentChangeLog.forget(uri);
    diagnosticsCoordinator.close(uri);
    languageFeatures?.forget(uri);
    workspaceIndex.markClosed(uri);
    void recheckClosedFile(uri);
});

documents.onDidChangeContent(change => {
    diagnosticsCoordinator.cancel(change.document.uri);
    documentAnalysis.changed(change.document);
    /*
     * Правка — самый сильный признак работы пользователя, и достройка каталога
     * уступает ей сразу. Прежде она ждала только запросов функций редактора, а
     * при обычном наборе текста продолжала читать файлы. Так же обязаны ждать
     * загрузка модулей и обход проекта.
     */
    catalogWarmup.noteEdit();
    moduleLoader.noteEdit();
    workspaceDiscovery.noteEdit();
});

/**
 * Закрытый файл правили и сохраняли, пока он был открыт.
 *
 * Наблюдатель за файлами такие изменения пропускал: за открытый файл
 * отвечал буфер редактора. Теперь за него отвечают записи, и их надо
 * привести к тому, что на диске.
 */
async function recheckClosedFile(uri: string): Promise<void> {
    if (catalogStore.has(uri) && !await catalogStore.isUnchanged(uri)) {
        await handleWatchedFileChange(uri, FileChangeType.Changed);
    }
}

async function ensureDocumentParsed(
    document: TextDocument,
    mode: ParseWaitMode = "force"
): Promise<RslSymbol | undefined> {
    /* Интерактивный LSP-запрос не должен отменять уже запланированные Problems. */
    return documentAnalysis.ensureParsed(document, mode);
}

/** Разбор нужен, но торопить его незачем: см. DocumentAnalysisService. */
function requestDocumentParse(document: TextDocument): void {
    documentAnalysis.requestParse(document);
}

connection.onDidChangeWatchedFiles(change => {
    for (const fileChange of change.changes) {
        handleWatchedFileChange(
            fileChange.uri,
            fileChange.type
        ).catch(error => {
            logMessage(
                `Watched file processing failed: ${fileChange.uri}\n` +
                errorDetails(error)
            );
        });
    }
});

async function handleWatchedFileChange(
    uri: string,
    type: FileChangeType
): Promise<void> {
    if (/\.editorconfig$/iu.test(uri)) {
        languageFeatures.invalidateEditorConfig();

        return;
    }

    /*
     * Настройка проекта: перечитать и обновить область поиска.
     *
     * Требовать перезапуска редактора ради правки `.rslplus.json`
     * незачем. Работа отложенная: сам обход состава встаёт в обычную
     * очередь и уступает правке, а здесь только сбрасывается то, что
     * могло быть найдено по прежним правилам.
     */
    if (/\.rslplus\.json$/iu.test(uri)) {
        if (workspaceDiscovery.reloadProjectConfig()) {
            /*
             * Прежний состав проекта собран по прежним правилам, и верить
             * ему больше нельзя: до конца нового обхода каталог не готов, а
             * адресный поиск идёт по диску уже по новой политике.
             */
            workspaceIndex.resetWorkspaceFiles();
            moduleFileResolver.invalidate();
            logMessage(
                "Настройка проекта перечитана: область поиска обновлена"
            );
        }

        return;
    }

    /* Открытый файл живёт по буферу редактора: см. shouldHandleWatchedFileChange. */
    if (!shouldHandleWatchedFileChange(type, !!documents.get(uri))) {
        performanceLogger.mark?.("watcher.skipped", {
            uri,
            reason: "documentOpen"
        });
        return;
    }

    referenceIndex.invalidate(uri);
    referenceShards.invalidate(uri);
    catalogStore.invalidate(uri);

    if (type === FileChangeType.Deleted) {
        referenceGraph.removed(uri);
    } else {
        referenceGraph.changed(uri);
    }

    definitionProvider.invalidateUri(uri);
    /* Транзитивно: см. refreshOpenDependents. */
    const dependents = workspaceIndex.getAffectedUris(uri)
        .filter(dependentUri => dependentUri !== uri);

    if (type === FileChangeType.Deleted) {
        moduleLoader.remove(uri);
        documentAnalysis.invalidate(uri);
        /* Каталог держит запись и о незагруженном файле: см. достройку. */
        workspaceIndex.catalog.remove(uri);
        dependents.forEach(dependentUri =>
            diagnosticsCoordinator.scheduleWorkspace(dependentUri, 650)
        );
        return;
    }

    workspaceIndex.registerWorkspaceFile(uri);
    /*
     * Файл изменился на диске: его запись в каталоге устарела. Перечитает
     * достройка — она же и решит, когда это делать.
     */
    catalogWarmup.invalidate(uri);

    if (workspaceIndex.getModule(uri)) {
        /* Не загружаем изменённый файл, если он не был частью активного Import-графа. */
        await moduleLoader.reload(uri);
    }

    dependents.forEach(dependentUri => {
        diagnosticsCoordinator.scheduleLocal(dependentUri, 650);
        diagnosticsCoordinator.scheduleWorkspace(dependentUri, 650);
    });
}

/**
 * Загрузился модуль, от которого зависят открытые файлы.
 *
 * Их собственные версии не изменились, но изменилось Import-замыкание:
 * пересчитываются межфайловые Problems, а подсветка получает шанс
 * перекраситься — известный внешний символ выглядит иначе, чем неизвестный.
 */
function refreshOpenDependents(uri: string): void {
    /*
     * Транзитивно, а не только прямые зависимые.
     *
     * В цепочке `main -> middle -> lib` загрузка lib даёт прямым
     * зависимым только middle. Если middle не открыт, активный main не
     * пересчитывался вовсе — хотя его Import-замыкание изменилось.
     */
    const openDependents = workspaceIndex.getAffectedUris(uri)
        .filter(dependentUri => dependentUri !== uri)
        .filter(dependentUri => !!documents.get(dependentUri));

    openDependents.forEach(dependentUri => {
        /*
         * Локальная фаза — тоже: объявление переменной могло приехать
         * вместе с прочитанным модулем, и до этого вызова ложная ошибка
         * держалась до следующей правки активного файла.
         */
        diagnosticsCoordinator.scheduleLocal(dependentUri, 650);
        diagnosticsCoordinator.scheduleWorkspace(dependentUri, 650);
    });

    if (openDependents.length > 0) {
        /*
         * Прикладные модули зависимых файлов готовятся именно здесь.
         *
         * Транзитивный Import виден только после того, как импортированный
         * файл попал в индекс: пока он не разобран, его собственные Import
         * загрузчику каталога неизвестны. Открытый файл при этом уже
         * разобран, и своего onImports у него больше не будет — то есть без
         * этого вызова классы CommonInter, импортированного внутри
         * middle.mac, не появлялись бы до правки активного файла.
         */
        void preparePlatformModules(openDependents);
        languageFeatures?.notifyImportContextChanged(openDependents);
    }
}

/**
 * Готовит состав прикладных модулей, видимых перечисленным файлам.
 *
 * Порядок здесь существенный, и раньше он был неверным. Список видимых модулей
 * считается ПОСЛЕ загрузки индекса каталога: пока индекс не прочитан,
 * knowsModule не знает ни одного имени, и список выходит пустым. Получалось, что
 * первое событие загружало только индекс, а состав модулей — лишь второе, то
 * есть символы `Import CommonInter` не разрешались до следующей правки файла.
 *
 * После загрузки — обновление Problems и подсветки: обе считались, когда состава
 * ещё не было, и сами о его появлении не узнают.
 */
async function preparePlatformModules(uris: readonly string[]): Promise<void> {
    await platformModules.ensureIndexLoaded();

    const before = platformModules.revision;
    await Promise.all(uris.map(uri =>
        platformModules.ensureModules(
            scopeResolver.visiblePlatformModules(uri)
        )
    ));

    /* Ничего не изменилось — перепроверять и перекрашивать нечего. */
    if (platformModules.revision === before) {
        return;
    }

    for (const uri of uris) {
        if (documents.get(uri)) {
            /* Состав прикладного модуля меняет ответ обеих фаз. */
            diagnosticsCoordinator.scheduleLocal(uri, 0);
            diagnosticsCoordinator.scheduleWorkspace(uri, 0);
        }
    }
    languageFeatures?.notifyImportContextChanged(uris);
}

connection.onShutdown(async () => {
    languageFeatures?.dispose();
    cancelRslGitSnapshots();

    /*
     * Постоянные кэши записываются до остановки worker'а.
     *
     * Обычная запись отложена на паузу простоя, и при закрытии редактора сразу
     * после индексации она не успевала произойти: следующий запуск заново
     * сканировал всё, что уже было посчитано. Ошибка записи не должна помешать
     * остановке, поэтому обе операции завершаются независимо.
     */
    const saved = await Promise.allSettled([
        referenceIndex.flush(),
        referenceShards.flush(),
        catalogStore.flush(),
        referenceGraph.dispose()
    ]);

    for (const result of saved) {
        if (result.status === "rejected") {
            logMessage(
                `Кэш не сохранён при остановке: ${String(result.reason)}`
            );
        }
    }

    /* Кэш compact-модулей пишет сам worker: файлом владеет он. */
    await compactModules.dispose();
    indexStorage.release();
});

documents.listen(connectionWithChangeLog(
    connection,
    documents,
    documentChangeLog
));
connection.listen();

/**
 * Каталог файла, открытого вне проекта; пусто для файла проекта.
 *
 * У такого файла соседи по каталогу и есть его библиотека — так же
 * разрешает имена платформа, — и разумнее спросить их раньше настроенных
 * библиотек. Файл проекта своего корня не добавляет: состав проекта уже
 * обойдён, и второй путь к тем же файлам только создал бы неоднозначность.
 */
function directoryOutsideWorkspace(uri: string): string | undefined {
    let filePath: string;

    try {
        filePath = uriToPath(uri);
    } catch (_error) {
        return undefined;
    }

    const roots = workspaceDiscovery.rootPaths();

    for (const root of roots) {
        const relative = nodePath.relative(root, filePath);

        if (
            !relative.startsWith("..") &&
            !nodePath.isAbsolute(relative)
        ) {
            return undefined;
        }
    }

    return nodePath.dirname(filePath);
}

/**
 * Прогрев указателей библиотек — вне пути запроса.
 *
 * Первый Import иначе платит за обход имён: на поставке из 9457 файлов это
 * 41-57 мс синхронной паузы, а на сетевом диске больше. Прогрев читает
 * только оглавления, идёт после обхода состава проекта и уступает ему
 * очередь: старт он не задерживает, потому что и сам запускается уже после
 * него.
 */
let prewarmTimer: ReturnType<typeof setTimeout> | undefined;

function schedulePrewarmLibraries(): void {
    if (prewarmTimer) {
        clearTimeout(prewarmTimer);
    }

    prewarmTimer = setTimeout(() => {
        prewarmTimer = undefined;

        const started = Date.now();

        /*
         * Обход уступает поток сам: ждать его здесь нечем и незачем.
         * Ошибку глотать нельзя — недоступный каталог библиотеки стоит
         * увидеть в журнале, а не по отсутствию подсказок.
         */
        void workspaceIndex.prewarmLibraries().then(scanned => {
            if (scanned > 0) {
                logMessage(
                    "Библиотеки прогреты: каталогов " + scanned + ", " +
                    (Date.now() - started) + " мс"
                );
            }
        }).catch(error => logMessage(
            "Прогрев библиотек не удался: " + errorDetails(error)
        ));
    }, 1500);
}
