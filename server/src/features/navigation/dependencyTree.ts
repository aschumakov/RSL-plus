import { collectRslImportClosure } from "../../indexing/importClosure";
import {
    resolveRslImportContext,
    type IRslDirectImport
} from "../../analysis/resolvedImportContext";
import type {
    PlatformModuleCatalog
} from "../../builtins/platformModuleCatalog";
import {
    moduleReferenceKey,
    rslModuleBaseName
} from "../../language/moduleName";
import {
    GetImportDefinitionTargetsFromTokens,
    GetMacroFileReferencesFromTokens
} from "../../execMacroDefinition";
import { rslLibraryLocation } from "../../builtins/platformPage";
import { sameUri } from "../../core/identity/uriKey";
import { rangeInModule } from "../../core/documentPosition";
import type { Range } from "vscode-languageserver";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    RslProjectIndexView,
    type IRslProjectDependent
} from "../../indexing/projectIndexView";
import type {
    IRslDependencyRequest,
    IRslDependencyNode
} from "../../../../shared/protocol/dependencies";

/**
 * Дерево зависимостей проекта.
 *
 * Import-граф у сервера был, а пользователю его видно не было: почему имя
 * доступно, чего не хватает и от чего зависит файл, приходилось выяснять
 * чтением кода. Здесь тот же граф отвечает по одному уровню за раз.
 *
 * Отвечает ЛЕНИВО, по узлу. Дерево проекта целиком не строится: на 6166 файлах
 * это тысячи узлов, из которых пользователь раскроет пять.
 */
export type {
    IRslDependencyNode,
    IRslDependencyRequest,
    RslDependencyState
} from "../../../../shared/protocol/dependencies";

export interface IRslDependencyEnvironment {
    index: WorkspaceIndex;
    /** Один вход к сведениям уровня проекта; создаётся по индексу. */
    view?: RslProjectIndexView;
    /**
     * Каталог прикладных модулей поставки.
     *
     * Нужен целиком, а не одним предикатом: вид узла берётся из общего
     * Import-контекста, и он же решает, что модуль поставки сильнее
     * файла проекта с тем же именем.
     */
    platformModules?: PlatformModuleCatalog;
}

/** Один уровень дерева. */
export function buildRslDependencyLevel(
    environment: IRslDependencyEnvironment,
    request: IRslDependencyRequest
): IRslDependencyNode[] {
    return request.direction === "dependents"
        ? dependentsOf(environment, request.uri)
        : dependenciesOf(environment, request);
}

function dependenciesOf(
    environment: IRslDependencyEnvironment,
    request: IRslDependencyRequest
): IRslDependencyNode[] {
    const index = environment.index;
    const module = index.getModule(request.uri);

    if (!module) {
        return [];
    }

    const ancestors = new Set(request.ancestors || []);
    /*
     * Разбор Import — общий. Панель тем и полезна, что показывает
     * ровно то, чем сервер пользуется сам: свой набор правил здесь
     * означал бы объяснение не про то.
     */
    const context = resolveRslImportContext(index, request.uri, {
        platformModules: environment.platformModules
    });
    const byKey = new Map<string, IRslDependencyNode>();

    for (const item of context.directImports) {
        const key = moduleReferenceKey(item.name);

        if (byKey.has(key)) {
            continue;
        }

        byKey.set(key, describe(environment, item, ancestors));
    }

    return [...byKey.values()].sort(byName);
}

/**
 * Узел дерева по прямому Import.
 *
 * Вид узла — это kind контекста, слово в слово: прикладной модуль,
 * неоднозначное имя, ненайденный файл, найденный файл. Отдельный вид
 * «файл есть, но ещё не прочитан» контекст называет полнотой этого
 * Import, и панели он важен: раскрывать такой узел пока нечего.
 */
function describe(
    { index, platformModules }: IRslDependencyEnvironment,
    item: IRslDirectImport,
    ancestors: ReadonlySet<string>
): IRslDependencyNode {
    const name = item.name;

    if (item.kind === "platform") {
        return {
            name,
            state: "platform",
            pageUri: platformModules && rslLibraryLocation(
                platformModules.moduleKey(name)
            )?.uri
        };
    }

    if (item.kind === "ambiguous") {
        return { name, state: "ambiguous" };
    }

    const own = item.uri ? index.getModule(item.uri) : undefined;

    if (!item.uri || !own) {
        return {
            name,
            uri: item.uri,
            state: item.kind === "missing" ? "missing" : "unloaded"
        };
    }

    const cycle = ancestors.has(own.uri);

    return {
        name,
        uri: own.uri,
        state: "resolved",
        cycle: cycle || undefined,
        expandable: !cycle && own.imports.length > 0
    };
}

/**
 * Кто зависит от файла — по всему проекту.
 *
 * Спрашивается каталог, а не граф загруженных модулей: при обычном режиме
 * индексации значительная часть проекта в память не загружена, и ответ по
 * графу зависел бы от того, что успела прочитать фоновая индексация.
 *
 * Совпадения имён мало. `a/lib.mac` и `b/lib.mac` — разные модули, и путь
 * в Import написан именно затем, чтобы их различить. Поэтому каждое
 * НАПИСАНИЕ ссылки разрешается тем же каталогом файлов, что и обычное
 * разрешение имён, и в зависимые попадает только тот, чья ссылка ведёт
 * ровно в этот файл. Неоднозначная ссылка не приписывается никому: выбрать
 * за пользователя один из двух одноимённых модулей значит соврать.
 *
 * Перебор сужен обратным индексом каталога: берутся только те написания,
 * у которых базовое имя совпадает с именем файла.
 */
function dependentsOf(
    environment: IRslDependencyEnvironment,
    uri: string
): IRslDependencyNode[] {
    const importers = collectDependents(environment, uri);
    const expandable = (item: string): boolean =>
        collectDependents(environment, item).length > 0;

    return importers
        .map((item): IRslDependencyNode => ({
            name: moduleNameOfUri(item.uri),
            uri: item.uri,
            /*
             * Неоднозначная ссылка помечается, а не прячется: файл
             * действительно среди её кандидатов, но который из них
             * имелся в виду — не знает никто.
             */
            state: item.ambiguous
                ? ("ambiguous" as const)
                : ("resolved" as const),
            expandable: expandable(item.uri)
        }))
        .concat(viewOf(environment).launchersOf(uri)
            .filter(item => !importers.some(known => sameUri(known.uri, item)))
            .map(item => ({
                name: moduleNameOfUri(item),
                uri: item,
                state: "launch" as const,
                expandable: expandable(item)
            })))
        .sort(byName);
}

/**
 * Один вход к сведениям проекта на этот индекс.
 *
 * Сам вход состояния не держит, но создавать его на каждый узел дерева
 * незачем: узлов на большом проекте тысячи.
 */
const viewByIndex = new WeakMap<WorkspaceIndex, RslProjectIndexView>();

function viewOf(
    environment: IRslDependencyEnvironment
): RslProjectIndexView {
    if (environment.view) {
        return environment.view;
    }

    let view = viewByIndex.get(environment.index);

    if (!view) {
        view = new RslProjectIndexView(environment.index);
        viewByIndex.set(environment.index, view);
    }

    return view;
}

function collectDependents(
    environment: IRslDependencyEnvironment,
    uri: string
): IRslProjectDependent[] {
    return viewOf(environment).dependentsOf(uri);
}

/**
 * Точное место, где написан Import этого модуля.
 *
 * Ищет общий разбор директив, а не поиск подстроки: имя модуля
 * запросто встречается в комментарии или в вызове раньше самой
 * директивы, и переход уводил бы не туда. Строковую форму и путь
 * общий разбор понимает сам.
 */
export function findRslImportRange(
    environment: IRslDependencyEnvironment,
    uri: string,
    moduleName: string,
    /* Куда ведёт узел дерева, если это уже известно. */
    targetUri?: string
): Range | undefined {
    const module = environment.index.getModule(uri);

    if (!module) {
        return undefined;
    }

    const wanted = rslModuleBaseName(moduleName);
    /*
     * Если известен сам файл, директива выбирается по разрешению: в
     * одном файле бывают обе ссылки — `a/lib.mac` и `b/lib.mac`, — и по
     * базовому имени они неразличимы.
     */
    const wantedUri = targetUri ||
        resolvedUriOf(environment, moduleName);
    let fallback: Range | undefined;

    for (const target of GetImportDefinitionTargetsFromTokens(
        module.lex.tokens as never
    )) {
        if (rslModuleBaseName(target.moduleName) !== wanted) {
            continue;
        }

        const range = rangeInModule(
            module,
            target.nameStart,
            target.nameEnd
        );

        if (!wantedUri) {
            return range;
        }

        const resolved = environment.index.resolveWorkspaceFile(
            target.moduleName
        );

        if (resolved.kind === "resolved" && sameUri(resolved.value, wantedUri)) {
            return range;
        }

        /* Ссылка того же имени, но в другой файл: годится лишь как запас. */
        fallback = fallback || range;
    }

    return fallback || launchRange(module, wanted);
}

/** Имя файла в ExecMacroFile: Import этого модуля здесь нет. */
function launchRange(
    module: IIndexedModule,
    wanted: string
): Range | undefined {
    const found = GetMacroFileReferencesFromTokens(module.lex.tokens as never)
        .find(item => rslModuleBaseName(item.value) === wanted);

    return found && rangeInModule(module, found.start, found.end);
}

/**
 * Путь от одного модуля к другому по Import.
 *
 * Обход вширь: показывается кратчайший путь — по нему понятнее всего, почему
 * имя вообще видно.
 */
export function findRslDependencyPath(
    index: WorkspaceIndex,
    fromUri: string,
    toUri: string
): string[] {
    if (fromUri === toUri) {
        return [fromUri];
    }

    const previous = new Map<string, string>([[fromUri, ""]]);
    const queue = [fromUri];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];
        const direct = collectRslImportClosure(index, current, {
            directOnly: true
        });

        for (const module of direct.modules) {
            if (previous.has(module.uri)) {
                continue;
            }

            previous.set(module.uri, current);

            if (module.uri === toUri) {
                return restore(previous, fromUri, toUri);
            }

            queue.push(module.uri);
        }
    }

    return [];
}

function restore(
    previous: ReadonlyMap<string, string>,
    fromUri: string,
    toUri: string
): string[] {
    const path = [toUri];

    while (path[0] !== fromUri) {
        const step = previous.get(path[0]);

        if (!step) {
            return [];
        }

        path.unshift(step);
    }

    return path;
}

/** Куда разрешается написанная ссылка; пусто, если неоднозначно. */
function resolvedUriOf(
    environment: IRslDependencyEnvironment,
    moduleName: string
): string {
    const resolved = environment.index.resolveWorkspaceFile(moduleName);

    return resolved.kind === "resolved" ? resolved.value : "";
}

function moduleNameOfUri(uri: string): string {
    const slash = uri.lastIndexOf("/");
    const name = slash < 0 ? uri : uri.slice(slash + 1);

    return name.toLowerCase().endsWith(".mac") ? name.slice(0, -4) : name;
}

function byName(left: IRslDependencyNode, right: IRslDependencyNode): number {
    return left.name.localeCompare(right.name);
}
