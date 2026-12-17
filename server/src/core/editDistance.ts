/**
 * Расстояние правки (Левенштейн) с потолком: дальше limit — limit + 1.
 *
 * Нужно подсказкам «может быть, имелось в виду»: незнакомая переменная и
 * опечатка в специальной переменной. Прежде у каждой была своя копия.
 */
export function editDistance(left: string, right: string, limit: number): number {
    if (Math.abs(left.length - right.length) > limit) {
        return limit + 1;
    }

    let previous = Array.from(
        { length: right.length + 1 },
        (_unused, index) => index
    );

    for (let row = 1; row <= left.length; row++) {
        const current = [row];
        let rowBest = row;

        for (let column = 1; column <= right.length; column++) {
            const substitution = previous[column - 1] +
                (left[row - 1] === right[column - 1] ? 0 : 1);
            const value = Math.min(
                substitution,
                previous[column] + 1,
                current[column - 1] + 1
            );
            current.push(value);
            rowBest = Math.min(rowBest, value);
        }

        if (rowBest > limit) {
            return limit + 1;
        }

        previous = current;
    }

    return previous[right.length];
}
