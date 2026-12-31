import type { RslClassTree } from "../../analysis/imports/classTree";
import { classNameAt } from "./classNameAt";
import type { RslCallHierarchyProvider } from "./callHierarchyProvider";
import type {
    IRslLanguageFeatureEnvironment
} from "../languageFeatureEnvironment";
import { parsedRequestDocument } from "../requestHelpers";
import {
    findRslImplementations,
    prepareRslTypeHierarchy,
    rslNavigationClassTree,
    rslSubtypes,
    rslSupertypes
} from "./typeHierarchyProvider";

/** Кто кого вызывает, кто от кого наследует и где реализация. */
export function registerRslHierarchy(
    environment: IRslLanguageFeatureEnvironment,
    calls: RslCallHierarchyProvider
): void {
    const { connection, index, resolver } = environment;
    const tree = (): RslClassTree =>
        rslNavigationClassTree(index, resolver.platformModuleCatalog);

    connection.languages.callHierarchy.onPrepare(async (
        params,
        cancellationToken
    ) => {
        const document = await parsedRequestDocument(
            environment, params, cancellationToken
        );

        if (!document) {
            return [];
        }
        return calls.prepare(
            document.uri,
            document.offsetAt(params.position)
        );
    });

    /*
     * Переход к реализации и иерархия типов.
     *
     * Оба ответа берутся из постоянного каталога проекта: связь
     * «класс — базовый класс» записана там для каждого файла, и
     * нового обхода проекта на запрос не нужно. Пока каталог
     * наполняется, ответ строится по готовой части — запускать
     * полную индексацию в обработчике нельзя.
     */
    connection.onImplementation?.(async (params, cancellationToken) => {
        const document = await parsedRequestDocument(
            environment, params, cancellationToken
        );

        if (!document) {
            return null;
        }

        const name = classNameAt(
            index,
            document.uri,
            document.offsetAt(params.position)
        );

        /* Файл под курсором решает, о каком одноимённом классе речь. */
        return findRslImplementations(
            index,
            name,
            document.uri,
            tree()
        );
    });

    /*
     * Иерархия типов регистрируется, только если клиент её умеет.
     *
     * Обращение к отсутствующей возможности роняет регистрацию целиком
     * — вместе с Completion и всем остальным.
     */
    const typeHierarchy = connection.languages?.typeHierarchy;

    typeHierarchy?.onPrepare(async (
        params,
        cancellationToken
    ) => {
        const document = await parsedRequestDocument(
            environment, params, cancellationToken
        );

        if (!document) {
            return null;
        }

        const name = classNameAt(
            index,
            document.uri,
            document.offsetAt(params.position)
        );
        const items = prepareRslTypeHierarchy(
            index,
            name,
            document.uri,
            tree()
        );

        return items.length > 0 ? items : null;
    });

    typeHierarchy?.onSupertypes(params =>
        rslSupertypes(index, params.item, tree()));

    typeHierarchy?.onSubtypes(params =>
        rslSubtypes(index, params.item, tree()));

    connection.languages.callHierarchy.onIncomingCalls((
        params,
        cancellationToken
    ) => calls.incoming(
        params.item,
        () => cancellationToken.isCancellationRequested
    ));

    connection.languages.callHierarchy.onOutgoingCalls((
        params,
        cancellationToken
    ) => calls.outgoing(
        params.item,
        () => cancellationToken.isCancellationRequested
    ));
}
