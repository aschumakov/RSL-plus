import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { createTokenDiagnostic } from "./diagnosticFactory";
import { isAfterDot, normalizeIdentifier } from "../parsing/lexer";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Имя описано в прикладном модуле, который файл не подключает.
 *
 * Отличается от обычного «имя неизвестно» тем, что ответ здесь есть: справка
 * платформы знает, где это имя объявлено. Сказать «RSBParty описан в модуле
 * PTInter, который не подключён» полезнее, чем «RSBParty неизвестен», и рядом
 * с таким сообщением уместно готовое исправление.
 *
 * Проверка молчит в трёх случаях, и это существенно:
 *
 *   имя разрешается — значит оно доступно и без этого Import;
 *   модуль уже подключён — тогда причина не в нём;
 *   имя объявлено в нескольких модулях сразу — выбрать за пользователя один
 *   из них значит соврать, а предложить пять исправлений значит переложить на
 *   него ту же догадку.
 *
 * Цена ограничена обратным указателем каталога: сперва имя ищется в нём —
 * одна проверка по множеству, — и только найденное разрешается резолвером. В
 * обычном файле таких имён нет вовсе, и разрешать ничего не приходится.
 */

export const RSL_PLATFORM_MODULE_NOT_IMPORTED_CODE = "platform-module-not-imported";

export interface IRslPlatformModuleCheckOptions {
    platformModules?: PlatformModuleCatalog;
    /** Прикладные модули, видимые из документа: их подключать не надо. */
    visibleModules: readonly string[];
    limit?: number;
}

export function buildRslPlatformModuleDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    options: IRslPlatformModuleCheckOptions
): Diagnostic[] {
    const catalog = options.platformModules;

    if (!catalog) {
        return [];
    }

    const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
    const visible = new Set(
        options.visibleModules.map(name => normalizeIdentifier(name))
    );
    const result: Diagnostic[] = [];
    /* Одно сообщение на имя: повторять его на каждом вхождении незачем. */
    const reported = new Set<string>();

    const tokens = module.syntax.tokens;

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (result.length >= limit) {
            break;
        }

        /*
         * Имя члена, `payment.Sum`, к прикладному модулю отношения не имеет:
         * его ищут в классе получателя, а не среди имён модуля.
         */
        if (token.kind !== "identifier" || isAfterDot(tokens, index)) {
            continue;
        }

        const name = normalizeIdentifier(token.value);

        if (!name || reported.has(name)) {
            continue;
        }

        const owners = catalog.modulesDescribing(name);

        if (owners.length !== 1) {
            /* Неизвестно каталогу или объявлено сразу в нескольких модулях. */
            continue;
        }

        const owner = owners[0];

        if (visible.has(normalizeIdentifier(owner))) {
            continue;
        }

        /*
         * Разрешение спрашивается последним: оно дороже всего остального, а
         * дойти до него успевают только имена из справки платформы.
         */
        if (resolver.resolveAt(module.uri, module.symbolTree, token.start)) {
            continue;
        }

        reported.add(name);
        result.push(createTokenDiagnostic(
            token,
            /*
             * Не предупреждение: макросам шагов операций часть модулей
             * подключает сама система, и OP_BACKOUT_STEP там работает.
             */
            DiagnosticSeverity.Information,
            token.value + " описан в модуле " + owner + ", который не подключён",
            RSL_PLATFORM_MODULE_NOT_IMPORTED_CODE,
            false,
            {
                moduleName: catalog.importName(owner, name => resolver
                    .workspaceIndex.resolveWorkspaceFile(name).kind !== "missing"),
                name: token.value
            }
        ));
    }

    return result;
}
