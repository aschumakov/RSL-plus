import * as fs from "fs";
import * as path from "path";

import { isRslFileName } from "../language/moduleName";
import { readRslProjectConfig } from "./projectConfig";
import { createRslSearchPolicy } from "./searchPolicy";

/**
 * Файлы RSL проекта: один состав для команд, MCP и построения индекса.
 *
 * Правило то же, что у обхода в редакторе, — см. searchPolicy: служебные
 * каталоги не обходятся, `.rslplus.json` в корне задаёт корни и исключения.
 * Раньше команды обходили всё, кроме .git и node_modules, и на проекте с
 * настройкой отвечали не так, как редактор.
 */
export function collectRslMacFiles(root: string): string[] {
    const policy = createRslSearchPolicy(
        [root],
        readRslProjectConfig([root]).config
    );
    const result: string[] = [];
    const stack = [...policy.searchRoots];

    while (stack.length > 0) {
        const current = stack.pop() as string;
        let entries: fs.Dirent[];

        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const entry of entries) {
            const isMac = !entry.isDirectory() && isRslFileName(entry.name);

            if (!entry.isDirectory() && !isMac) {
                continue;
            }

            const full = path.join(current, entry.name);

            if (!policy.isExcluded(full)) {
                (isMac ? result : stack).push(full);
            }
        }
    }

    return result.sort();
}
