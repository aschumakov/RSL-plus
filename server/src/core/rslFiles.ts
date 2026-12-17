import * as fs from "fs";
import * as path from "path";

/*
 * Файлы проекта на диске. Отдельно от анализа: командам запросов нужен
 * перечень файлов, а движок диагностики, который тянет за собой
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

/** Файлы .mac проекта: обход каталогов без .git и node_modules. */
export function collectRslMacFiles(root: string): string[] {
    return collectMacFiles(root);
}

function collectMacFiles(root: string): string[] {
    const result: string[] = [];
    const stack = [root];

    while (stack.length > 0) {
        const current = stack.pop() as string;
        let entries: fs.Dirent[];

        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const full = path.join(current, entry.name);

            if (entry.isDirectory()) {
                if (entry.name !== ".git" && entry.name !== "node_modules") {
                    stack.push(full);
                }

                continue;
            }

            if (/\.mac$/iu.test(entry.name)) {
                result.push(full);
            }
        }
    }

    return result.sort();
}
