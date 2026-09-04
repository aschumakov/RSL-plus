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
interface IRslOwnClasses {
    /** Сколько классов с таким именем объявлено. */
    own: Map<string, number>;
    /** Имена, использованные как база: у них есть наследник. */
    bases: Set<string>;
}

const countsByModule = new WeakMap<IIndexedModule, IRslOwnClasses>();

export function countRslOwnClasses(
    module: IIndexedModule | undefined,
    className: string
): number {
    return module
        ? classesOf(module).own.get(normalizeIdentifier(className)) || 0
        : 0;
}

/**
 * Объявлен ли в файле класс, наследующий этот.
 *
 * Ответ решает, доказуемо ли отсутствие члена. RSL динамический:
 * параметр, объявленный базовым классом, получает объект наследника,
 * и обращение к члену наследника — обычное дело, а не ошибка. Вся
 * библиотека поставки так и написана: базу и наследников объявляют
 * рядом, в одном файле.
 */
export function hasRslDerivedClass(
    module: IIndexedModule | undefined,
    className: string
): boolean {
    return module
        ? classesOf(module).bases.has(normalizeIdentifier(className))
        : false;
}

function classesOf(module: IIndexedModule): IRslOwnClasses {
    let known = countsByModule.get(module);

    if (!known) {
        known = collectOwnClasses(module.symbolTree);
        countsByModule.set(module, known);
    }

    return known;
}

function collectOwnClasses(tree: RslSymbol): IRslOwnClasses {
    const own = new Map<string, number>();
    const bases = new Set<string>();

    const visit = (symbol: RslSymbol): void => {
        if (symbol.kind === CompletionItemKind.Class) {
            const key = normalizeIdentifier(symbol.name);

            own.set(key, (own.get(key) || 0) + 1);

            if (symbol.baseClassName) {
                bases.add(normalizeIdentifier(symbol.baseClassName));
            }
        }

        for (const child of symbol.children) {
            visit(child);
        }
    };

    visit(tree);

    return { own, bases };
}
