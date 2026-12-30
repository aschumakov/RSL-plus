/*
 * Запросы панели зависимостей.
 *
 * Панель — client/src/dependencyView, ответы —
 * features/navigation/dependencyTree.
 */

import type { IRslRange } from "./position";

/** Чем оказалось имя из Import. */
export type RslDependencyState =
    | "resolved"
    | "unloaded"
    | "missing"
    | "ambiguous"
    | "platform"
    /** Файл не подключают, а запускают: ExecMacroFile("имя"). */
    | "launch";

export interface IRslDependencyNode {
    /** Имя, как написано в Import. */
    name: string;
    /** Файл, если имя разрешилось однозначно. */
    uri?: string;
    /** Страница справки: у модуля платформы файла в проекте нет. */
    pageUri?: string;
    state: RslDependencyState;
    /**
     * Узел уже встречался выше по ветке.
     *
     * Цикл в Import — не ошибка сам по себе, но раскрывать его дальше нечего:
     * дерево ушло бы в бесконечность.
     */
    cycle?: boolean;
    /** Есть ли что раскрывать: считается по одному уровню вперёд. */
    expandable?: boolean;
}

export interface IRslDependencyRequest {
    uri: string;
    /** Куда смотреть: на кого ссылается файл или кто ссылается на него. */
    direction?: "dependencies" | "dependents";
    /** Путь URI от корня: по нему видно цикл. */
    ancestors?: readonly string[];
}

export interface IRslDependencyAnswer {
    items: IRslDependencyNode[];
}

/** Где в файле написан Import модуля. */
export interface IRslImportRangeRequest {
    uri: string;
    name: string;
    targetUri?: string;
}

export interface IRslImportRangeAnswer {
    range?: IRslRange;
}

export interface IRslDependencyPathRequest {
    fromUri: string;
    toUri: string;
}

export interface IRslDependencyPathAnswer {
    path?: string[];
}
