/**
 * Самый внутренний из вложенных участков в этом месте файла — или все, что
 * его окружают.
 *
 * Чей это код — спрашивают о каждом сообщении, а макросов в файле сотни:
 * перебор на каждый вопрос рос бы вместе с произведением. Здесь участки
 * раскладываются один раз, а ответ стоит двоичного поиска.
 */

interface IOffsets {
    start: number;
    end: number;
}

export type InnermostAt<T> = (offset: number) => T | undefined;

/** Участки либо вложены друг в друга, либо не пересекаются. */
export function innermostOf<T extends IOffsets>(
    ranges: readonly T[],
    /** Считать ли своим место сразу за концом: там бывает курсор. */
    withEnd = false
): InnermostAt<T> {
    const { sorted, find } = nestingOf(ranges, withEnd);

    return offset => sorted[find(offset)];
}

/** Все участки вокруг места: внутренний первым. */
export function enclosingOf<T extends IOffsets>(
    ranges: readonly T[]
): (offset: number) => T[] {
    const { sorted, parents, find } = nestingOf(ranges, false);

    return offset => {
        const result: T[] = [];

        for (let at = find(offset); at >= 0; at = parents[at]) {
            result.push(sorted[at]);
        }

        return result;
    };
}

interface INesting<T> {
    /** По началу; объемлющий раньше вложенного. */
    sorted: readonly T[];
    /** Для каждого участка — объемлющий; -1 — его нет. */
    parents: readonly number[];
    /** Самый внутренний в этом месте; -1 — его нет. */
    find(offset: number): number;
}

function nestingOf<T extends IOffsets>(
    ranges: readonly T[], withEnd: boolean
): INesting<T> {
    const sorted = [...ranges].sort((left, right) =>
        left.start - right.start || right.end - left.end);
    const parents: number[] = [];
    let outer = -1;

    sorted.forEach(({ start, end }, at) => {
        while (outer >= 0 &&
            (sorted[outer].end < end || sorted[outer].end <= start)) {
            outer = parents[outer];
        }

        parents.push(outer);
        outer = at;
    });

    const find = (offset: number): number => {
        let low = 0;
        let high = sorted.length;

        while (low < high) {
            const middle = (low + high) >>> 1;

            if (sorted[middle].start <= offset) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        let at = low - 1;

        /* Начавшийся последним либо содержит место, либо уже кончился. */
        while (at >= 0 && (withEnd
            ? sorted[at].end < offset : sorted[at].end <= offset)) {
            at = parents[at];
        }

        return at;
    };

    return { sorted, parents, find };
}
