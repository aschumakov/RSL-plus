import { readFullDeclarations, type RslCliCatalog } from "../../indexing/projectCatalog";
import { signature } from "../declarations";
import { lazy } from "../lazyModules";
import type { IRslQueryArguments } from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";
import { requireGraph, type ReferenceSession, withReferences } from "../referenceSession";
import { flatten } from "./definitions";

/**
 * Команда unused: какие процедуры, методы и классы файла никто не вызывает.
 *
 * Считает тот же код, что и строка над объявлением в редакторе.
 */
export function unused(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    file: string,
    session?: ReferenceSession
): Promise<IQueryAnswer> {
    return withReferences(args, catalog, session, async search => {
        const project = search.project();
        const graph = await requireGraph(search);
        const module = project.open(file);
        const usages = lazy.projectUsage()
            .findRslUsages(module, project.links(graph), true);
        const names = new Map(
            flatten(readFullDeclarations(file)?.declarations || [])
                .map(item => [item.declaration.selectionStart, item])
        );
        const found = usages.filter(item => item.unused);
        const lines = found.map(({ symbol, unused: note, certain }): IQueryLine & {
            certain: boolean;
        } => {
            const item = names.get(symbol.selectionRange.start);
            const at = item?.path.lastIndexOf(".") ?? -1;

            return {
                file: catalog.relative(file),
                line: (item?.declaration.startLine ?? 0) + 1,
                name: symbol.name,
                text: item
                    ? signature(item.declaration, at > 0
                        ? { name: item.path.slice(0, at) }
                        : undefined)
                    : symbol.name,
                note: certain ? undefined : note,
                certain: certain === true
            };
        });
        const sure = lines.filter(line => line.certain).length;

        return {
            summary: [
                catalog.relative(file) + ": процедур, методов и классов " +
                usages.length + ", без единого вызова в проекте " + lines.length +
                (lines.length > sure
                    ? " (имя больше нигде не встречается у " + sure + ")"
                    : ""),
                "вызовы из ядра RS-Bank и по имени, собранному на ходу, не видны"
            ],
            lines: [
                ...lines.filter(line => line.certain),
                ...lines.filter(line => !line.certain)
            ].map(({ certain: _certain, note, ...line }) => ({
                ...line, text: line.text + (note ? "  — " + note : "")
            }))
        };
    });
}
