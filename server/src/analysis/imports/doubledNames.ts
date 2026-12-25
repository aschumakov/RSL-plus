/*
 * Имена, объявленные сразу в нескольких подключённых модулях.
 *
 * По ним видно, где порядок Import решает, какая процедура сработает.
 */

import { normalizeIdentifier } from "../../parsing/lexer";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule } from "../../workspaceIndex";

export interface IRslNamedModule {
    module: IIndexedModule;
    /** Имя, как оно написано в этом модуле. */
    name: string;
}

/** Публичные имена, объявленные больше чем в одном из этих модулей. */
export function findDoubledNames(
    modules: readonly IIndexedModule[],
    accept: (symbol: RslSymbol) => boolean = () => true
): Map<string, IRslNamedModule[]> {
    const first = new Map<string, IRslNamedModule>();
    const doubled = new Map<string, IRslNamedModule[]>();

    for (const module of modules) {
        for (const symbol of module.symbolTree.children) {
            if (symbol.isPrivate || !accept(symbol)) {
                continue;
            }

            const name = normalizeIdentifier(symbol.name);
            const known = first.get(name);

            if (!known) {
                first.set(name, { module, name: symbol.name });
                continue;
            }

            const list = doubled.get(name) || [known];

            if (!list.some(value => value.module === module)) {
                list.push({ module, name: symbol.name });
                doubled.set(name, list);
            }
        }
    }

    return doubled;
}
