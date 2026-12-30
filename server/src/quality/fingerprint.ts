import { createHash } from "crypto";
import type { Range } from "vscode-languageserver";

import { fullUnitName, unitNodeAt } from "../analysis/codeUnits";
import { offsetInModule } from "../core/documentPosition";
import { normalizeIdentifier } from "../parsing/lexer";
import type { IIndexedModule } from "../workspaceIndex";
import { publicLines } from "./hiddenStrings";

/**
 * Постоянные номера замечаний: по ним отчёты сравнивают между собой.
 *
 * Номер складывается из файла, макроса, правила и текста строки, а одинаковые
 * строки одного макроса различаются порядком. Поэтому его не меняют ни правки
 * выше по файлу, ни такая же строка в соседнем макросе, а отчёт об одном
 * макросе даёт те же номера, что и отчёт о файле. Текст сообщения в него не
 * входит: там бывают числа, которые меняются от правки к правке.
 */
export function fingerprintFindings(
    file: string,
    module: IIndexedModule | undefined,
    findings: ReadonlyArray<{ rule: string; range: Range }>,
    hideStrings = false
): string[] {
    /*
     * Без паролей: номер уходит наружу, а короткий пароль по нему подбирают.
     * Поэтому и со скрытыми строками номера другие.
     */
    const lines = module ? publicLines(module, hideStrings) : [];
    const seen = new Map<string, number>();
    const result: string[] = new Array(findings.length);
    const order = findings.map((_, at) => at).sort((left, right) => {
        const { start: first } = findings[left].range;
        const { start: second } = findings[right].range;

        return first.line - second.line || first.character - second.character;
    });

    for (const at of order) {
        const { rule, range } = findings[at];
        const code = (lines[range.start.line] || "")
            .replace(/\s+/gu, " ").trim();
        const key = [file, ownerOf(module, range), rule, code].join("\n");
        const number = seen.get(key) || 0;

        seen.set(key, number + 1);
        result[at] = createHash("sha256")
            .update(`${key}\n${number}`)
            .digest("hex")
            .slice(0, 32);
    }

    return result;
}

/** Макрос или класс, в котором замечание: `склад.добавить`; пусто — файл. */
function ownerOf(
    module: IIndexedModule | undefined, { start }: Range
): string {
    const root = module?.syntax.root;
    const unit = module && root &&
        unitNodeAt(root, offsetInModule(module, start));

    return unit ? normalizeIdentifier(fullUnitName(root!, unit)) : "";
}
