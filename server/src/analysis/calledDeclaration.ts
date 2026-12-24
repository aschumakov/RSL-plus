import {
    RSL_BUILTIN_URI,
    RslScopeResolver
} from "../scopeResolver";
import {
    type IIndexedModule,
    type IIndexedSymbol,
    WorkspaceIndex
} from "../workspaceIndex";

/**
 * Какое объявление стоит за именем: то же, куда ведёт переход к объявлению.
 *
 * Свойства вызова — меняет ли он аргумент, прерывает ли процедуру — зависят
 * от того, что на самом деле вызвано. Пока проверки и рефакторинги искали
 * объявление по имени сами, `Change(a)` получал свойства одноимённого метода
 * постороннего класса, а унаследованный `RunError` считался встроенным.
 */

const resolvers = new WeakMap<WorkspaceIndex, RslScopeResolver>();
/** Когда о проекте ничего не известно: видно только сам файл. */
let alone: WorkspaceIndex | undefined;

function resolverOf(index: WorkspaceIndex): RslScopeResolver {
    let resolver = resolvers.get(index);

    if (!resolver) {
        resolver = new RslScopeResolver(index);
        resolvers.set(index, resolver);
    }

    return resolver;
}

/** Имя без точки: переменная, процедура, метод своего класса, встроенное. */
export function visibleDeclaration(
    module: IIndexedModule,
    name: string,
    offset: number,
    index: WorkspaceIndex = alone ||= new WorkspaceIndex()
): IIndexedSymbol | undefined {
    return resolverOf(index)
        .resolveName(module.uri, module.symbolTree, name, offset);
}

/** То же, но встроенное — undefined: объявления в проекте у него нет. */
export function projectDeclaration(
    module: IIndexedModule,
    name: string,
    offset: number,
    index?: WorkspaceIndex
): IIndexedSymbol | undefined {
    const found = visibleDeclaration(module, name, offset, index);

    return found?.uri === RSL_BUILTIN_URI ? undefined : found;
}
