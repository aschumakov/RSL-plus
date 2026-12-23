import {
    Diagnostic,
    DiagnosticSeverity,
    DiagnosticTag
} from "vscode-languageserver";

import { positionAtOffset } from "../core/documentPosition";
import {
    GetImportDefinitionTargetsFromTokens,
    type IImportDefinitionTarget
} from "../execMacroDefinition";
import { moduleIdOf } from "../core/identity/uriKey";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";
import { findDoubledNames } from "./doubledNames";

/**
 * Import модуля, который уже приходит через другой Import этого файла.
 *
 * Символы в RSL видны по всему Import-замыканию, поэтому такой Import ничего не
 * добавляет. Это подсказка, а не ошибка: явный Import — ещё и страховка. Если
 * соседний модуль перестанет импортировать общий, файл сломается. Решение,
 * держать ли такую страховку, принимает автор кода.
 *
 * Полнота всего контекста не нужна: лишним Import делает ДОКАЗАННЫЙ путь к
 * модулю, а ненайденный RSM или DLM рядом этого пути не отменяет. Прежде
 * проверка молчала в каждом втором файле проекта из-за одного такого модуля.
 * Нужны две вещи: Import дочитаны, и путь не проходит через неоднозначное имя.
 */
export interface IRslRedundantImport {
    reference: IImportDefinitionTarget;
    provider: IImportDefinitionTarget;
}

export function findRedundantImports(
    module: IIndexedModule,
    resolver: RslScopeResolver
): IRslRedundantImport[] {
    const context = resolver.getResolvedImportContext(module.uri);

    if (context.completeness === "loading") {
        return [];
    }

    /*
     * Ключ — идентификатор модуля, а не написание: в директиве стоит `b`, а
     * в ссылке на неё `b.mac`, и по написанию они не совпадают.
     */
    const byName = new Map(context.directImports.map(item =>
        [moduleIdOf(item.name) as string, item]));
    const direct: Array<{
        reference: IImportDefinitionTarget;
        uri: string;
        reachable: ReadonlySet<string>;
    }> = [];

    for (const reference of GetImportDefinitionTargetsFromTokens(
        module.lex.tokens
    )) {
        const item = byName.get(moduleIdOf(reference.moduleName) as string);

        if (
            item?.uri &&
            item.uri !== module.uri &&
            !direct.some(known => known.uri === item.uri)
        ) {
            direct.push({
                reference,
                uri: item.uri,
                reachable: item.certainUris
            });
        }
    }

    const result: IRslRedundantImport[] = [];
    let doubled: ReadonlySet<string> | undefined;

    direct.forEach((item, at) => {
        /*
         * Взаимная зависимость — это цикл, о нём сообщает cyclic-import.
         * Назвать здесь лишними ОБА Import значило бы посоветовать убрать
         * всё и остаться ни с чем.
         *
         * Поставщик, который сам подключает этот файл, не годится: его путь
         * к модулю может идти через тот самый Import, что хотят убрать.
         */
        const provides = (other: typeof item): boolean =>
            other !== item &&
            other.reachable.has(item.uri) &&
            !other.reachable.has(module.uri) &&
            !item.reachable.has(other.uri);
        const earlier = direct.slice(0, at).find(provides);
        const provider = earlier || direct.slice(at + 1).find(provides);

        if (!provider) {
            return;
        }

        /*
         * Поставщик написан НИЖЕ — без этого Import модуль загрузится
         * позже. Порядок важен, когда одно имя объявлено в двух модулях:
         * тогда удаление могло бы сменить сработавшее объявление.
         */
        if (!earlier) {
            doubled = doubled || new Set(
                [...findDoubledNames(modulesOf(
                    resolver,
                    direct.map(value => value.reachable)
                )).values()].flat().map(value => value.module.uri)
            );

            if ([...item.reachable].some(uri => doubled?.has(uri))) {
                return;
            }
        }

        result.push({
            reference: item.reference,
            provider: provider.reference
        });
    });

    return result;
}

function modulesOf(
    resolver: RslScopeResolver,
    reachable: readonly ReadonlySet<string>[]
): IIndexedModule[] {
    return [...new Set(reachable.flatMap(item => [...item]))]
        .map(uri => resolver.workspaceIndex.getModule(uri))
        .filter((item): item is IIndexedModule => item !== undefined);
}

export function buildRedundantImportDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver
): Diagnostic[] {
    return findRedundantImports(module, resolver).map(item => ({
        severity: DiagnosticSeverity.Information,
        range: {
            start: positionAtOffset(
                module.lex.lineStarts,
                item.reference.start
            ),
            end: positionAtOffset(module.lex.lineStarts, item.reference.end)
        },
        message:
            `Модуль ${item.reference.moduleName} уже импортирован через ` +
            `${item.provider.moduleName}`,
        source: "RSL parser",
        code: "redundant-import",
        tags: [DiagnosticTag.Unnecessary],
        data: {
            start: item.reference.start,
            end: item.reference.end,
            moduleName: item.reference.moduleName
        }
    }));
}
