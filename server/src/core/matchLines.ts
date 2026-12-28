/*
 * Где строка нынешнего текста стояла в прежнем.
 *
 * Нужна, чтобы спросить о том же месте файла до правки: номера строк после
 * неё сдвигаются. Переставленная процедура тоже находится, потому что порядок
 * строк не важен.
 */

/** Номер прежней строки для каждой нынешней; -1 — её там не было. */
export function matchLines(before: string, now: string): Int32Array {
    const old = linesOf(before);
    const lines = linesOf(now);
    const result = new Int32Array(lines.length).fill(-1);
    const taken = new Uint8Array(old.length);
    /** Совпавшая пара и все одинаковые строки рядом с ней. */
    const link = (at: number, was: number, step: 1 | -1): void => {
        while (
            at >= 0 && was >= 0 && at < lines.length && was < old.length &&
            result[at] < 0 && !taken[was] && lines[at] === old[was]
        ) {
            result[at] = was;
            taken[was] = 1;
            at += step;
            was += step;
        }
    };

    link(0, 0, 1);
    link(lines.length - 1, old.length - 1, -1);

    /* Дальше — от строк, которые в обоих текстах единственные. */
    const places = singles(old);

    for (const [text, at] of singles(lines)) {
        const was = places.get(text);

        if (was !== undefined && at !== undefined && result[at] < 0) {
            link(at, was, 1);
            link(at - 1, was - 1, -1);
        }
    }

    return result;
}

const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/u);

/** Место каждой строки; у повторяющейся — undefined. */
function singles(lines: readonly string[]): Map<string, number | undefined> {
    const result = new Map<string, number | undefined>();

    lines.forEach((line, at) => {
        result.set(line, result.has(line) ? undefined : at);
    });

    return result;
}
