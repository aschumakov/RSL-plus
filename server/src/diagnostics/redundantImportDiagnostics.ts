import {
    Diagnostic,
    DiagnosticSeverity,
    DiagnosticTag
} from "vscode-languageserver";

import {
    isFullyKnownImportContext
} from "../analysis/importContextState";
import { positionAtOffset } from "../core/documentPosition";
import { GetImportDefinitionTargetsFromTokens } from "../execMacroDefinition";
import { moduleIdOf } from "../core/identity/uriKey";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Import модуля, который уже приходит через другой Import этого файла.
 *
 * Символы в RSL видны по всему Import-замыканию, поэтому такой Import ничего не
 * добавляет. Но проверка по умолчанию ВЫКЛЮЧЕНА, и это не осторожность ради
 * осторожности: явный Import — это ещё и защита. Если соседний модуль перестанет
 * импортировать общий, файл сломается, а его собственный Import об этом сказать
 * не даст. Решение, держать ли такую страховку, принимает автор кода.
 *
 * Проверка выполняется только при полном Import-контексте. При неполном ответ
 * был бы просто неверным: пока файл соседнего модуля не проиндексирован, его
 * собственные Import неизвестны, и «уже импортирован через» — утверждение ни на
 * чём.
 */
export function buildRedundantImportDiagnostics(
    module: IIndexedModule,
    resolver: RslScopeResolver
): Diagnostic[] {
    const context = resolver.getResolvedImportContext(module.uri);

    if (!isFullyKnownImportContext(context.state)) {
        return [];
    }

    /*
     * Имя -> файл и замыкание этого файла берутся у контекста: он один
     * знает порядок «проект, потом библиотеки» и уже прошёл цепочку.
     */
    /*
     * Ключ — идентификатор модуля, а не написание: в директиве стоит `b`, а
     * в ссылке на неё `b.mac`, и по написанию они не совпадают.
     */
    const byName = new Map(context.directImports.map(item =>
        [moduleIdOf(item.name) as string, item]));
    const references = GetImportDefinitionTargetsFromTokens(module.lex.tokens);
    const direct: Array<{
        reference: (typeof references)[number];
        uri: string;
        reachable: ReadonlySet<string>;
    }> = [];

    for (const reference of references) {
        const item = byName.get(moduleIdOf(reference.moduleName) as string);

        if (!item || !item.uri || item.uri === module.uri) {
            continue;
        }

        direct.push({
            reference,
            uri: item.uri,
            reachable: item.closureUris
        });
    }

    if (direct.length < 2) {
        return [];
    }

    const reachable = new Map<string, ReadonlySet<string>>(
        direct.map(item => [item.uri, item.reachable])
    );
    const result: Diagnostic[] = [];

    for (const item of direct) {
        const provider = direct.find(other =>
            other.uri !== item.uri &&
            reachable.get(other.uri)?.has(item.uri) === true &&
            /*
             * Взаимная зависимость — это цикл, о нём сообщает cyclic-import.
             * Назвать здесь лишними ОБА Import значило бы посоветовать убрать
             * всё и остаться ни с чем.
             */
            reachable.get(item.uri)?.has(other.uri) !== true
        );

        if (!provider) {
            continue;
        }

        result.push({
            severity: DiagnosticSeverity.Information,
            range: {
                start: positionAtOffset(
                    module.lex.lineStarts,
                    item.reference.start
                ),
                end: positionAtOffset(
                    module.lex.lineStarts,
                    item.reference.end
                )
            },
            message:
                `Модуль ${item.reference.moduleName} уже импортирован через ` +
                `${provider.reference.moduleName}`,
            source: "RSL parser",
            code: "redundant-import",
            tags: [DiagnosticTag.Unnecessary],
            data: {
                start: item.reference.start,
                end: item.reference.end,
                moduleName: item.reference.moduleName
            }
        });
    }

    return result;
}
