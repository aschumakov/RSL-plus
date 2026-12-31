/*
 * Группы по ключу: добавить значение в список, который лежит в Map.
 *
 * Отдельной функцией, потому что запись `map.set(k, [...old, item])` каждый
 * раз копирует весь список и на больших группах растёт квадратично.
 */

export function addToGroup<K, V>(groups: Map<K, V[]>, key: K, item: V): void {
    const group = groups.get(key);

    if (group) {
        group.push(item);
    } else {
        groups.set(key, [item]);
    }
}
