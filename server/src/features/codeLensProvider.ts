import type { CodeLens } from "vscode-languageserver";

import type { RslProjectLinks } from "../analysis/projectLinks";
import { findRslUsages, type IRslUsage } from "../analysis/projectUsage";
import { positionAtOffset } from "../core/documentPosition";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Строка над объявлением: сколько раз его используют.
 *
 * По всему проекту — из графа ссылок, который сервер считает в фоне. Обычный
 * поиск здесь не годится: одно объявление стоит ему от 40 мс до 3,4 с, а
 * редактор спрашивает сразу все объявления файла. Пока граф не посчитан,
 * счёт идёт по одному файлу, и строка так и говорит.
 *
 * Сама строка выключена по умолчанию: постоянный текст над каждым Macro мешает
 * читать код тем, кто его не просил.
 */

export const RSL_SHOW_REFERENCES_COMMAND = "rsl.showReferences";
export const RSL_SHOW_CALL_HIERARCHY_COMMAND = "rsl.showCallHierarchy";

export function buildRslCodeLenses(
    module: IIndexedModule,
    /** Ссылки проекта, если граф сверен. */
    links?: RslProjectLinks
): CodeLens[] {
    return findRslUsages(module, links).flatMap(usage => {
        const position = positionAtOffset(
            module.lex.lineStarts,
            usage.symbol.selectionRange.start
        );
        const range = { start: position, end: position };
        const argument = [module.uri, position];

        return [{
            range,
            command: {
                title: usageTitle(usage),
                command: RSL_SHOW_REFERENCES_COMMAND,
                arguments: argument
            }
        }, {
            range,
            command: {
                title: "кто вызывает",
                command: RSL_SHOW_CALL_HIERARCHY_COMMAND,
                arguments: argument
            }
        }];
    });
}

function usageTitle({ uses, callers, files, unused }: IRslUsage): string {
    if (unused) {
        return unused;
    }

    if (files !== undefined) {
        return "использований в проекте: " + uses + ", файлов: " + files;
    }

    return uses === 0
        ? "в этом файле не встречается"
        : "вхождений в файле: " + uses +
            (callers > 0 ? ", процедур: " + callers : "");
}
