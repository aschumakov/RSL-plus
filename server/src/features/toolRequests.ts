import * as fs from "fs";
import { fileURLToPath } from "url";

import type { Connection, TextDocuments } from "vscode-languageserver/node";
import type { TextDocument } from "vscode-languageserver-textdocument";

import type { ReferenceIndex } from "../analysis/referenceIndex";
import { RslTypeEngine } from "../analysis/typeEngine";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import { decodeRslSourceText } from "../core/textDecoding";
import type { RslScopeResolver } from "../scopeResolver";
import type { WorkspaceIndex } from "../workspaceIndex";
import {
    buildRslDependencyLevel,
    findRslDependencyPath,
    findRslImportRange,
    type IRslDependencyRequest
} from "./dependencyTree";
import {
    buildRslInspectorReport,
    type IRslInspectorRequest
} from "./inspectorReports";
import {
    applyRslStructuralReplace,
    type IRslStructuralReplaceRequest,
    prepareRslStructuralReplace,
    RslStructuralReplaceSession
} from "./structuralReplace";
import {
    type IRslStructuralSearchEnvironment,
    type IRslStructuralSearchRequest,
    runRslStructuralSearch
} from "./structuralSearchService";
import { buildRslModuleStub } from "./stubGenerator";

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
                    await fs.promises.readFile(fileURLToPath(uri))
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
    connection.onRequest(
        "rsl/dependencies",
        (request: IRslDependencyRequest) => ({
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
    connection.onRequest(
        "rsl/importRange",
        (request: { uri: string; name: string; targetUri?: string }) => ({
            range: findRslImportRange(
                { index },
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
    connection.onRequest(
        "rsl/inspect",
        (request: IRslInspectorRequest) => {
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
