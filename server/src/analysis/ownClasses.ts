import { CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../lexer";
import type { IIndexedModule } from "../workspaceIndex";
import type { RslSymbol } from "../symbols/rslSymbol";

/**
 * Сколько классов с таким именем объявлено в файле.
 *
 * Нужно ровно для одного вывода: если больше одного — о каком из них речь,
 * неизвестно, и состав такого имени недоказуем. Проверка «такого члена нет»
 * обязана в этом случае молчать, а подсказка не имеет права выдавать состав
 * одного класса за состав другого.
 *
 * Живёт отдельно, потому что спрашивают это все: прежде счёт вёлся только у
 * проверки состава, и остальные о неоднозначности просто не знали.
 */

/**
 * Счёт по всему файлу — один обход на модель.
 *
 * Спрашивают про КАЖДОЕ имя класса, а обход дерева символов на файле в 440 КБ
 * стоит десятки микросекунд: проход проверки состава платил этим обходом за
 * каждый класс и каждую его базу. Модель на каждую версию файла новая, поэтому
 * устареть запомненное не может, а WeakMap отпускает её вместе с моделью.
 */
const countsByModule = new WeakMap<IIndexedModule, Map<string, number>>();

export function countRslOwnClasses(
    module: IIndexedModule | undefined,
    className: string
): number {
    if (!module) {
        return 0;
    }

    let counts = countsByModule.get(module);

    if (!counts) {
        counts = collectOwnClasses(module.symbolTree);
        countsByModule.set(module, counts);
    }

    return counts.get(normalizeIdentifier(className)) || 0;
}

function collectOwnClasses(tree: RslSymbol): Map<string, number> {
    const counts = new Map<string, number>();

    const visit = (symbol: RslSymbol): void => {
        if (symbol.kind === CompletionItemKind.Class) {
            const key = normalizeIdentifier(symbol.name);

            counts.set(key, (counts.get(key) || 0) + 1);
        }

        for (const child of symbol.children) {
            visit(child);
        }
    };

    visit(tree);

    return counts;
}
