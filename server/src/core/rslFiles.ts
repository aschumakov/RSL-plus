import * as path from "path";

/*
 * Пути файлов проекта. Отдельно от анализа: командам запросов нужны только
 * они, а движок диагностики, который тянет за собой
 * projectAnalysis, — нет. Его загрузка стоила каждому запуску
 * командной строки около полусекунды.
 */

/** Лежит ли файл под этим каталогом. */
export function isInsideRslRoot(root: string, target: string): boolean {
    const relative = path.relative(path.resolve(root), path.resolve(target));

    return relative !== "" && !relative.startsWith("..") &&
        !path.isAbsolute(relative);
}

/** Путь от корня контекста с прямыми косыми: так он выводится. */
export function relativeRslPath(contextRoot: string, target: string): string {
    /*
     * Файл вне проекта (библиотека поставки) — полным путём: «../../Mac/x.mac»
     * от корня проекта не открыть и не узнать.
     */
    return (isInsideRslRoot(contextRoot, target)
        ? path.relative(path.resolve(contextRoot), path.resolve(target))
        : path.resolve(target)
    ).split(path.sep).join("/");
}
