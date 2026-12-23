import { CompletionItemKind, Diagnostic } from "vscode-languageserver";

import type { IRslDocumentUnit } from "../analysis/documentUnits";
import { IRslDiagnosticSettings } from "../interfaces";
import { IRslToken, normalizeIdentifier } from "../parsing/lexer";
import { RslScopeResolver } from "../scopeResolver";
import { isCallableKind, RslSymbol } from "../symbols/rslSymbol";
import { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { VARIABLE_KINDS } from "./declarationChecks";
import {
    rslUnitCacheFingerprint,
    rslUnitCacheLane,
    type RslUnitCacheLane,
    rslUnitCacheLaneRules
} from "./ruleRegistry";
import {
    type IRslUnitDiagnosticsRun,
    tokensOfRslUnits
} from "./unitDiagnosticsCache";

/**
 * Проверки, результат которых зависит ровно от текста своей единицы.
 *
 * Только они переиспользуются между правками, и только их завершение решает,
 * можно ли запомнить результат.
 */
const CACHEABLE_UNIT_STAGES = new Map<string, RslUnitCacheLane>(
    rslUnitCacheLaneRules("text")
        .map(rule => [rule.id, rslUnitCacheLane(rule)] as const)
        .concat(
            rslUnitCacheLaneRules("imports")
                .map(rule => [rule.id, rslUnitCacheLane(rule)] as const)
        )
);

/**
 * Отпечаток ленты кэша.
 *
 * Настройки берутся из реестра проверок этой ленты, а не выписываются
 * заново: выписанный список отставал от таблицы этапов молча.
 */
export function unitDiagnosticsFingerprint(
    lane: RslUnitCacheLane,
    options: Required<IRslDiagnosticSettings>
): string {
    return rslUnitCacheFingerprint(
        lane,
        options as unknown as Record<string, unknown>
    );
}

/**
 * Отпечаток имён, видимых за пределами своей единицы.
 *
 * Проверка присваиваний кэшируется по единицам, но её ответ зависит не
 * только от своей единицы: `parm = 1` в одном Macro перестаёт быть находкой,
 * стоит объявить `Var parm` на уровне модуля или полем класса. Такие имена
 * входят в отпечаток — их правка пересчитывает ленту целиком, а правка тела
 * процедуры не пересчитывает.
 *
 * Входит и признак «в файле есть хоть одно объявление переменной»:
 * проверка молчит в файле, где нет ни одного Var, и первое же объявление
 * обязано включить её во всех единицах. Именно признак, а не число:
 * иначе каждый локальный `Var` внутри процедуры сбрасывал бы ленту
 * целиком — то есть при обычном наборе текста лента не работала бы вовсе.
 */
export function moduleWideNamesFingerprint(module: IIndexedModule): string {
    const names: string[] = [];
    let hasVariable = false;

    const walk = (symbol: RslSymbol, prefix: string): void => {
        for (const child of symbol.children) {
            hasVariable ||= VARIABLE_KINDS.has(child.kind);

            /* Переменная, поле класса, константа: всё, что не блок. */
            if (
                child.kind !== CompletionItemKind.Class &&
                !isCallableKind(child.kind)
            ) {
                if (prefix !== "\u0000") {
                    names.push(prefix + normalizeIdentifier(child.name));
                }

                continue;
            }

            if (child.kind === CompletionItemKind.Class) {
                names.push(
                    "class " + normalizeIdentifier(child.name) +
                    ":" + normalizeIdentifier(child.baseClassName || "")
                );
                walk(child, normalizeIdentifier(child.name) + ".");
                continue;
            }

            /* Внутрь процедур не идём: их переменные видны только там. */
            walk(child, "\u0000");
        }
    };

    walk(module.symbolTree, "");

    return names.sort().join(",") + "#" + hasVariable;
}

/**
 * Ключ окружения файла: что сервер знает о других модулях.
 *
 * Без самого документа — намеренно. Прежде здесь стоял полный ключ, и он
 * содержал версию открытого файла: лента imports обнулялась на каждой правке
 * и не давала ни одного попадания на всём проекте макросов. Собственное
 * содержимое файла закрывает moduleWideNamesFingerprint, который идёт в тот же
 * отпечаток: новая переменная модуля или новый класс ленту обнуляют, а пробел
 * в теле процедуры — нет.
 *
 * Резолвер знает о замыкании больше индекса: он видит, какие модули уже
 * дочитаны. Без него остаётся ключ замыкания индекса.
 */
export function importedContextKeyOf(
    index: WorkspaceIndex,
    resolver: RslScopeResolver | undefined,
    uri: string
): string {
    return resolver
        ? resolver.getImportedContextKey(uri)
        : index.getDeclaredImportsKey(uri) + "|" +
            index.getImportedClosureKey(uri);
}

/**
 * Проверки одной ленты: что пересчитать, что нашли и можно ли это запомнить.
 *
 * Пересчитывается не весь файл, а изменившиеся единицы документа. Правка
 * задевает одну единицу из нескольких десятков, а проверки, чей результат
 * зависит ровно от своей единицы, для остальных остаются прежними — им нужен
 * перенос смещений, а не пересчёт.
 */
export class RslUnitLaneRun {
    /** Находки пересчитанных единиц: их и запоминает кэш. */
    readonly result: Diagnostic[] = [];
    private run: IRslUnitDiagnosticsRun | undefined;
    /*
     * Сколько кэшируемых проверок дошло до конца.
     *
     * Запоминать результат можно, только если каждая из них прошла файл
     * целиком: расчёт прерывается и отменой, и лимитом Problems, и оборванная
     * проверка нашла не всё, что нашла бы.
     */
    private finished = 0;

    constructor(
        private readonly lane: RslUnitCacheLane,
        private readonly begin: () => IRslUnitDiagnosticsRun
    ) {}

    /**
     * Лента создаётся по первому обращению.
     *
     * Разбиение файла на единицы и отпечаток имён стоят времени, а проверка
     * присваиваний бывает выключена настройкой или молчит, не дочитав импорты.
     * Тогда ленты нет вовсе — и в кэше не появляется пустая запись.
     */
    start(): IRslUnitDiagnosticsRun {
        return this.run ??= this.begin();
    }

    /** Изменившиеся единицы; undefined — считать весь файл. */
    readonly stale = (): readonly IRslDocumentUnit[] | undefined => {
        const run = this.start();

        return run.full ? undefined : run.stale;
    };

    /** Лексемы, которые надо пройти заново. */
    tokensOf(tokens: readonly IRslToken[]): readonly IRslToken[] {
        const stale = this.stale();

        return stale ? tokensOfRslUnits(tokens, stale) : tokens;
    }

    readonly countStage = (): void => {
        this.finished++;
    };

    /**
     * Запомнить найденное и отдать его вместе с прежним.
     *
     * Результат запоминается, только если расчёт дошёл до конца и все
     * кэшируемые проверки прошли файл целиком. В остальных случаях прежняя
     * запись остаётся нетронутой: неполный результат, запомненный как полный,
     * «переиспользовался» бы на следующей правке — и находки, которые не
     * искали, исчезали бы из Problems.
     */
    finish(
        complete: boolean,
        stages: readonly { name: string }[]
    ): readonly Diagnostic[] {
        const expected = stages.filter(stage =>
            CACHEABLE_UNIT_STAGES.get(stage.name) === this.lane
        ).length;

        if (
            complete && this.finished === expected &&
            (this.run || expected > 0)
        ) {
            this.start().commit(this.result);
        } else {
            this.run?.abort();
        }

        return [...this.result, ...(this.run?.reused || [])];
    }
}
