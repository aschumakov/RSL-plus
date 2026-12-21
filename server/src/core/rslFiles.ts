import * as path from "path";

/*
 * Пути файлов проекта. Отдельно от анализа: командам запросов нужны только
 * они, а движок диагностики, который тянет за собой
 * projectAnalysis, — нет. Его загрузка стоила каждому запуску
 * командной строки около полусекунды.
 */

/**
 * Корень проекта в одном написании для всех клиентов.
 *
 * Сохранённый каталог ключуется URI строкой, а URI берёт букву диска из
 * корня как есть. VS Code присылает корень с малой буквой (`d:`), командная
 * строка и Claude Code берут его из текущего каталога — с большой (`D:`).
 * Без приведения у них разные ключи одних и тех же файлов: командная
 * строка не видела индекса, построенного редактором, и читала весь проект
 * заново, а редактор и агент по очереди вытесняли записи друг друга.
 * Малая буква — как у VS Code: его уже сохранённые индексы остаются годны.
 */
export function canonicalRslRoot(root: string): string {
    const resolved = path.resolve(root);

    return process.platform === "win32"
        ? resolved.replace(/^[A-Z](?=:)/u, letter => letter.toLowerCase())
        : resolved;
}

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
