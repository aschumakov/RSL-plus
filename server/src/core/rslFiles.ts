import * as fs from "fs";
import * as path from "path";

/*
 * Файлы проекта на диске. Отдельно от анализа: командам запросов нужен
 * перечень файлов, а движок диагностики, который тянет за собой
 * projectAnalysis, — нет. Его загрузка стоила каждому запуску
 * командной строки около полусекунды.
 */

/** Путь от корня контекста с прямыми косыми: так он выводится. */
export function relativeRslPath(contextRoot: string, target: string): string {
    return path
        .relative(path.resolve(contextRoot), path.resolve(target))
        .split(path.sep)
        .join("/");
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
