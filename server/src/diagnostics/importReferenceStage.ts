import {
    createImportReferenceScanner,
    type IRslImportReferenceScanner
} from "../execMacroDefinition";
import { IIndexedModule } from "../workspaceIndex";
import type { IRslDiagnosticStage } from "./stages";
import { createScanStage } from "./stages";

/** Ссылки на имена модулей — тем же порционным обходом, что и правила. */
export function createImportReferenceStage(
    module: IIndexedModule
): IRslDiagnosticStage {
    let scanner: IRslImportReferenceScanner | undefined;
    /* Сканер создаётся при первом шаге: план строится заранее. */
    const ensure = (): IRslImportReferenceScanner =>
        scanner ??= createImportReferenceScanner(module.lex.tokens);

    return createScanStage(
        () => ensure().tokens,
        (token, index) => ensure().step(token, index),
        () => {
            ensure().finish();
        }
    );
}
