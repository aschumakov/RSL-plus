import * as path from "path";

/*
 * Пути файлов проекта. Отдельно от анализа: командам запросов нужны только
 * они, а движок диагностики, который тянет за собой
 * projectAnalysis, — нет. Его загрузка стоила каждому запуску
 * командной строки около полусекунды.
 */

/** Путь от корня контекста с прямыми косыми: так он выводится. */
export function relativeRslPath(contextRoot: string, target: string): string {
    const relative = path.relative(path.resolve(contextRoot), path.resolve(target));

    /*
     * Файл вне проекта (библиотека поставки) — полным путём: «../../Mac/x.mac»
     * от корня проекта не открыть и не узнать.
     */
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
        return path.resolve(target).split(path.sep).join("/");
    }

    return relative.split(path.sep).join("/");
}
