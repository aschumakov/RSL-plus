import { moduleIdOf } from "../../core/identity/uriKey";
import {
    GetImportDefinitionTargetsFromTokens,
    type IImportDefinitionTarget
} from "../../execMacroDefinition";
import { moduleReferenceKey } from "../../language/moduleName";
import type { RslScopeResolver } from "../../scopeResolver";
import type { IIndexedModule } from "../../workspaceIndex";
import { importNamesOf, RslImportChange } from "./importChange";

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

    if (direct.length < 2) {
        return [];
    }

    const result: IRslRedundantImport[] = [];
    const left = new Map(importNamesOf(module.lex.tokens));
    let change: RslImportChange | undefined;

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
        const provider = direct.slice(0, at).find(provides) ||
            direct.slice(at + 1).find(provides);

        if (!provider) {
            return;
        }

        /*
         * Модуль останется виден, но дальше по цепочке: одноимённое
         * объявление из другого модуля может оказаться раньше него. Советы
         * выполняют все сразу, поэтому следующий считается уже без этого.
         */
        const next = new Map(left);

        next.delete(moduleReferenceKey(item.reference.moduleName));
        change = change || new RslImportChange(
            resolver.workspaceIndex,
            module.uri,
            importNamesOf(module.lex.tokens),
            { context, platformModules: resolver.platformModuleCatalog }
        );

        if (change.adviceProblem(next)) {
            return;
        }

        left.delete(moduleReferenceKey(item.reference.moduleName));
        result.push({
            reference: item.reference,
            provider: provider.reference
        });
    });

    return result;
}
