import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Блоки, тело которых может не выполниться.
 */

/**
 * Конструкции, тело которых может не выполниться.
 *
 * WITH сюда не входит: он выполняется всегда. Тело WHILE и FOR может не
 * выполниться ни разу, поэтому они условные наравне с IF.
 */
const CONDITIONAL_NODE_KINDS: ReadonlySet<string> = new Set([
    "IfStatement",
    "ElseIfClause",
    "ElseClause",
    "WhileStatement",
    "ForStatement",
    "OnErrorClause"
]);

/*
 * Диапазоны условных блоков считаются один раз на модуль: они нужны каждому
 * присваиванию, а дерево неизменяемо.
 */
const conditionalRangesByModule = new WeakMap<
    IIndexedModule,
    readonly { start: number; end: number }[]
>();

export function getConditionalRanges(
    module: IIndexedModule
): readonly { start: number; end: number }[] {
    let result = conditionalRangesByModule.get(module);

    if (!result) {
        const ranges: { start: number; end: number }[] = [];
        const visit = (node: IRslSyntaxNode): void => {
            if (CONDITIONAL_NODE_KINDS.has(node.kind)) {
                ranges.push({ start: node.start, end: node.end });
            }
            node.children.forEach(visit);
        };

        visit(module.syntax.root);
        ranges.sort((left, right) => left.start - right.start);
        result = Object.freeze(ranges);
        conditionalRangesByModule.set(module, result);
    }

    return result;
}

/** Самый внутренний из диапазонов, содержащих offset. */
export function innermostRange(
    ranges: readonly { start: number; end: number }[],
    offset: number
): { start: number; end: number } | undefined {
    /*
     * Диапазоны отсортированы по началу, поэтому кандидаты — префикс до первого
     * начинающегося после offset, а самый внутренний из них — последний
     * содержащий. Граница префикса ищется двоичным поиском, дальше идём назад.
     *
     * Прежде префикс просматривался с начала, и для правки в конце файла это
     * означало обход почти всех диапазонов — на каждое присваивание. В профиле
     * диагностики эта строка была одной из самых дорогих.
     */
    let low = 0;
    let high = ranges.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (ranges[middle].start <= offset) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    for (let index = low - 1; index >= 0; index--) {
        if (offset <= ranges[index].end) {
            return ranges[index];
        }
    }

    return undefined;
}
