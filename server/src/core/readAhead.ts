/*
 * Сколько файлов читать разом.
 *
 * При первом чтении каждый файл проверяет антивирус: по одному это 2,9 мс на
 * файл, по два — 1,6, по четыре — 0,8. Больше четырёх уже не быстрее.
 */
export const RSL_READ_AHEAD = 4;

/**
 * Значения по порядку, прочитанные наперёд.
 *
 * Пока очередной файл разбирается, следующие уже читаются. Ошибку чтения
 * read превращает в значение сам: отказ здесь остался бы без обработчика.
 */
export async function* readRslAhead<T, R>(
    items: readonly T[],
    read: (item: T) => Promise<R>,
    ahead = RSL_READ_AHEAD
): AsyncGenerator<{ item: T; value: R }> {
    const reading: Array<Promise<R>> = [];
    let next = 0;

    for (const item of items) {
        while (next < items.length && reading.length < ahead) {
            reading.push(read(items[next++]));
        }

        yield { item, value: await (reading.shift() as Promise<R>) };
    }
}
