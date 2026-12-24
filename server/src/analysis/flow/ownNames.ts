import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { projectDeclaration } from "../calledDeclaration";
import type { ICodeUnit } from "../codeUnits";

/**
 * Объявлено ли имя, видимое из этого блока, в проекте: в файле, в базовом
 * классе или в подключённом модуле. `RunError` из tools.mac — его процедура,
 * не встроенная.
 */
export function ownNamesOf(
    module: IIndexedModule,
    { node }: ICodeUnit,
    index?: WorkspaceIndex
): (word: string) => boolean {
    return word =>
        projectDeclaration(module, word, node.end - 1, index) !== undefined;
}
