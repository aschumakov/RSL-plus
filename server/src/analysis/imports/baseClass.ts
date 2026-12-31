/*
 * Какой из одноимённых классов назван предком: одно правило для редактора,
 * F2, проверок и командной строки.
 *
 * Данные у каждого свои: редактор знает проект по каталогу, командная строка
 * — по записям индекса. Порядок же один: области вокруг самого класса, его
 * файл, Import по порядку, затем то, что приносит подключивший файл.
 */

import { platformClass } from "../../builtins/platformReference";

export interface IRslBaseClassSearch<T> {
    /** Имя предка, как оно написано в наследнике. */
    name: string;
    /** Классы с этим именем, кроме самого наследника. */
    named: readonly T[];
    /** Области вокруг наследника, от ближней к самому файлу. */
    scopes: readonly (string | number)[];
    /** В какой области стоит класс; undefined — в другом файле. */
    scopeOf(item: T): string | number | undefined;
    /** Открытый класс верхнего уровня: другие файлы видят только такие. */
    isOpen(item: T): boolean;
    fileOf(item: T): string;
    /** Файл наследника и его Import: в этом порядке код ищет имена. */
    searchOrder(): Iterable<string>;
    /** Откуда берут это имя файлы, подключившие наследника. */
    fromImporters(): readonly string[];
    /**
     * Через Import предка не нашлось: довольно ли одного имени.
     *
     * Дереву наследования — да: показать класс с оговоркой лучше, чем
     * потерять. Переименованию и проверкам нужна связь, а не совпадение.
     */
    byNameAlone: boolean;
}

export interface IRslBaseClass<T> {
    /** Предок, если известно, какой именно. */
    found?: T;
    /** Один из этих, но какой — не видно. */
    doubtful: readonly T[];
}

export function findRslBaseClass<T>(
    search: IRslBaseClassSearch<T>
): IRslBaseClass<T> {
    const { named, fileOf } = search;

    for (const scope of search.scopes) {
        const near = named.find(item => search.scopeOf(item) === scope);

        if (near) {
            return { found: near, doubtful: [] };
        }
    }

    const open = named.filter(item =>
        search.scopeOf(item) === undefined && search.isOpen(item));

    if (open.length === 0) {
        return { doubtful: [] };
    }

    /* Имя платформы без Import — это класс платформы, а не тёзка в проекте. */
    const isPlatform = platformClass(search.name) !== undefined;

    if (open.length === 1 && search.byNameAlone && !isPlatform) {
        return { found: open[0], doubtful: [] };
    }

    for (const file of search.searchOrder()) {
        const imported = open.find(item => fileOf(item) === file);

        if (imported) {
            return { found: imported, doubtful: [] };
        }
    }

    const owners = new Set(search.fromImporters());
    const brought = open.filter(item => owners.has(fileOf(item)));

    if (brought.length === 1) {
        return { found: brought[0], doubtful: [] };
    }

    return {
        doubtful: brought.length > 0
            ? brought
            : search.byNameAlone && !isPlatform ? open : []
    };
}
