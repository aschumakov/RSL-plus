import { CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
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
    /** Границы классов по возрастанию: см. rslEnclosingClassKey. */
    ranges: readonly IRslClassRange[];
}

interface IRslClassRange {
    start: number;
    end: number;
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
 * Внутри какого класса файла стоит эта точка; пусто — вне классов.
 *
 * Вопрос видимости: приватный член базы доступен внутри наследника и
 * недоступен снаружи, поэтому «откуда обращаются» — такая же часть условия,
 * как и имя класса. Ответ нужен ключом, а не символом: по нему различают
 * места обращения те, кто запоминает состав класса.
 *
 * Класс задаётся началом объявления — в пределах файла этого достаточно, а
 * одноимённые классы всё равно делают состав недоказуемым. Классы RSL не
 * вложены друг в друга, поэтому список плоский и поиск по нему двоичный:
 * имён после точки на большом файле тысячи, и обход дерева на каждое стоил
 * бы дороже самого вопроса.
 */
export function rslEnclosingClassKey(
    module: IIndexedModule,
    offset: number
): string {
    const ranges = classesOf(module).ranges;
    let low = 0;
    let high = ranges.length - 1;
    let found = "";

    while (low <= high) {
        const middle = (low + high) >> 1;
        const range = ranges[middle];

        if (offset < range.start) {
            high = middle - 1;
            continue;
        }

        /*
         * Последний класс, начавшийся не позже точки. Попала внутрь его
         * границ — он и объемлющий; не попала — точка лежит между классами.
         */
        if (offset <= range.end) {
            found = "@" + range.start;
        }

        low = middle + 1;
    }

    return found;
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
    const ranges: IRslClassRange[] = [];

    const visit = (symbol: RslSymbol): void => {
        if (symbol.kind === CompletionItemKind.Class) {
            const key = normalizeIdentifier(symbol.name);

            own.set(key, (own.get(key) || 0) + 1);
            ranges.push({
                start: symbol.range.start,
                end: symbol.range.end
            });
        }

        for (const child of symbol.children) {
            visit(child);
        }
    };

    visit(tree);
    ranges.sort((left, right) => left.start - right.start);

    return { own, ranges };
}
