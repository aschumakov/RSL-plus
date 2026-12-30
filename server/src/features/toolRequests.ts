import * as fs from "fs";
import type { TextDocument } from "vscode-languageserver-textdocument";
import type { Connection, TextDocuments } from "vscode-languageserver/node";

import { uriToPath } from "../core/identity/filePath";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import { RslTypeEngine } from "../analysis/typeEngine";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import { rslLibraryPage } from "../builtins/platformPage";
import { decodeRslSourceText } from "../core/textDecoding";
import type { RslScopeResolver } from "../scopeResolver";
import type { WorkspaceIndex } from "../workspaceIndex";
import {
    buildRslDependencyLevel,
    findRslDependencyPath,
    findRslImportRange
} from "./navigation/dependencyTree";
import { buildRslInspectorReport } from "./inspectorReports";
import { onRslRequest } from "./rslRequests";
import {
    applyRslStructuralReplace,
    prepareRslStructuralReplace,
    RslStructuralReplaceSession
} from "./search/structuralReplace";
import {
    type IRslStructuralSearchEnvironment,
    runRslStructuralSearch
} from "./search/structuralSearchService";
import { buildRslModuleStub } from "./codeActions/stubGenerator";

export interface IRslToolRequestEnvironment {
    connection: Connection;
    documents: TextDocuments<TextDocument>;
    index: WorkspaceIndex;
    referenceIndex: ReferenceIndex;
    resolver: RslScopeResolver;
    platformModules: PlatformModuleCatalog;
}

/** Запросы команд расширения: поиск по структуре, зависимости, отчёты. */
export function registerRslToolRequests({
    connection,
    documents,
    index,
    referenceIndex,
    resolver,
    platformModules
}: IRslToolRequestEnvironment): void {
    /*
     * Слой типов для отчётов инспекторов: он ленивый и ничего не считает,
     * пока не спросят.
     */
    const types = new RslTypeEngine(index, resolver);

    onRslRequest(connection, "rsl/libraryPage", ({ module }) =>
        rslLibraryPage(module)?.text ?? null);

    /** Окружение обхода: одно на поиск и на замену. */
    const structuralEnvironment = (): IRslStructuralSearchEnvironment => ({
        index,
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
                    await fs.promises.readFile(uriToPath(uri))
                );
            } catch (_error) {
                return undefined;
            }
        }
    });

    /*
     * Структурный поиск: только по явной команде.
     *
     * Кандидаты отбирает индекс ссылок, обход идёт порциями и уступает
     * поток между ними, отмена доходит до обхода. Без этих трёх правил одна
     * команда на проекте в шесть тысяч файлов занимает поток на секунды.
     */
    onRslRequest(
        connection,
        "rsl/structuralSearch",
        async (request, token) =>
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

    onRslRequest(
        connection,
        "rsl/structuralReplace",
        async (request, token) => {
            const answer = await prepareRslStructuralReplace(
                structuralEnvironment(),
                request,
                () => token.isCancellationRequested
            );
            const replaceId = answer.problem || !answer.replacements
                ? undefined
                : replaceSession.remember(answer.sources);

            /* Состояние файлов наружу не отдаётся: оно нужно применению. */
            const { sources: _sources, ...prepared } = answer;

            return { ...prepared, replaceId };
        }
    );

    onRslRequest(
        connection,
        "rsl/structuralReplaceApply",
        async (request, token) => {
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
    onRslRequest(
        connection,
        "rsl/generateStub",
        request => {
            const module = index.getModule(request.uri);

            return module
                ? { text: buildRslModuleStub(module) }
                : { error: "Модуль не загружен" };
        }
    );

    /*
     * Дерево зависимостей: по одному уровню за раз.
     *
     * Всё дерево проекта не строится намеренно — на 6166 файлах это тысячи
     * узлов, из которых пользователь раскроет пять.
     */
    onRslRequest(
        connection,
        "rsl/dependencies",
        request => ({
            items: buildRslDependencyLevel(
                {
                    index,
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
    onRslRequest(
        connection,
        "rsl/importRange",
        request => ({
            range: findRslImportRange(
                { index },
                request.uri,
                request.name,
                request.targetUri
            )
        })
    );

    onRslRequest(
        connection,
        "rsl/dependencyPath",
        request => ({
            path: findRslDependencyPath(
                index,
                request.fromUri,
                request.toUri
            )
        })
    );

    /*
     * Отчёты для разбора работы сервера: только по запросу.
     *
     * После появления интерфейса модуля и слоя типов между текстом и
     * ответом лежат замыкание, ревизии и кэши. Отчёт показывает ровно то
     * состояние, по которому сервер отвечал, и на обычную работу не влияет.
     */
    onRslRequest(
        connection,
        "rsl/inspect",
        request => {
            try {
                return {
                    report: buildRslInspectorReport(
                        {
                            index,
                            resolver,
                            types
                        },
                        request
                    )
                };
            } catch (error) {
                return { report: "Отчёт не построен: " + String(error) };
            }
        }
    );
}
