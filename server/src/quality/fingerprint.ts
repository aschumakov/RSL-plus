import { createHash } from "crypto";
import type { Range } from "vscode-languageserver";

import type { IIndexedModule } from "../workspaceIndex";
import { publicSource } from "./hiddenStrings";

/**
 * Постоянные номера замечаний: по ним отчёты сравнивают между собой.
 *
 * Номер складывается из файла, правила и текста строки, а одинаковые строки
 * различаются порядком. Правки выше по файлу его не меняют. Текст сообщения
 * в него не входит: там бывают числа, которые меняются от правки к правке.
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
    const lines = module
        ? publicSource(module, hideStrings).split(/\r\n|\r|\n/u)
        : [];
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
        const key = [file, rule, code].join("\n");
        const number = seen.get(key) || 0;

        seen.set(key, number + 1);
        result[at] = createHash("sha256")
            .update(`${key}\n${number}`)
            .digest("hex")
            .slice(0, 32);
    }

    return result;
}
