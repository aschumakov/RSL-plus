import type {
    PlatformModuleCatalog
} from "../../builtins/platformModuleCatalog";
import { CodeActionKind, type WorkspaceEdit } from "vscode-languageserver";

import {
    isRslDirectImportComplete,
    resolveRslImportContext
} from "../../analysis/resolvedImportContext";
import {
    findUnusedImportInfos,
    prepareUnusedImports,
    scanImportUsage
} from "../../diagnostics/importChecks";
import { findRedundantImports } from "../../diagnostics/redundantImportDiagnostics";
import { GetImportDefinitionTargetsFromTokens } from "../../execMacroDefinition";
import { KEYWORDS } from "../../language/rslLanguageReference";
import { normalizeIdentifier } from "../../parsing/lexer";
import { RslScopeResolver } from "../../scopeResolver";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { collectRslImports, importKey } from "./importModel";
import { importOrderIsKept, importOrderIsSafe } from "./importOrder";
import { planRslImports } from "./organizeImports";
import {
    singleFileEdit,
    type IRslRefactor,
    type IRslRefactorContext
} from "./refactorRegistry";

/**
 * Пять действий над секцией Import.
 *
 * Разделены намеренно. «Удалить лишние» — единственное из четырёх, что может
 * убрать нужное: признак «не используется» держится на том, что все модули
 * файла разобраны. «Добавить недостающие» ничего не ломает, но меняет
 * зависимости файла. Сортировка переставляет модули, только если это не меняет
 * сработавшее объявление, — см. importOrder. Складывать всё это в одну кнопку
 * значит заставлять соглашаться на удаление ради сортировки.
 *
 * Полное действие носит вид source.organizeImports: его вызывает и команда
 * редактора, и codeActionsOnSave. Остальные три лежат под своими видами, чтобы
 * эта команда не превращалась в выбор из четырёх.
 */

export const RSL_IMPORT_ACTION_KINDS = {
    sort: "source.rsl.imports.sort",
    removeUnused: "source.rsl.imports.removeUnused",
    removeRedundant: "source.rsl.imports.removeRedundant",
    addMissing: "source.rsl.imports.addMissing",
    all: CodeActionKind.SourceOrganizeImports
};

/* Ключевое слово Import-ом не подключается: см. справочник языка. */
const NON_IMPORT_IDENTIFIERS = new Set(KEYWORDS);

/**
 * Разобраны ли все модули, подключённые файлом.
 *
 * Пока хоть один Import не разрешился, удалять нельзя: неизвестный модуль мог
 * объявлять как раз то имя, по которому соседний импорт кажется лишним.
 */
export function rslImportContextIsComplete(
    module: IIndexedModule,
    index: WorkspaceIndex
): boolean {
    if (!index.areImportsEnabled) {
        return false;
    }

    if (collectRslImports(module).length === 0) {
        return false;
    }

    /*
     * Полнота — у общего контекста, по каждому Import отдельно.
     *
     * Прежде здесь спрашивали прочитанные модели по базовому имени:
     * порядка поиска они не знают, и цепочку за Import не проходят —
     * а имя, которым соседний Import оправдан, может лежать как раз
     * там.
     */
    const context = resolveRslImportContext(index, module.uri);

    return context.directImports.length > 0 &&
        context.directImports.every(isRslDirectImportComplete);
}

/**
 * Модули, чьи имена в файле нигде не встречаются.
 *
 * Считается тем же способом, что и предупреждение unused-import, чтобы
 * действие и Problems не расходились: разница между «подчёркнуто» и «удалено»
 * была бы худшим сортом неожиданности.
 */
export function findUnusedRslImports(
    module: IIndexedModule,
    index: WorkspaceIndex,
    /*
     * Каталог прикладных модулей, если вызывающий им располагает.
     *
     * Без него `Import PTInter` выглядит ненайденным файлом, и полнота
     * контекста считается не про то. Действие от этого не портится — оно
     * ошибается в безопасную сторону и просто ничего не удаляет, — но
     * совпадать с Problems перестаёт. Контекст действий каталога пока не
     * несёт, и тащить его через весь реестр ради этого не стоит: параметр
     * оставлен готовым.
     */
    platformModules?: PlatformModuleCatalog
): Set<string> {
    const resolver = new RslScopeResolver(index, undefined, platformModules);
    const context = prepareUnusedImports(module, index, resolver);

    scanImportUsage(module, index, resolver, context);

    return new Set(
        findUnusedImportInfos(module, index, context)
            .map(info => importKey(info.reference.moduleName))
    );
}

/**
 * Имена, которые файл использует, но не подключает.
 *
 * В счёт идут только однозначные: имя, объявленное в двух модулях, подключать
 * за пользователя нельзя — выбор между ними и есть решение, которое он должен
 * принять сам.
 */
export function findMissingRslImports(
    module: IIndexedModule,
    index: WorkspaceIndex,
    isCancelled: () => boolean
): string[] {
    if (!index.areImportsEnabled) {
        return [];
    }

    const resolver = new RslScopeResolver(index);
    const known = new Set(
        index.getImportedModules(module.uri).map(item => item.uri)
    );

    known.add(module.uri);

    const seen = new Set<string>();
    const found = new Map<string, string>();

    for (const token of module.lex.tokens) {
        if (isCancelled()) {
            return [];
        }

        if (token.kind !== "identifier") {
            continue;
        }

        const name = normalizeIdentifier(token.value);

        if (
            seen.has(name) ||
            NON_IMPORT_IDENTIFIERS.has(name) ||
            resolver.resolveAt(module.uri, module.symbolTree, token.start)
        ) {
            continue;
        }

        seen.add(name);

        const candidates = index.catalog
            .modulesExporting(token.value)
            .filter(uri => !known.has(uri));

        if (candidates.length !== 1) {
            continue;
        }

        found.set(index.getImportNameForUri(candidates[0]), name);
    }

    return [...found.keys()]
        .map(item => matchImportSpelling(module, item))
        .sort();
}

/**
 * Разделитель пути — такой же, как у остальных Import файла.
 *
 * Вставить `a/b` в файл, где всё написано через обратный слеш, значит оставить
 * после себя две разные записи одного и того же.
 */
function matchImportSpelling(module: IIndexedModule, name: string): string {
    const backslash = module.imports.some(item => item.includes("\\"));
    const slash = module.imports.some(item => item.includes("/"));

    return backslash || (!slash && name.includes("/"))
        ? name.replace(/\//gu, "\\")
        : name;
}

/* ── Сами действия ──────────────────────────────────────────────────────── */

function hasImports(context: IRslRefactorContext): boolean {
    return collectRslImports(context.module).length > 0;
}

/** Правка по плану; undefined — менять нечего или порядок не сохранить. */
function edit(
    context: IRslRefactorContext,
    plan: Parameters<typeof planRslImports>[1]
): WorkspaceEdit | undefined {
    let edits = planRslImports(context.module, plan);

    if (!plan.sort ||
        !importOrderIsSafe(context.module, context.index, edits)) {
        if (plan.sort) {
            edits = planRslImports(
                context.module,
                { ...plan, sort: false, dedupe: true }
            );
        }

        if (!importOrderIsKept(context.module, edits)) {
            return undefined;
        }
    }

    return edits.length > 0 ? singleFileEdit(context.module, edits) : undefined;
}

export const sortImportsRefactor: IRslRefactor = {
    id: "imports.sort",
    kind: RSL_IMPORT_ACTION_KINDS.sort,
    applies: context => hasImports(context)
        ? [{ title: "RSL: отсортировать Import и убрать повторы" }]
        : [],
    resolve: context => edit(context, { sort: true })
};

export const removeUnusedImportsRefactor: IRslRefactor = {
    id: "imports.removeUnused",
    kind: RSL_IMPORT_ACTION_KINDS.removeUnused,
    /*
     * Полнота контекста проверяется уже здесь: она стоит одного обхода списка
     * Import, а показывать действие, которое откажется работать, нечестно.
     */
    applies: context => rslImportContextIsComplete(context.module, context.index)
        ? [{ title: "RSL: удалить неиспользуемые Import" }]
        : [],
    resolve: context => {
        if (!rslImportContextIsComplete(context.module, context.index)) {
            return undefined;
        }

        const remove = findUnusedRslImports(context.module, context.index);

        return remove.size > 0 ? edit(context, { remove }) : undefined;
    }
};

/**
 * «Убрать все Import, приходящие через другие».
 *
 * Полноты контекста не ждёт: лишним Import делает доказанный путь к модулю, а
 * ненайденный сосед этого пути не отменяет. См. findRedundantImports.
 */
export const removeRedundantImportsRefactor: IRslRefactor = {
    id: "imports.removeRedundant",
    kind: RSL_IMPORT_ACTION_KINDS.removeRedundant,
    applies: context => collectRslImports(context.module).length > 1
        ? [{ title: "RSL: убрать Import, приходящие через другие модули" }]
        : [],
    resolve: removeRedundantImports
};

/**
 * То же с лампочки: на подсказке redundant-import предлагается убрать сразу
 * все такие Import файла, когда их больше одного.
 *
 * Дешёвая проверка идёт первой: курсор обязан стоять на имени модуля.
 */
export const removeRedundantImportsFixRefactor: IRslRefactor = {
    id: "imports.removeRedundantFix",
    kind: CodeActionKind.QuickFix,
    applies: context => {
        const inside = (range: { start: number; end: number }): boolean =>
            range.start <= context.start && context.start <= range.end;

        if (!context.index.areImportsEnabled ||
            !GetImportDefinitionTargetsFromTokens(context.module.lex.tokens)
                .some(inside)) {
            return [];
        }

        const found = findRedundantImports(
            context.module,
            new RslScopeResolver(context.index)
        );

        return found.length > 1 && found.some(item => inside(item.reference))
            ? [{ title: `Удалить все такие Import в файле (${found.length})` }]
            : [];
    },
    resolve: removeRedundantImports
};

function removeRedundantImports(
    context: IRslRefactorContext
): WorkspaceEdit | undefined {
    const remove = redundantImportKeys(context);

    return remove.size > 0 ? edit(context, { remove }) : undefined;
}

function redundantImportKeys(context: IRslRefactorContext): Set<string> {
    return context.index.areImportsEnabled
        ? new Set(
            findRedundantImports(
                context.module,
                new RslScopeResolver(context.index)
            ).map(item => importKey(item.reference.moduleName))
        )
        : new Set();
}

export const addMissingImportsRefactor: IRslRefactor = {
    id: "imports.addMissing",
    kind: RSL_IMPORT_ACTION_KINDS.addMissing,
    applies: context => context.index.areImportsEnabled
        ? [{ title: "RSL: добавить недостающие Import" }]
        : [],
    resolve: context => {
        const add = findMissingRslImports(
            context.module,
            context.index,
            context.isCancelled
        );

        return add.length > 0 ? edit(context, { add }) : undefined;
    }
};

export const organizeImportsRefactor: IRslRefactor = {
    id: "imports.all",
    kind: RSL_IMPORT_ACTION_KINDS.all,
    applies: context => context.index.areImportsEnabled
        ? [{ title: "RSL: привести Import в порядок" }]
        : [],
    resolve: context => {
        const complete = rslImportContextIsComplete(
            context.module,
            context.index
        );

        /*
         * Порядок шагов задан смыслом. Добавленное только что не может быть
         * лишним, поэтому добавление идёт первым; сортировка ставит новые
         * строки на место в том же проходе.
         */
        return edit(context, {
            sort: true,
            add: findMissingRslImports(
                context.module,
                context.index,
                context.isCancelled
            ),
            remove: complete
                ? findUnusedRslImports(context.module, context.index)
                : undefined
        });
    }
};

export const RSL_IMPORT_REFACTORS: readonly IRslRefactor[] = [
    organizeImportsRefactor,
    sortImportsRefactor,
    removeUnusedImportsRefactor,
    removeRedundantImportsRefactor,
    removeRedundantImportsFixRefactor,
    addMissingImportsRefactor
];
