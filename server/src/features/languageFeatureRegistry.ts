/*
 * Подключение обработчиков LSP: подсказка, F2, ссылки, форматирование.
 *
 * Сами обработчики живут в features; здесь их создают, дают им общие службы и
 * связывают с соединением.
 */

import type { IIndexedModule } from "../workspaceIndex";
import type {
    CancellationToken,
    Definition,
    Hover,
    TextDocumentPositionParams
} from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";

import { RslCompletionProvider } from "./completion/completionProvider";
import {
    rslDocumentUnitsOf
} from "../analysis/documentUnits";
import { positionAtOffset } from "../core/documentPosition";
import {
    createRslInteractiveHandlers,
    type IRslInteractiveHandlers
} from "./interactiveHandlers";
import {
    createRslSymbolUsageHandlers,
    type IRslSymbolUsageHandlers
} from "./navigation/symbolUsageHandlers";
import { buildRslCodeLenses } from "./codeLensProvider";
import { RslImporterNames } from "../analysis/imports/importerNames";
import { RslProjectLinks } from "../analysis/projectLinks";
import { uriKey } from "../core/identity/uriKey";
import { ReferenceIndex } from "../analysis/referenceIndex";
import {
    dropFastCompletionIndex
} from "../analysis/fastCompletionIndex";
import {
    RslCallHierarchyProvider
} from "./navigation/callHierarchyProvider";
import { findRslWorkspaceSymbols } from "./navigation/workspaceSymbolProvider";
import { PresentationFeatureRegistry } from "./presentationFeatureRegistry";
import {
    RslEditorConfigService
} from "../services/editorConfigService";
import { SemanticTokensFeatureRegistry } from "./semanticTokensFeatureRegistry";
import { registerRslBlockNavigation } from "./navigation/blockNavigationFeature";
import { RslCodeActionFeature } from "./codeActions/codeActionFeature";
import { registerRslHierarchy } from "./navigation/hierarchyFeature";
import { RslInlayHintFeature } from "./inlayHintFeature";
import type {
    IRslLanguageFeatureEnvironment
} from "./languageFeatureEnvironment";
import { registerRslQuality } from "./qualityFeature";

/** Регистрирует LSP provider-ы и владеет их versioned-кэшами. */
export class RslLanguageFeatureRegistry {
    private registered = false;
    private referenceIndex: ReferenceIndex;

    /** Сколько документов держит кэш подсветки: для отчёта о памяти. */
    get semanticTokenCacheSize(): number {
        return this.semanticTokensFeatures.cachedDocumentCount;
    }
    private callHierarchyProvider: RslCallHierarchyProvider;
    private completionProvider: RslCompletionProvider;
    /**
     * Переход, переход к типу, Hover и подсказка параметров.
     *
     * Живут отдельно: у них общее правило «кто отвечает — индекс версии или
     * модель», и держать его рядом с регистрацией всех остальных запросов
     * значило повторять это правило в каждом обработчике по-своему.
     */
    private interactive: IRslInteractiveHandlers;
    /**
     * Подсветка вхождений, поиск ссылок и переименование.
     *
     * Живут вместе: всем трём нужна модель ровно той версии, для которой
     * пришёл запрос, и ответ по отставшей модели у всех трёх не «немного
     * устаревший», а прямо неверный.
     */
    private usages: IRslSymbolUsageHandlers;
    /*
     * .editorconfig проекта: читается по требованию и запоминается по каталогу.
     */
    private readonly editorConfig = new RslEditorConfigService();
    private presentationFeatures: PresentationFeatureRegistry;
    private semanticTokensFeatures: SemanticTokensFeatureRegistry;
    private readonly codeActions: RslCodeActionFeature;
    private readonly inlayHints: RslInlayHintFeature;
    constructor(private environment: IRslLanguageFeatureEnvironment) {
        this.referenceIndex = environment.referenceIndex || new ReferenceIndex();
        this.codeActions = new RslCodeActionFeature(environment);
        this.inlayHints = new RslInlayHintFeature(environment);
        this.callHierarchyProvider = new RslCallHierarchyProvider({
            index: environment.index,
            resolver: environment.resolver,
            referenceIndex: this.referenceIndex,
            referenceShards: environment.referenceShards
        });
        this.usages = createRslSymbolUsageHandlers({
            documents: environment.documents,
            index: environment.index,
            resolver: environment.resolver,
            referenceIndex: this.referenceIndex,
            referenceShards: environment.referenceShards,
            ensureDocumentParsed: (document, mode) =>
                environment.ensureDocumentParsed(document, mode),
            noteInteractiveActivity: () =>
                environment.noteInteractiveActivity?.(),
            warn: message =>
                void environment.connection.window.showWarningMessage(message)
        });
        this.interactive = createRslInteractiveHandlers({
            documents: environment.documents,
            index: environment.index,
            resolver: environment.resolver,
            definitionProvider: environment.definitionProvider,
            getFastDocumentSnapshot: document =>
                environment.getFastDocumentSnapshot(document),
            getCurrentModule: document => this.getRequestModule(document),
            ensureDocumentParsed: (document, mode) =>
                environment.ensureDocumentParsed(document, mode),
            ensureImportedSymbol: environment.ensureImportedSymbol
                ? (fromUri, symbolName) =>
                    environment.ensureImportedSymbol!(fromUri, symbolName)
                : undefined,
            resolveModuleFile: environment.resolveModuleFile
                ? name => environment.resolveModuleFile!(name)
                : undefined,
            canOpenLibraryPages: () =>
                environment.canOpenLibraryPages?.() === true,
            noteInteractiveActivity: () =>
                environment.noteInteractiveActivity?.(),
            performance: environment.performance
        });
        this.completionProvider = new RslCompletionProvider(
            environment,
            document => this.getRequestModule(document)
        );
        this.presentationFeatures = new PresentationFeatureRegistry({
            ...environment,
            getBlockStartLines: document => this.blockStartLines(document),
            getFormatSettings: uri => environment.getSettings(uri).format,
            /*
             * Отступ проекта читается один раз на каталог и живёт до смены
             * настроек: форматирование не должно ходить в файловую систему на
             * каждое нажатие «переформатировать».
             */
            getProjectIndentStyle: uri => this.editorConfig.resolve(uri)
        });
        this.semanticTokensFeatures = new SemanticTokensFeatureRegistry({
            ...environment,
            /* Базовая подсветка берёт токены из быстрого снимка. */
            getFastLexTokens: document =>
                environment.getFastDocumentSnapshot(document).lex.tokens
        });
    }

    register(): void {
        if (this.registered) {
            return;
        }

        this.registered = true;
        this.presentationFeatures.register();
        this.semanticTokensFeatures.register();
        const {
            connection,
            documents,
            index
        } = this.environment;
        this.completionProvider.register(connection);

        connection.onSignatureHelp((params, cancellationToken) =>
            this.interactive.signatureHelp(params, cancellationToken));

        connection.onHover((
            params: TextDocumentPositionParams,
            cancellationToken: CancellationToken
        ): Promise<Hover | null> =>
            this.interactive.hover(params, cancellationToken));

        /*
         * Переход к типу: от переменной к её классу.
         *
         * Отдельный запрос LSP, и отвечает он по тому же быстрому контексту:
         * тип уже посчитан индексом версии, а класс ищется там же, где его
         * ищут подсказки.
         */
        connection.onTypeDefinition?.((
            params: TextDocumentPositionParams,
            cancellationToken: CancellationToken
        ): Promise<Definition | null> =>
            this.interactive.typeDefinition(params, cancellationToken));

        connection.onDocumentHighlight((params, cancellationToken) =>
            this.usages.documentHighlight(params, cancellationToken));

        connection.onDefinition((
            params: TextDocumentPositionParams,
            cancellationToken: CancellationToken
        ): Promise<Definition | null> =>
            this.interactive.definition(params, cancellationToken));

        connection.onReferences((params, cancellationToken) =>
            this.usages.references(params, cancellationToken));

        connection.onPrepareRename?.((params, cancellationToken) =>
            this.usages.prepareRename(params, cancellationToken));

        connection.onRenameRequest?.((params, cancellationToken) =>
            this.usages.rename(params, cancellationToken));

        /*
         * Строка над объявлением: по проекту, если граф ссылок готов.
         * Открытые файлы отвечают сами за себя: см. codeLensProvider.
         */
        connection.onCodeLens?.(params => {
            if (!this.environment.getSettings(params.textDocument.uri)
                .codeLens?.references) {
                return [];
            }

            const document = documents.get(params.textDocument.uri);
            const module = document
                ? index.getCurrentModule(
                    params.textDocument.uri,
                    document.version
                )
                : undefined;

            return module
                ? buildRslCodeLenses(module, this.settledLinks())
                : [];
        });

        this.codeActions.register();
        this.inlayHints.register();
        registerRslHierarchy(this.environment, this.callHierarchyProvider);
        registerRslBlockNavigation(this.environment);
        registerRslQuality(this.environment);

        connection.onWorkspaceSymbol((params, cancellationToken) => {
            this.environment.noteInteractiveActivity?.();
            if (cancellationToken.isCancellationRequested) {
                return [];
            }
            return findRslWorkspaceSymbols(index, params.query);
        });

    }

    /**
     * .editorconfig изменился: прочитанное больше не годится.
     *
     * Сбрасывается весь разбор, а не запись одного каталога: секции
     * влияют на вложенные каталоги, и вычислить задетых дешевле нельзя.
     */
    invalidateEditorConfig(): void {
        this.editorConfig.clear();
    }

    invalidate(uri: string): void {
        /*
         * Подсветке сбрасывать нечего: её кэш сам себя признаёт
         * устаревшим по объявленным зависимостям.
         */
        this.presentationFeatures.invalidate(uri);
        /* Текст изменился: индекс и сеансы этой версии больше не нужны. */
        dropFastCompletionIndex(uri);
        this.completionProvider.forget(uri);
    }

    forget(uri: string): void {
        this.presentationFeatures.forget(uri);
        this.semanticTokensFeatures.forget(uri);
        dropFastCompletionIndex(uri);
        this.completionProvider.forget(uri);
    }

    /**
     * Загрузился внешний модуль, от которого зависят перечисленные открытые
     * файлы: их подсветка могла измениться, хотя сами документы не менялись.
     */
    notifyImportContextChanged(uris: readonly string[]): void {
        this.semanticTokensFeatures.notifyImportContextChanged(uris);
    }

    /**
     * Модель файла готова: подсветке, отданной без неё, нужен перезапрос.
     */
    notifyParsed(uri: string): void {
        this.semanticTokensFeatures.notifyParsed(uri);
        this.inlayHints.notifyParsed(uri);
        /*
         * Модель готова, и дальше отвечает она. Прежде индекс освобождался
         * только при следующем Completion — то есть у файла, в который больше
         * не заходят, он оставался в памяти до вытеснения по счётчику.
         *
         * Сеанс Completion при этом НЕ выбрасывается: текст не изменился, а
         * значит и список, который пользователь сейчас читает, обязан остаться
         * тем же. Иначе список менялся сам собой ровно в тот момент, когда
         * достроилась модель.
         */
        dropFastCompletionIndex(uri);
    }

    /** Ссылки проекта, если граф отвечает за все закрытые файлы. */
    private settledLinks(): RslProjectLinks | undefined {
        const graph = this.environment.referenceShards?.graph;
        const { index, resolver } = this.environment;
        const open = new Set(index.getOpenModules()
            .map(module => uriKey(module.uri) as string));

        return graph?.isSettled(key => open.has(key)) &&
            graph.missing(index.getWorkspaceFileUris())
                .every(uri => open.has(uriKey(uri)))
            ? new RslProjectLinks(graph, index, new RslImporterNames(
                index, resolver.platformModuleCatalog
            ))
            : undefined;
    }

    dispose(): void {
        this.semanticTokensFeatures.dispose();
        this.inlayHints.dispose();
    }

    /**
     * Модуль ровно той версии, к которой относится запрос.
     *
     * Completion/Hover/Signature Help ждут полный parse не дольше
     * INTERACTIVE_PARSE_BUDGET_MS, поэтому в индексе может лежать модель
     * предыдущей версии документа. Отвечать по ней нельзя: offset позиции
     * вычисляется по текущему тексту, а token stream и symbolTree — по
     * прежнему. После вставки текста перед символом такая смесь даёт не
     * "чуть устаревший", а прямо неверный результат — найден чужой токен
     * либо не найдено ничего.
     */
    private getRequestModule(
        document: TextDocument
    ): IIndexedModule | undefined {
        return this.environment.index.getCurrentModule(
            document.uri,
            document.version
        );
    }

    /**
     * Строки верхнеуровневых блоков документа.
     *
     * Берутся у того же разбиения на единицы, которым пользуется
     * инкрементальная диагностика: оно построено по дереву символов, проверено
     * на репозитории и не принимает за объявление текст внутри SQL-блока.
     * Пока модель этой версии не готова, границ нет — и форматирование
     * выделения считает документ целиком.
     */
    private blockStartLines(
        document: TextDocument
    ): readonly number[] | undefined {
        const module = this.getRequestModule(document);

        if (!module) {
            return undefined;
        }

        const lineStarts = module.lex.lineStarts;
        const lines = new Set<number>();

        for (const unit of rslDocumentUnitsOf(module)) {
            if (unit.kind !== "macro" && unit.kind !== "class") {
                continue;
            }

            lines.add(positionAtOffset(lineStarts, unit.start).line);
        }

        return [...lines].sort((left, right) => left - right);
    }

}

/*
 * Completion/Hover/Signature Help чувствительны к задержке сильнее, чем к
 * полноте ответа. Если полный parse не успевает за это время (большой файл,
 * очередь валидаций), обработчик не ждёт дальше, а возвращает пустой
 * результат: сам parse не отменяется, и следующий запрос увидит свежую
 * модель. Отвечать по модели предыдущей версии нельзя — см.
 * getRequestModule().
 */
/*
 * Бюджета ожидания у Completion больше нет.
 *
 * Он был не жёстким: пока идёт синхронная фаза разбора, управление к таймеру не
 * возвращается, и «25 мс» на загруженной машине превращались в сколько угодно.
 * Теперь готовая модель используется, а неготовая не ожидается вовсе — ответ
 * приблизительный и помечен isIncomplete.
 */
