import type { RslSemanticState } from "../analysis/semanticState";
import type { BuiltinCatalog } from "../builtins/builtinSymbol";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import type { WorkspaceIndex } from "../workspaceIndex";
import type { RslResolverParts } from "./resolverParts";

/**
 * Часть резолвера.
 *
 * Общее у всех частей одно: индекс, встроенные объявления, каталог платформы и
 * модель актуальности. Друг друга части зовут через parts — имена, классы и
 * типы зависят друг от друга по кругу.
 */
export abstract class RslResolverPart {
    protected readonly index: WorkspaceIndex;
    protected readonly builtins: BuiltinCatalog;
    protected readonly platformModules: PlatformModuleCatalog | undefined;
    protected readonly state: RslSemanticState;

    constructor(protected readonly parts: RslResolverParts) {
        this.index = parts.index;
        this.builtins = parts.builtins;
        this.platformModules = parts.platformModules;
        this.state = parts.state;
    }
}
