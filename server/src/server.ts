import {
    CodeActionKind,
    FileChangeType,
    InitializeParams,
    ProposedFeatures,
    TextDocumentSyncKind,
    createConnection,
    TextDocuments
} from "vscode-languageserver/node";

import * as fs from "fs";
import * as nodePath from "path";
import { fileURLToPath } from "url";

import { TextDocument } from "vscode-languageserver-textdocument";

import {
    buildRslDependencyLevel,
    findRslDependencyPath,
    findRslImportRange,
    type IRslDependencyRequest
} from "./features/dependencyTree";
import {
    runRslStructuralSearch,
    type IRslStructuralSearchEnvironment,
    type IRslStructuralSearchRequest
} from "./features/structuralSearchService";
import {
    applyRslStructuralReplace,
    prepareRslStructuralReplace,
    RslStructuralReplaceSession,
    type IRslStructuralReplaceRequest
} from "./features/structuralReplace";
import { decodeRslSource, decodeRslSourceText } from "./core/textDecoding";
import { resolveExtensionFile } from "./paths";
import {
    readRslProjectSettings,
    RSL_PROJECT_SETTINGS_FILE
} from "./core/projectSettingsFile";
import { readEditorLibraryPaths } from "./core/editorSettingsFile";
import {
    normalizeRslProjectRoot,
    readRslGitHead,
    readRslIndexManifest,
    resolveRslIndexDirectory,
    RSL_INDEX_FILES,
    RslIndexWriterLock,
    setRslIndexWritable,
    writeRslIndexManifest
} from "./core/indexDirectory";
import {
    cancelRslGitSnapshots,
    readRslGitSnapshot
} from "./indexing/gitSnapshot";
import { RslCompactFactsSink } from "./analysis/compactFactsSink";
import { buildRslModuleStub } from "./features/stubGenerator";
import { RslTypeEngine } from "./analysis/typeEngine";
import {
    buildRslInspectorReport,
    type IRslInspectorRequest
} from "./features/inspectorReports";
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
import { RslDefinitionProvider } from "./features/definitionProvider";
import {
    buildRslFileRenameEdit
} from "./features/fileRenameProvider";
import { DEFAULT_DIAGNOSTIC_SETTINGS } from "./diagnostics";
import {
    UnknownVariableAudit
} from "./diagnostics/unknownVariableAudit";
import { RslLanguageFeatureRegistry } from "./features/languageFeatureRegistry";
import { RSL_IMPORT_ACTION_KINDS } from "./features/importSourceActions";
import { RslCatalogRestore } from "./indexing/catalogRestore";
import {
    GO_TO_BLOCK_END_COMMAND,
    GO_TO_BLOCK_START_COMMAND
} from "./features/blockNavigation";
import { RslScopeResolver } from "./scopeResolver";
import {
    PlatformModuleCatalog
} from "./builtins/platformModuleCatalog";
import { IRslSettings } from "./interfaces";
import { RSL_SEMANTIC_TOKENS_LEGEND } from "./semanticTokens";
import { RslSettingsService } from "./services/settingsService";
import { IIndexedModule, WorkspaceIndex } from "./workspaceIndex";
import { WorkspaceModuleLoader } from "./indexing/workspaceModuleLoader";
import {
    RslCatalogWarmupService
} from "./indexing/catalogWarmupService";
import {
    CompactModuleWorkerService
} from "./indexing/compactModuleWorkerService";
import { WorkspaceModuleResolver } from "./indexing/workspaceModuleResolver";
import { WorkspaceFileDiscoveryService } from "./indexing/workspaceFileDiscoveryService";
import {
    shouldHandleWatchedFileChange
} from "./indexing/watchedFileRouting";
import { ReferenceIndex } from "./analysis/referenceIndex";
import {
    RslReferenceShardStore
} from "./analysis/referenceShards";
import { RslCatalogStore } from "./indexing/catalogStore";
import { RslReferenceGraphService } from "./analysis/referenceGraphService";
import {
    collectRslServerStatus,
    formatRslServerStatus
} from "./features/serverStatus";
import {
    PerformanceLogger,
    type IPerformanceFields
} from "./performanceLogger";

import { errorDetails } from "./core/errorText";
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
            editorClient ? content : textFromDiskIfMangled(uri, content)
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
                textFromDiskIfMangled(document.uri, last.text)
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
/*
 * Слой типов для отчётов инспекторов.
 *
 * Он ленивый и ничего не считает, пока не спросят: держать его рядом с
 * резолвером дешевле, чем заводить на каждый запрос.
 */
const inspectorTypes = new RslTypeEngine(workspaceIndex, scopeResolver);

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
/* То же значение шлёт client/src/extension.ts в initializationOptions.client. */
const RSL_EDITOR_CLIENT = "vscode-rsl-plus";
let activeDocumentUri: string | undefined;
let lastReportedModuleCount = -1;
let moduleCountTimer: NodeJS.Timeout | undefined;

interface IActiveDocumentState {
    uri?: string | null;
    settings?: IRslSettings;
    clientAtMs?: number;
}

interface IClientPerformanceEvent extends IPerformanceFields {
    event?: string;
    clientAtMs?: number;
}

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
            updateIndexManifest(true);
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

/**
 * Возвращает в каталог состав проекта, сохранённый прошлым запуском.
 *
 * Записи о файлах, которых в проекте больше нет, отбрасываются: показать в
 * Ctrl+T символы удалённого файла хуже, чем не показать ничего.
 *
 * Перенос идёт порциями с уступкой потоку. Одним куском он занимал поток на
 * 52–94 мс при 98 640 символах — это дольше установленного бюджета
 * отзывчивости в 25 мс, и приходится это ровно на запуск, когда пользователь
 * уже набирает текст.
 */
async function restoreCatalog(uris: readonly string[]): Promise<void> {
    let restored = 0;

    try {
        /*
         * Состав идёт из хранилища по одной записи и в памяти не копится:
         * второй экземпляр состава проекта стоил около 16 МиБ.
         */
        const restore = new RslCatalogRestore(workspaceIndex.catalog, {
            isOpen: uri => workspaceIndex.getModule(uri)?.isOpen === true
        });

        await catalogStore.load(uris, record => restore.add(record));
        restored = restore.count;
    } catch (error) {
        logMessage("Сохранённый каталог не прочитан: " + String(error));

        return;
    }

    if (restored > 0) {
        logMessage(
            "Каталог проекта восстановлен из сохранённого: файлов " + restored
        );
        scheduleWorkspaceRefreshForOpenDocuments();
    }
}

/**
 * Сверка восстановленного состава через git: см. catalogStore.confirmByGit.
 * Обход начинается после неё и читает только то, что git не подтвердил.
 */
async function confirmCatalogByGit(): Promise<void> {
    try {
        const confirmed = await catalogStore.confirmByGit();

        if (confirmed > 0) {
            logMessage("Сверено через git без чтения: файлов " + confirmed);
        }
    } catch (error) {
        logMessage("Сверка через git не удалась: " + errorDetails(error));
    }
}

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
        /*
         * Сначала сохранённый состав, потом обход. Порядок важен: иначе обход
         * начнёт читать файлы, состав которых уже известен.
         */
        const graphLoaded = referenceGraph.start(uris);

        void restoreCatalog(uris)
            .then(() => {
                /*
                 * Файлам без сохранённой записи git ничего не скажет, и ждать
                 * его ради них незачем: на занятой машине он отвечал 28 с, и
                 * всё это время их имён не было в Ctrl+T.
                 */
                catalogWarmup.add(uris.filter(uri => !catalogStore.has(uri)));

                return confirmCatalogByGit();
            })
            .then(() => graphLoaded)
            .finally(() => {
                referenceGraph.confirm();
                catalogWarmup.add(uris);

                /* Читать нечего — окончания обхода не будет. */
                if (catalogWarmup.progress.complete) {
                    referenceGraph.settle();
                }
            });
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
    (value: IActiveDocumentState | string | null | undefined) => {
        let state: IActiveDocumentState;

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
function activateDocument(state: IActiveDocumentState): void {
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

/* Версия расширения: для manifest.json индекса. */
const RSL_PLUS_VERSION = readPluginVersion();

function readPluginVersion(): string {
    try {
        return String(JSON.parse(fs.readFileSync(
            resolveExtensionFile("package.json"),
            "utf8"
        )).version || "");
    } catch (_error) {
        return "";
    }
}

/** Каталог индекса этого запуска: см. configureIndexStorage. */
let indexStorage: {
    directory: string;
    root: string;
    lock: RslIndexWriterLock;
    writable: boolean;
} | undefined;

/**
 * Где хранить индекс проекта и можно ли туда писать.
 *
 * Каталог вычисляет сервер, одинаково для любого клиента: см.
 * core/indexDirectory. Явные пути отдельных хранилищ из прежних версий
 * клиента ещё принимаются — если каталог не задан, а они заданы.
 *
 * Пишет один процесс: второй сервер над тем же проектом (VS Code и
 * Claude Code одновременно) читает сохранённое, но не пишет.
 */
function configureIndexStorage(
    params: InitializeParams,
    options: {
        referenceIndexCachePath?: string;
        referenceShardsPath?: string;
        catalogStorePath?: string;
        compactModuleCachePath?: string;
        indexDirectory?: string;
    } | undefined
): {
    referenceIndex?: string;
    referenceShards?: string;
    referenceGraph?: string;
    catalogStore?: string;
    compactModules?: string;
} {
    const root = firstWorkspaceRoot(params);
    const legacy = !options?.indexDirectory && (
        options?.catalogStorePath || options?.compactModuleCachePath
    );

    if (legacy || !root) {
        return {
            referenceIndex: options?.referenceIndexCachePath,
            referenceShards: options?.referenceShardsPath,
            catalogStore: options?.catalogStorePath,
            compactModules: options?.compactModuleCachePath
        };
    }

    const directory = resolveRslIndexDirectory(root, options?.indexDirectory);
    const lock = new RslIndexWriterLock(directory);
    let writable = false;

    try {
        writable = lock.acquire();
    } catch (error) {
        logMessage("Каталог индекса недоступен: " + directory + "; " +
            errorDetails(error));

        return {};
    }

    setRslIndexWritable(writable);
    indexStorage = { directory, root, lock, writable };
    logMessage(
        "Каталог индекса: " + directory +
        (writable
            ? ""
            : " (только чтение: пишет процесс " + lock.owner().pid + ")")
    );

    if (writable) {
        becameIndexWriter();
    } else {
        retryIndexWriterLock();
    }

    /*
     * Снимок git — сразу, параллельно с обходом каталогов: к моменту, когда
     * сохранённый состав начнут читать, он обычно готов.
     */
    catalogStore.useGitSnapshot(readRslGitSnapshot(root, {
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

    return {
        referenceIndex: nodePath.join(directory, RSL_INDEX_FILES.referenceIndex),
        referenceShards: nodePath.join(directory, RSL_INDEX_FILES.referenceShards),
        referenceGraph: nodePath.join(directory, RSL_INDEX_FILES.referenceGraph),
        catalogStore: nodePath.join(directory, RSL_INDEX_FILES.catalogStore),
        compactModules: nodePath.join(directory, RSL_INDEX_FILES.compactModules)
    };
}

/** Первый корень проекта как путь на диске. */
function firstWorkspaceRoot(params: InitializeParams): string | undefined {
    const uri = params.workspaceFolders?.[0]?.uri || params.rootUri;

    if (uri) {
        try {
            return fileURLToPath(uri);
        } catch (_error) {
            return undefined;
        }
    }

    return params.rootPath || undefined;
}

/** Блокировка наша: записать manifest и снять её при выходе. */
function becameIndexWriter(): void {
    updateIndexManifest(false);
    process.once("exit", () => indexStorage?.lock.release());
}

/** Как часто сервер без блокировки пробует её взять (переменная — для тестов). */
const INDEX_WRITER_RETRY_MS =
    Number(process.env.RSL_PLUS_INDEX_RETRY_MS) || 60_000;

/**
 * Блокировку держит другой процесс. Это бывает не только второй редактор:
 * командная строка и сервер MCP берут её на время запроса, и сервер,
 * запущенный в эту секунду, иначе остался бы без записи на весь сеанс.
 * Поэтому он пробует снова, пока не получится: хранилища спрашивают
 * isRslIndexWritable перед каждой записью и несохранённое допишут сами.
 */
function retryIndexWriterLock(): void {
    const timer = setInterval(() => {
        const storage = indexStorage;

        if (!storage || storage.writable) {
            clearInterval(timer);

            return;
        }

        let acquired = false;

        try {
            acquired = storage.lock.acquire();
        } catch (_error) {
            /* Каталог недоступен сейчас — попробуем позже. */
        }

        if (acquired) {
            clearInterval(timer);
            storage.writable = true;
            setRslIndexWritable(true);
            becameIndexWriter();
            logMessage("Каталог индекса освободился: сервер снова его пишет");
        }
    }, INDEX_WRITER_RETRY_MS);

    timer.unref();
}

/** manifest.json: см. IRslIndexManifest. verified — состав сверен с диском. */
function updateIndexManifest(verified: boolean): void {
    if (!indexStorage?.writable) {
        return;
    }

    const previous = readRslIndexManifest(indexStorage.directory);

    try {
        writeRslIndexManifest(indexStorage.directory, {
            root: normalizeRslProjectRoot(indexStorage.root),
            pluginVersion: RSL_PLUS_VERSION,
            gitHead: readRslGitHead(indexStorage.root),
            verifiedAt: verified
                ? new Date().toISOString()
                : previous?.verifiedAt
        });
    } catch (error) {
        logMessage("manifest.json не записан: " + errorDetails(error));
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

/**
 * Текст с диска вместо присланного клиентом с символами замены.
 *
 * Только если файл на диске не в UTF-8 и в нём столько же строк: иначе
 * клиент прислал правку, которой на диске ещё нет, и она важнее.
 */
function textFromDiskIfMangled(uri: string, text: string): string {
    if (!text.includes("\uFFFD")) {
        return text;
    }

    try {
        const decoded = decodeRslSource(fs.readFileSync(fileURLToPath(uri)));
        const lines = (value: string): number => value.split(/\r\n|\r|\n/u).length;

        if (decoded.encoding !== "utf8" && lines(decoded.text) === lines(text)) {
            logMessage(
                "Клиент прислал " + uri + " как UTF-8, файл в " +
                decoded.encoding.toUpperCase() + ": текст взят с диска"
            );

            return decoded.text;
        }
    } catch (_error) {
        /* Файла на диске нет — сравнивать не с чем. */
    }

    return text;
}

/**
 * Текст пришёл не в той кодировке.
 *
 * Клиент, не знающий о CP866, читает файл как UTF-8, и кириллица
 * приходит знаками замены U+FFFD. Подменить текст сервер не может: позиции
 * клиента считаются в его строке, а она короче — тройка байт CP866 бывает
 * корректной последовательностью UTF-8 и становится одним символом. Поэтому
 * об этом говорится в журнале: имена с кириллицей такой клиент не найдёт.
 */
function reportClientEncoding(uri: string, text: string): void {
    if (text.includes("\uFFFD")) {
        logMessage(
            "Клиент прислал " + uri + " с символами замены, текст с диска " +
            "не подошёл. Имена с кириллицей в нём не найдутся"
        );
    }
}

connection.onNotification(
    "clientPerformance",
    (value: IClientPerformanceEvent | undefined) => {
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

export function getTree(): IIndexedModule[] {
    return workspaceIndex.getModules();
}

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
        {
            referenceIndexCachePath?: string;
            referenceShardsPath?: string;
            catalogStorePath?: string;
            compactModuleCachePath?: string;
            performanceLogFile?: string;
            initialSettings?: IRslSettings;
            activeDocumentUri?: string | null;
            /** "vscode-rsl-plus" — см. editorClient. */
            client?: string;
            /**
             * Каталог индекса: настройка rslPlus.index.directory. Пусто —
             * каталог по умолчанию, см. core/indexDirectory.
             */
            indexDirectory?: string;
        } | undefined;
    editorClient = initializationOptions?.client === RSL_EDITOR_CLIENT;
    const storage = configureIndexStorage(params, initializationOptions);
    referenceIndex.configurePersistence(storage.referenceIndex);
    referenceShards.configurePersistence(storage.referenceShards);
    catalogStore.configurePersistence(storage.catalogStore);
    compactModules.configureCache(storage.compactModules);
    referenceGraph.configure(storage.referenceGraph, indexStorage && {
        contextRoot: indexStorage.root,
        indexDirectory: indexStorage.directory
    });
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

    return {
        capabilities: {
            textDocumentSync: TextDocumentSyncKind.Incremental,
            completionProvider: {
                resolveProvider: true,
                /*
                 * `{` открывает список спецпеременных: имя целиком, вместе со
                 * скобками, — это `{curdate}`, а не `curdate`, поэтому по
                 * первой букве внутри скобок редактор список сам не покажет.
                 */
                triggerCharacters: [".", "\"", "'", "/", "\\", "{"]
            },
            signatureHelpProvider: {
                triggerCharacters: ["(", ","],
                retriggerCharacters: [","]
            },
            hoverProvider: true,
            documentHighlightProvider: true,
            selectionRangeProvider: true,
            definitionProvider: true,
            typeDefinitionProvider: true,
            implementationProvider: true,
            typeHierarchyProvider: true,
            referencesProvider: true,
            renameProvider: { prepareProvider: true },
            workspaceSymbolProvider: true,
            callHierarchyProvider: true,
            executeCommandProvider: {
                commands: [
                    GO_TO_BLOCK_START_COMMAND,
                    GO_TO_BLOCK_END_COMMAND
                ]
            },
            codeLensProvider: { resolveProvider: false },
            codeActionProvider: {
                codeActionKinds: [
                    CodeActionKind.QuickFix,
                    CodeActionKind.Refactor,
                    CodeActionKind.RefactorExtract,
                    CodeActionKind.RefactorInline,
                    CodeActionKind.RefactorRewrite,
                    CodeActionKind.SourceOrganizeImports,
                    RSL_IMPORT_ACTION_KINDS.sort,
                    RSL_IMPORT_ACTION_KINDS.removeUnused,
                    RSL_IMPORT_ACTION_KINDS.removeRedundant,
                    RSL_IMPORT_ACTION_KINDS.addMissing,
                    CodeActionKind.SourceFixAll,
                    `${CodeActionKind.SourceFixAll}.rsl`
                ],
                /*
                 * Правка рефакторинга считается по требованию.
                 *
                 * Редактор спрашивает действия на каждое движение курсора, а
                 * Extract Macro обходит область видимости и собирает текст.
                 */
                resolveProvider: true
            },
            semanticTokensProvider: {
                legend: RSL_SEMANTIC_TOKENS_LEGEND,
                full: { delta: true },
                range: true
            },
            documentSymbolProvider: true,
            /*
             * Переименование macro-файла правит ссылки на него.
             *
             * Фильтр по .mac: остальные файлы проекта к RSL отношения не
             * имеют, и спрашивать про них сервер незачем.
             */
            workspace: {
                fileOperations: {
                    willRename: {
                        filters: [{
                            scheme: "file",
                            pattern: { glob: "**/*.mac" }
                        }]
                    }
                }
            },
            inlayHintProvider: true,
            documentFormattingProvider: true,
            documentRangeFormattingProvider: true,
            foldingRangeProvider: true
        }
    };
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

    connection.onRequest("getMacros", () =>
        workspaceIndex.getWorkspaceFileUris()
    );

    /* Каталог индекса: для команды «RSL: Очистить индекс». */
    connection.onRequest("rsl/indexDirectory", () => ({
        directory: indexStorage?.directory,
        writable: indexStorage?.writable === true,
        owner: indexStorage && !indexStorage.writable
            ? indexStorage.lock.owner().pid
            : undefined
    }));

    /*
     * Что сервер держит в памяти.
     *
     * Общая цифра heap не отвечает ни на вопрос «кто занял», ни на вопрос
     * «почему выросло»: постоянных структур стало много, и каждая молча
     * добавляет к сумме.
     */
    /*
     * Отчёты для разбора работы сервера: только по запросу.
     *
     * После появления интерфейса модуля и слоя типов между текстом и
     * ответом лежат замыкание, ревизии и кэши. Отчёт показывает ровно то
     * состояние, по которому сервер отвечал, и на обычную работу не влияет.
     */
    /*
     * Дерево зависимостей: по одному уровню за раз.
     *
     * Всё дерево проекта не строится намеренно — на 6166 файлах это тысячи
     * узлов, из которых пользователь раскроет пять.
     */
    /*
     * Структурный поиск: только по явной команде.
     *
     * Кандидаты отбирает индекс ссылок, обход идёт порциями и уступает
     * поток между ними, отмена доходит до обхода. Без этих трёх правил одна
     * команда на проекте в шесть тысяч файлов занимает поток на секунды.
     */
    /** Окружение обхода: одно на поиск и на замену. */
    const structuralEnvironment = (): IRslStructuralSearchEnvironment => ({
        index: workspaceIndex,
        referenceIndex,
        yieldToInteractive: () =>
            new Promise<void>(resolve => setImmediate(resolve)),
        documentVersion: uri => documents.get(uri)?.version,
        readSource: async uri => {
            const open = documents.get(uri);

            if (open) {
                return open.getText();
            }

            try {
                return decodeRslSourceText(
                    await fs.promises.readFile(fileURLToPath(uri))
                );
            } catch (_error) {
                return undefined;
            }
        }
    });

    connection.onRequest(
        "rsl/structuralSearch",
        async (request: IRslStructuralSearchRequest, token) =>
            runRslStructuralSearch(
                structuralEnvironment(),
                request,
                () => token.isCancellationRequested
            )
    );

    /*
     * Замена по структуре: подготовка и применение — два запроса.
     *
     * Между ними пользователь читает предпросмотр, и за это время файл
     * могли поправить. Применять старые диапазоны нельзя — они указывают
     * уже не туда, — поэтому применение сверяет содержимое каждого файла
     * заново: у открытого документа по версии, у закрытого по отпечатку.
     *
     * И применение обязано назвать НОМЕР подготовленного. Без номера
     * вторая подготовка, запущенная пока читают первый предпросмотр,
     * подменяла бы то, что применится: см. RslStructuralReplaceSession.
     */
    const replaceSession = new RslStructuralReplaceSession();

    connection.onRequest(
        "rsl/structuralReplace",
        async (request: IRslStructuralReplaceRequest, token) => {
            const answer = await prepareRslStructuralReplace(
                structuralEnvironment(),
                request,
                () => token.isCancellationRequested
            );
            const replaceId = answer.problem || !answer.replacements
                ? undefined
                : replaceSession.remember(answer.sources);

            /* Состояние файлов наружу не отдаётся: оно нужно применению. */
            return { ...answer, sources: undefined, replaceId };
        }
    );

    connection.onRequest(
        "rsl/structuralReplaceApply",
        async (request: { replaceId?: string }, token) => {
            const sources = replaceSession.take(request?.replaceId || "");

            if (!sources) {
                return {
                    files: 0,
                    replacements: 0,
                    staleFiles: [],
                    problem: "Предпросмотр устарел: подготовьте замену заново"
                };
            }

            return applyRslStructuralReplace(
                structuralEnvironment(),
                sources,
                () => token.isCancellationRequested
            );
        }
    );

    /*
     * Заглушка модуля по его внешнему интерфейсу.
     *
     * Источник тот же, что и у отпечатка интерфейса: объявления без тел и
     * без приватного. Другого источника у заглушки быть не должно — иначе
     * они разойдутся.
     */
    connection.onRequest(
        "rsl/generateStub",
        (request: { uri: string }) => {
            const module = workspaceIndex.getModule(request.uri);

            return module
                ? { text: buildRslModuleStub(module) }
                : { error: "Модуль не загружен" };
        }
    );

    connection.onRequest(
        "rsl/dependencies",
        (request: IRslDependencyRequest) => ({
            items: buildRslDependencyLevel(
                {
                    index: workspaceIndex,
                    platformModules
                },
                request
            )
        })
    );

    /*
     * Где написан Import этого модуля.
     *
     * Отвечает общий разбор директив, а не поиск подстроки в тексте: имя
     * модуля запросто встречается в комментарии или в вызове раньше самой
     * директивы.
     */
    connection.onRequest(
        "rsl/importRange",
        (request: { uri: string; name: string; targetUri?: string }) => ({
            range: findRslImportRange(
                { index: workspaceIndex },
                request.uri,
                request.name,
                request.targetUri
            )
        })
    );

    connection.onRequest(
        "rsl/dependencyPath",
        (request: { fromUri: string; toUri: string }) => ({
            path: findRslDependencyPath(
                workspaceIndex,
                request.fromUri,
                request.toUri
            )
        })
    );

    connection.onRequest(
        "rsl/inspect",
        (request: IRslInspectorRequest) => {
            try {
                return {
                    report: buildRslInspectorReport(
                        {
                            index: workspaceIndex,
                            resolver: scopeResolver,
                            types: inspectorTypes
                        },
                        request
                    )
                };
            } catch (error) {
                return { report: "Отчёт не построен: " + String(error) };
            }
        }
    );

    connection.onRequest("rsl/serverStatus", () => {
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
        reportClientEncoding(event.document.uri, event.document.getText());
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
     * при обычном наборе текста продолжала читать файлы.
     */
    catalogWarmup.suspend();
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
    /* Всё записано — каталог свободен для следующего процесса. */
    indexStorage?.lock.release();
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
        filePath = fileURLToPath(uri);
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
