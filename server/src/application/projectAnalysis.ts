import { CompletionItemKind } from "vscode-languageserver";
import type { Location } from "vscode-languageserver";
import {
    absolutePath,
    canonicalPath,
    pathToUri,
    uriToPath
} from "../core/identity/filePath";
import type { RslLibraryModuleIndex } from "../indexing/libraryModuleIndex";
import type { IRslCatalogRecord } from "../indexing/catalogStore";
import { findRslReferencesInWorkspace } from "../analysis/references";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import type { RslReferenceShardStore } from "../analysis/referenceShards";
import * as fs from "fs";
import { collectRslMacFiles } from "../config/projectFiles";
import { relativeRslPath } from "../core/rslFiles";

import type { Diagnostic } from "vscode-languageserver";

import { rangeInModule } from "../core/documentPosition";
import { uriKey } from "../core/identity/uriKey";
import { decodeRslSourceText, isRslBinaryText } from "../core/textDecoding";
import { isRslKeyword } from "../language/rslLanguageReference";
import {
    cachedSignificantTokens,
    isAfterDot,
    normalizeReferenceIdentifier
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import { collectRslCallSites, countCallArguments } from "../analysis/callSiteFacts";
import { rslStringCallLink } from "../analysis/callSiteResolution";
import {
    isRslImporterNamePlace,
    RslImporterNames
} from "../analysis/imports/importerNames";
import { RslProjectLinks } from "../analysis/projectLinks";
import {
    packRslGraphPlace,
    RSL_IN_WITH,
    RSL_UNSEEN,
    type IRslGraphLinks,
    type RslReferenceGraph
} from "../analysis/referenceGraph";
import { extractCompactDeclarations } from "../analysis/declarationExtractor";
import { compareRslDiagnostics } from "../diagnostics";
import { RslDiagnosticEngine } from "../diagnostics/diagnosticEngine";
import type { IRslDiagnosticSettings } from "../interfaces";
import type { ModuleResolution } from "../indexing/indexTypes";
import { pickDeterministicCandidate } from "../indexing/moduleNames";
import { RslScopeResolver } from "../scopeResolver";
import {
    WorkspaceIndex,
    type IIndexedModule,
    type RslImportSource
} from "../workspaceIndex";
import { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";

/**
 * Анализ выбранных файлов в контексте проекта.
 *
 * Одно ядро на редактор и на командную строку. Редактор держит его открытым и
 * докладывает в него правки, командная строка создаёт на один запуск — но путь
 * от текста до диагностики у них один и тот же, иначе CLI отвечал бы не то,
 * что показывает редактор, и сверить их было бы нечем.
 *
 * Проверяются только те файлы, о которых попросили. Остальной проект — это
 * контекст: по нему разрешаются имена модулей и подгружаются зависимости, но
 * ни разбирать несвязанные файлы, ни публиковать их ошибки ядро не станет.
 */

/** Предел расчёта: у самого шумного файла проекта сообщений 2,4 тысячи. */
const ALL_PROBLEMS = 20_000;

/** Почему контекст файла неполон. */
export interface IRslContextIssue {
    /** `unresolved-import` или `ambiguous-import`. */
    code: string;
    /** Имя модуля, из-за которого контекст неполон. */
    module: string;
}

export interface IRslAnalyzedFile {
    /** Путь относительно корня контекста, всегда через прямую косую черту. */
    file: string;
    uri: string;
    /** Полон ли контекст: неполный делает часть выводов недостоверными. */
    status: "complete" | "incomplete";
    issues: IRslContextIssue[];
    diagnostics: Diagnostic[];
    /** Сколько сообщений не вошло из-за maxProblems в настройках проекта. */
    omitted: number;
}

export interface IRslProjectAnalysisOptions {
    /** Корень проекта: по нему разрешаются Import и считаются пути. */
    contextRoot: string;
    settings?: IRslDiagnosticSettings;
    /**
     * Библиотеки модулей вне проекта, в порядке поиска: см.
     * WorkspaceIndex.setLibraryPaths. Так же, как настройка
     * rslPlus.imports.libraryPaths в редакторе.
     */
    libraryPaths?: readonly string[];
    /** Файлы проекта; без списка — все .mac под корнем. */
    files?: readonly string[];
    log?(message: string): void;
    isCancelled?(): boolean;
    /** Import файлов проекта: см. WorkspaceIndex.setImportSource. */
    importSource?(files: readonly string[]): ReturnType<RslImportSource>;
    /** Указатель, уже обошедший эти библиотеки: второй обход не нужен. */
    scannedLibraries?: RslLibraryModuleIndex;
    /** Состав зависимости, если он уже в памяти; нет — файл читается. */
    recordOf?(file: string): IRslCatalogRecord | undefined;
}

/** Не удалось прочитать явно запрошенный файл. */
export class RslUnreadableFileError extends Error {
    constructor(public readonly file: string, public readonly reason: string) {
        super("Не удалось прочитать " + file + ": " + reason);
        this.name = "RslUnreadableFileError";
    }
}

export class RslProjectAnalysis {
    /*
     * Без пределов на число модулей. В редакторе они берегут память на всю
     * сессию, а здесь вытесненный модуль — это потерянные ссылки: в проекте
     * на 5830 файлов пределу в 4000 доставалась треть, и имена из неё
     * молча становились неизвестными.
     */
    readonly index = new WorkspaceIndex({
        maxExternalModules: Number.MAX_SAFE_INTEGER,
        maxExternalBytes: Number.MAX_SAFE_INTEGER
    });
    private readonly engine = new RslDiagnosticEngine();
    readonly resolver: RslScopeResolver;
    private readonly contextRoot: string;
    /** Файлы проекта: только имена, без содержимого. */
    private projectFiles: string[] = [];
    /** Уже загруженные зависимости: общая для нескольких файлов грузится раз. */
    private readonly loaded = new Set<string>();
    private openVersion = 0;

    /*
     * Каталог прикладных модулей платформы — тот же, что у редактора.
     * Без него `Import CommonInter` был «неразрешённым Import», и почти
     * каждый файл рабочего проекта проверялся с неполным контекстом.
     */
    private readonly platformModules: PlatformModuleCatalog;

    constructor(private readonly options: IRslProjectAnalysisOptions) {
        this.contextRoot = canonicalPath(options.contextRoot);
        this.platformModules = new PlatformModuleCatalog({
            log: message => options.log?.(message)
        });
        this.resolver = new RslScopeResolver(
            this.index,
            undefined,
            this.platformModules
        );
        this.index.setLibraryPaths(
            options.libraryPaths || [], options.scannedLibraries
        );

        if (options.importSource) {
            this.index.setImportSource(
                () => options.importSource?.(this.projectFiles)
            );
        }
    }

    /** Сколько зависимостей загружено: для отчёта о работе. */
    get loadedDependencies(): number {
        return this.loaded.size;
    }

    /** Сколько файлов нашлось в контексте. */
    get projectFileCount(): number {
        return this.projectFiles.length;
    }

    /**
     * Составляет список файлов проекта.
     *
     * Читается только перечень имён: он нужен, чтобы разрешать Import. Ни один
     * файл при этом не открывается — содержимое читается только у тех, кого
     * попросили проверить, и у их зависимостей.
     */
    prepare(): void {
        this.projectFiles = this.options.files
            ? this.options.files.map(file => absolutePath(file))
            : collectRslMacFiles(this.contextRoot);
        this.index.registerWorkspaceFiles(
            this.projectFiles.map(file => pathToUri(file))
        );
        /* Индекс каталога: по нему видно, какие Import — модули платформы. */
        this.platformModules.ensureModulesSync([]);
    }

    /**
     * Проверяет заданные файлы.
     *
     * Порядок ответа не зависит от порядка запроса: файлы упорядочены по
     * нормализованному пути, диагностики — по положению.
     */
    analyze(
        files: readonly string[],
        /**
         * Текст вместо файла на диске: прежняя версия из git — чтобы
         * сравнить её проблемы с нынешними. Ключ — абсолютный путь.
         */
        sources?: ReadonlyMap<string, string>
    ): IRslAnalyzedFile[] {
        const requested = this.requested(files);
        const result: IRslAnalyzedFile[] = [];

        /*
         * Сначала открываются все запрошенные файлы, потом грузятся
         * зависимости. Иначе файл, импортирующий другой запрошенный, увидел бы
         * его компактную сводку вместо подробной модели.
         */
        for (const [, absolute] of requested) {
            this.openRequested(absolute, sources?.get(absolute));
        }

        for (const [, absolute] of requested) {
            const uri = pathToUri(absolute);

            this.loadDependencies(uri);
            this.platformModules.ensureModulesSync(
                this.resolver.visiblePlatformModules(uri)
            );
        }

        for (const [file, absolute] of requested) {
            if (this.options.isCancelled?.()) {
                break;
            }

            result.push(this.diagnose(file, absolute));
        }

        return result;
    }

    /**
     * То же для списка любой длины: память занята одним файлом, а не всеми.
     *
     * Ответ отдаётся до того, как модель файла закрыта: кому нужен module(),
     * берёт его внутри цикла.
     */
    *each(files: readonly string[]): IterableIterator<IRslAnalyzedFile> {
        for (const [, absolute] of this.requested(files)) {
            yield* this.analyze([absolute]);
            this.release(absolute);
        }
    }

    /**
     * Файл проверен: остаются объявления, как у обычной зависимости.
     *
     * Подробная модель занимает около мегабайта, и без этого проверка всего
     * проекта держала бы их все разом.
     */
    release(file: string): void {
        const uri = pathToUri(absolutePath(this.contextRoot, file));

        this.index.markClosed(uri);
        this.index.compactModule(uri);
    }

    /** Запрошенные файлы без повторов, по порядку: имя от корня и путь. */
    private requested(files: readonly string[]): Array<[string, string]> {
        const unique = new Map<string, string>();

        for (const file of files) {
            const resolved = canonicalPath(this.contextRoot, file);

            unique.set(relativeRslPath(this.contextRoot, resolved), resolved);
        }

        return [...unique].sort((left, right) => compare(left[0], right[0]));
    }

    /** Модель проверенного файла: чтобы не разбирать его второй раз. */
    module(file: string): IIndexedModule | undefined {
        return this.index.getModule(
            pathToUri(absolutePath(this.contextRoot, file))
        );
    }

    /** Файл с полным разбором; его зависимости не читаются. */
    open(file: string): IIndexedModule {
        this.openRequested(absolutePath(this.contextRoot, file));

        return this.module(file) as IIndexedModule;
    }

    /**
     * Состав всего проекта из каталога: для поиска ссылок.
     *
     * Проверке хватает зависимостей проверяемых файлов, а поиску ссылок —
     * нет: имя в файле-кандидате разрешается через его собственные Import,
     * и без них ссылка через цепочку модулей не нашлась бы. Модули библиотек
     * нужны здесь же: цепочка часто идёт через них. Состав берётся из
     * каталога, файлы не читаются.
     */
    loadCatalog(records: Iterable<IRslCatalogRecord>): void {
        for (const record of records) {
            if (this.loaded.has(record.uri)) {
                continue;
            }

            this.loaded.add(record.uri);
            this.loadRecord(record.uri, record);
        }
    }

    /**
     * Ответ модели, в которой у этих файлов другой текст: прежний, до правки.
     *
     * После ответа файлы возвращаются к составу из каталога. Второй такой же
     * модели для этого не нужно: на рабочем проекте она собирается секунду.
     */
    withSources<T>(
        sources: ReadonlyMap<string, string>,
        recordOf: (uri: string) => IRslCatalogRecord | undefined,
        action: () => T
    ): T {
        try {
            for (const [uri, source] of sources) {
                this.openRequested(uriToPath(uri), source);
            }

            return action();
        } finally {
            for (const uri of sources.keys()) {
                const record = recordOf(uri);

                this.release(uriToPath(uri));

                if (record) {
                    this.loadRecord(uri, record);
                }
            }
        }
    }

    /** Куда вело имя файла, пока удалённые файлы были на месте. */
    resolveWith(gone: readonly string[], name: string): ModuleResolution<string> {
        try {
            gone.forEach(uri => this.index.registerWorkspaceFile(uri));

            return this.index.resolveWorkspaceFile(name);
        } finally {
            gone.forEach(uri => this.index.unregisterWorkspaceFile(uri));
        }
    }

    private loadRecord(uri: string, record: IRslCatalogRecord): void {
        this.index.updateExternalModuleFromDeclarations(
            uri,
            record.stamp.size,
            {
                declarations: record.declarations,
                imports: record.imports,
                fileReferences: record.fileReferences
            },
            1
        );
    }

    /**
     * Ссылки на символ, объявленный в файле в точке offset.
     *
     * Тот же путь, что Find References в редакторе: индекс идентификаторов
     * отсекает файлы без имени, оставшиеся разбираются и имена в них
     * разрешаются. Записи о найденном пишутся в хранилище ссылок, если оно
     * передано, — следующий запрос того же имени файлы уже не разбирает.
     */
    async findReferences(
        absolute: string,
        offset: number,
        referenceIndex: ReferenceIndex,
        shards?: RslReferenceShardStore
    ): Promise<Location[]> {
        const uri = pathToUri(absolute);

        this.loaded.delete(uri);
        this.openRequested(absolute);
        this.loadDependencies(uri);
        this.platformModules.ensureModulesSync(
            this.resolver.visiblePlatformModules(uri)
        );

        return findRslReferencesInWorkspace(
            this.index,
            this.resolver,
            referenceIndex,
            uri,
            offset,
            true,
            () => this.options.isCancelled?.() === true,
            shards
        );
    }

    /** Ссылки проекта по графу; состав к этому времени загружен. */
    links(graph: RslReferenceGraph): RslProjectLinks {
        return new RslProjectLinks(graph, this.index, this.importerNames());
    }

    /** added — будто в файле объявлено и это имя: см. RslImporterNames. */
    importerNames(added?: { uri: string; name: string }): RslImporterNames {
        return new RslImporterNames(this.index, this.platformModules, added);
    }

    /**
     * Ссылки файла на объявления других файлов: запись для графа ссылок.
     *
     * Имена разрешает тот же resolver, что и поиск использований, — графу
     * достаётся тот же ответ, только посчитанный заранее. Состав проекта к
     * этому времени загружен: см. loadCatalog.
     */
    collectOutgoingLinks(uri: string, source: string): IRslGraphLinks {
        const result: IRslGraphLinks = { uris: [], ids: [], data: [] };

        if (isRslBinaryText(source)) {
            return result;
        }

        const uris = new Map<string, number>();
        const ids = new Map<string, number>();
        const numberOf = (
            known: Map<string, number>, values: string[], value: string
        ): number => {
            const number = known.get(value) ?? values.length;

            if (number === values.length) {
                known.set(value, number);
                values.push(value);
            }

            return number;
        };
        const own = uriKey(uri);

        this.platformModules.ensureModulesSync(
            this.resolver.visiblePlatformModules(uri)
        );
        this.index.withTransientOpenModule(uri, source, module => {
            const tokens = cachedSignificantTokens(module.syntax.tokens);
            const add = (
                /* Имя без объявления — см. RSL_UNSEEN и соседей. */
                target: { uri: string; symbol: RslSymbol } |
                    { uri: string; name: string } | undefined,
                place: { line: number; character: number },
                length: number,
                start: number,
                args: number
            ): void => {
                if (!target) {
                    return;
                }

                const name = "name" in target ? target.name : undefined;
                const targetUri = target.uri;

                if (name === undefined && !targetUri.startsWith("file:")) {
                    return;
                }

                /*
                 * Внутри файла важно одно: кто какую процедуру зовёт. Без
                 * этих ссылок цепочка «кого заденет» обрывалась бы на каждой
                 * процедуре, которую зовут из своего же файла.
                 */
                if ("symbol" in target && uriKey(targetUri) === own) {
                    const { kind, selectionRange } = target.symbol;

                    if (
                        kind !== CompletionItemKind.Function &&
                        kind !== CompletionItemKind.Method &&
                        kind !== CompletionItemKind.Class ||
                        selectionRange.start === start
                    ) {
                        return;
                    }
                }

                result.data.push(
                    numberOf(uris, result.uris, targetUri),
                    numberOf(ids, result.ids, "symbol" in target
                        ? target.symbol.id
                        : normalizeReferenceIdentifier(target.name)),
                    numberOf(
                        ids, result.ids, enclosingId(module.symbolTree, start)
                    ),
                    place.line,
                    packRslGraphPlace(place.character, length),
                    args
                );
            };

            const hasWith = this.resolver.hasWith(module);

            for (let at = 0; at < tokens.length; at++) {
                const token = tokens[at];

                if (token.kind !== "identifier") {
                    continue;
                }

                const next = tokens[at + 1];
                const target = this.resolver.resolveAt(
                    uri, module.symbolTree, token.start
                );

                const isDoubtful = hasWith && !isRslKeyword(token.value) &&
                    !isAfterDot(tokens, at) &&
                    this.resolver.isDoubtfulInWith(module, token);
                const isNamed =
                    !!target || isRslImporterNamePlace(tokens, at);

                if (!isNamed && !isDoubtful) {
                    continue;
                }

                const args = next?.kind === "symbol" && next.raw === "("
                    ? countCallArguments(tokens, at + 1)
                    : -1;
                const link = (to: Parameters<typeof add>[0]): void => add(
                    to, token, token.endCharacter - token.character,
                    token.start, args
                );

                if (isNamed) {
                    link(target || { uri: RSL_UNSEEN, name: token.value });
                }

                if (isDoubtful) {
                    link({ uri: RSL_IN_WITH, name: token.value });
                }
            }

            for (const site of collectRslCallSites(module.syntax.tokens)) {
                if (site.kind !== "call" && site.kind !== "method") {
                    add(
                        rslStringCallLink(
                            this.index, this.resolver, module, site
                        ),
                        rangeInModule(module, site.start, site.end).start,
                        site.end - site.start,
                        site.start,
                        site.argumentCount ?? -1
                    );
                }
            }
        });

        return result;
    }

    /** Читает и разбирает запрошенный файл. */
    private openRequested(absolute: string, text?: string): void {
        const uri = pathToUri(absolute);

        let source: string;

        try {
            source = text ?? decodeRslSourceText(fs.readFileSync(absolute));
        } catch (error) {
            throw new RslUnreadableFileError(
                relativeRslPath(this.contextRoot, absolute),
                error instanceof Error ? error.message : String(error)
            );
        }

        /* Новая версия на каждое открытие: тот же файл бывает и прежним текстом. */
        this.index.updateOpenModule(uri, source, ++this.openVersion);
        this.loaded.add(uri);
    }

    /**
     * Грузит прямые и транзитивные зависимости.
     *
     * Зависимость читается компактным разбором: подробная модель нужна только
     * проверяемым файлам, а объявлений хватает, чтобы разрешать имена. Общая
     * зависимость нескольких файлов грузится один раз за запуск.
     */
    private loadDependencies(uri: string): void {
        const queue = [uri];

        for (let at = 0; at < queue.length; at++) {
            const current = this.index.getModule(queue[at]);

            if (!current) {
                continue;
            }

            for (const name of current.imports) {
                const resolution = this.index.resolveWorkspaceFile(name);

                if (resolution.kind === "missing") {
                    /* Файла нет: это состояние контекста. */
                    continue;
                }

                /*
                 * Кандидатов несколько — читается первый, тот же, что у
                 * загрузчика редактора и у обхода Import. Без него командная
                 * строка объявляла неопределёнными все имена модуля, а в
                 * редакторе на том же файле их не было.
                 */
                const target = resolution.kind === "resolved"
                    ? resolution.value
                    : pickDeterministicCandidate(
                        resolution.candidates,
                        candidate => candidate
                    );

                if (this.loaded.has(target)) {
                    continue;
                }

                this.loaded.add(target);

                if (this.loadDependency(target)) {
                    queue.push(target);
                }
            }
        }
    }

    /** Компактная сводка зависимости; false — прочитать не удалось. */
    private loadDependency(uri: string): boolean {
        const record = this.options.recordOf?.(uriToPath(uri));

        if (record) {
            this.loadRecord(uri, record);

            return true;
        }

        let source: string;

        try {
            source = decodeRslSourceText(
                fs.readFileSync(uriToPath(uri))
            );
        } catch (error) {
            /*
             * Нечитаемая зависимость не обрывает анализ: проверяемый файл
             * получит неполный контекст, а не техническую ошибку.
             */
            this.options.log?.(
                "Зависимость не прочитана: " + uri + ": " + String(error)
            );

            return false;
        }

        const compact = extractCompactDeclarations(source);

        this.index.updateExternalModuleFromDeclarations(
            uri,
            source.length,
            compact,
            1
        );

        return true;
    }

    /** Диагностики одного проверяемого файла вместе с состоянием контекста. */
    private diagnose(file: string, absolute: string): IRslAnalyzedFile {
        const uri = pathToUri(absolute);
        const module = this.index.getModule(uri);

        if (!module) {
            return {
                file,
                uri,
                status: "incomplete",
                issues: [{ code: "unreadable-file", module: file }],
                diagnostics: [],
                omitted: 0
            };
        }

        const state = this.resolver.getImportContextState(uri);
        /*
         * Что делает контекст неполным.
         *
         * Неоднозначное имя — файл есть, но их несколько, и какой из них имел
         * в виду автор, неизвестно. Ненайденное имя — файла в проекте нет
         * вовсе: так выглядит и опечатка, и Import встроенного модуля
         * платформы, каталог которого командной строке не передан. Различить
         * их отсюда нечем, поэтому оба помечают анализ неполным — но не
         * ошибкой: сообщения проверяемого файла публикуются как обычно, а
         * решение, важна ли эта неполнота, принимает тот, кто вызвал команду.
         */
        const issues: IRslContextIssue[] = [
            ...state.ambiguous.map(module_ => ({
                code: "ambiguous-import",
                module: module_
            })),
            ...[...state.pending, ...state.opaque].map(module_ => ({
                code: "unresolved-import",
                module: module_
            }))
        ];
        const isCancelled = this.options.isCancelled;
        const { settings } = this.options;
        const limit = settings?.maxProblems ?? ALL_PROBLEMS;
        /*
         * Предел по умолчанию бережёт список Problems. Здесь ответ разбирает
         * программа, и о потерянных сообщениях она бы не узнала: считаются
         * все, а предел действует, только если проект задал его сам.
         */
        const complete = {
            ...settings,
            maxProblems: limit === 0 ? 0 : ALL_PROBLEMS
        };
        const local = this.engine.buildLocal(
            module,
            this.index,
            complete,
            isCancelled,
            this.resolver
        );
        const workspace = this.engine.buildWorkspace(
            module,
            this.index,
            complete,
            isCancelled,
            this.resolver
        );
        const found = dedupe([...local, ...workspace]);
        /* Предел оставляет самые важные, порядок ответа — по месту. */
        const diagnostics = found.length > limit
            ? found.sort(compareRslDiagnostics).slice(0, limit)
            : found;

        return {
            file,
            uri,
            status: issues.length > 0 ? "incomplete" : "complete",
            issues,
            omitted: found.length - diagnostics.length,
            diagnostics: sortDiagnostics(diagnostics)
        };
    }
}

/** Номер самой вложенной процедуры или класса вокруг места. */
function enclosingId(tree: RslSymbol, offset: number): string {
    let current = tree;

    for (;;) {
        const inner = current.children.find(child =>
            child.range.start <= offset && offset < child.range.end &&
            child.isContainer
        );

        if (!inner) {
            return current.id;
        }

        current = inner;
    }
}

function compare(left: string, right: string): number {
    return left < right ? -1 : (left > right ? 1 : 0);
}

function dedupe(diagnostics: readonly Diagnostic[]): Diagnostic[] {
    const seen = new Set<string>();
    const result: Diagnostic[] = [];

    for (const item of diagnostics) {
        const key = [
            item.code,
            item.range.start.line,
            item.range.start.character,
            item.range.end.line,
            item.range.end.character,
            item.message
        ].join("\0");

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        result.push(item);
    }

    return result;
}

/**
 * Порядок диагностик: положение, потом важность, код и сообщение.
 *
 * Он обязан быть полным: одинаковый вход должен давать побайтно одинаковый
 * вывод, а внешняя автоматизация сравнивает результаты разных запусков.
 */
function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
    return diagnostics.sort((left, right) =>
        left.range.start.line - right.range.start.line ||
        left.range.start.character - right.range.start.character ||
        left.range.end.line - right.range.end.line ||
        left.range.end.character - right.range.end.character ||
        (left.severity ?? 1) - (right.severity ?? 1) ||
        compare(String(left.code ?? ""), String(right.code ?? "")) ||
        compare(left.message, right.message));
}
