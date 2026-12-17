import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Пути библиотек из настроек VS Code — для клиентов без VS Code.
 *
 * Каталоги поставки человек задаёт один раз, в `rslPlus.imports.libraryPaths`
 * редактора. Агент (сервер MCP) и команды запросов работают без редактора, и
 * раньше эту настройку не видели: модуль поставки для них «не найден», хотя
 * в редакторе тот же Import открывается. Просить задать те же пути второй раз,
 * в `rsl-plus.json`, — значит гарантировать, что однажды они разойдутся.
 *
 * Порядок как у самого VS Code: настройка папки проекта сильнее
 * пользовательской. `rsl-plus.json`, если в нём пути есть, сильнее обеих —
 * это решает вызывающий.
 *
 * Файлы настроек VS Code — JSON с комментариями и висячими запятыми. Ошибка
 * разбора не останавливает работу: путей просто нет, как и было.
 */
export const RSL_EDITOR_LIBRARY_SETTING = "rslPlus.imports.libraryPaths";

/** Пользовательский settings.json VS Code; переменная — для тестов. */
export function vscodeUserSettingsFile(): string {
    const forced = process.env.RSL_PLUS_VSCODE_SETTINGS;

    if (forced !== undefined) {
        return forced;
    }

    const home = os.homedir();

    if (process.platform === "win32") {
        const appData = process.env.APPDATA ||
            path.join(home, "AppData", "Roaming");

        return path.join(appData, "Code", "User", "settings.json");
    }

    if (process.platform === "darwin") {
        return path.join(
            home, "Library", "Application Support", "Code", "User", "settings.json"
        );
    }

    return path.join(
        process.env.XDG_CONFIG_HOME || path.join(home, ".config"),
        "Code", "User", "settings.json"
    );
}

/**
 * Пути библиотек из настроек редактора; undefined — настройка не задана.
 *
 * @param root корень проекта: его `.vscode/settings.json` и база для
 *        относительных путей и `${workspaceFolder}`.
 */
export function readEditorLibraryPaths(root: string): string[] | undefined {
    for (const file of [
        path.join(root, ".vscode", "settings.json"),
        vscodeUserSettingsFile()
    ]) {
        if (!file) {
            continue;
        }

        const value = readSetting(file, RSL_EDITOR_LIBRARY_SETTING);

        if (Array.isArray(value)) {
            return value
                .filter((item): item is string =>
                    typeof item === "string" && item.trim().length > 0)
                .map(item => path.resolve(
                    root,
                    item.replace(/\$\{workspaceFolder\}/gu, root)
                ));
        }
    }

    return undefined;
}

function readSetting(file: string, key: string): unknown {
    let text: string;

    try {
        text = fs.readFileSync(file, "utf8");
    } catch (_error) {
        return undefined;
    }

    try {
        const parsed: unknown = JSON.parse(stripJsonComments(text));

        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)[key]
            : undefined;
    } catch (_error) {
        return undefined;
    }
}

/**
 * JSON с комментариями -> JSON: убирает `//`, блочные комментарии и
 * висячие запятые, не трогая строки.
 */
export function stripJsonComments(text: string): string {
    let result = "";
    let at = text.charCodeAt(0) === 0xfeff ? 1 : 0;

    while (at < text.length) {
        const char = text[at];
        const next = text[at + 1];

        if (char === "\"") {
            const start = at++;

            while (at < text.length && text[at] !== "\"") {
                at += text[at] === "\\" ? 2 : 1;
            }

            result += text.slice(start, ++at);
        } else if (char === "/" && next === "/") {
            while (at < text.length && text[at] !== "\n") {
                at++;
            }
        } else if (char === "/" && next === "*") {
            const end = text.indexOf("*/", at + 2);
            at = end < 0 ? text.length : end + 2;
        } else {
            result += char;
            at++;
        }
    }

    return dropTrailingCommas(result);
}

/** Запятая перед `}` или `]` — вне строк. */
function dropTrailingCommas(text: string): string {
    let result = "";
    let at = 0;

    while (at < text.length) {
        const char = text[at];

        if (char === "\"") {
            const start = at++;

            while (at < text.length && text[at] !== "\"") {
                at += text[at] === "\\" ? 2 : 1;
            }

            result += text.slice(start, ++at);
            continue;
        }

        if (char === ",") {
            let ahead = at + 1;

            while (ahead < text.length && /\s/u.test(text[ahead])) {
                ahead++;
            }

            if (text[ahead] === "}" || text[ahead] === "]") {
                at++;
                continue;
            }
        }

        result += char;
        at++;
    }

    return result;
}
