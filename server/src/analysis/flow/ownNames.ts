import {
    getChildrenByName,
    getScopeChain
} from "../../resolver/scopeLookup";
import type { IIndexedModule } from "../../workspaceIndex";
import type { ICodeUnit } from "../codeUnits";

/**
 * Объявлено ли имя в самом файле и видно ли оно из этого блока.
 *
 * Спрашивают редко — встретив RunError или Exit, — поэтому области ищутся по
 * первому вопросу.
 */
export function ownNamesOf(
    module: IIndexedModule,
    { node }: ICodeUnit
): (word: string) => boolean {
    let scopes: ReturnType<typeof getScopeChain> | undefined;

    return word => {
        scopes ||= getScopeChain(module.symbolTree, node.start);

        return scopes.some(scope => getChildrenByName(scope).has(word));
    };
}
