import { lazy } from "./lazyModules";

let platformCatalog: import("../builtins/platformModuleCatalog").PlatformModuleCatalog |
    undefined;

/** Каталог модулей платформы: только перечень, без состава модулей. */
export function platformModules(): import("../builtins/platformModuleCatalog").PlatformModuleCatalog {
    if (!platformCatalog) {
        platformCatalog = new (lazy.platform().PlatformModuleCatalog)({
            log: () => undefined
        });
        platformCatalog.ensureModulesSync([]);
    }

    return platformCatalog;
}
