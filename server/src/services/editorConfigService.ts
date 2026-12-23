import * as fs from "fs";
import * as path from "path";

import { uriToPath } from "../core/identity/filePath";

/**
 * Отступ из .editorconfig.
 *
 * В проекте, где стиль отступа записан в .editorconfig, форматирование обязано
 * его слушать: иначе один разработчик приводит файл к табуляциям, другой —
 * обратно к пробелам, и в истории остаётся шум вместо правок.
 *
 * Читается только отступ. end_of_line, insert_final_newline и charset здесь
 * намеренно не применяются: форматтер сохраняет перевод строки, финальный EOL
 * и BOM такими, какие они в файле, и менять это по конфигурации значило бы
 * переписывать весь файл ради настройки, о которой никто не просил.
 */

export interface IRslIndentStyle {
    /** true — пробелы, false — табуляции, undefined — не задано. */
    insertSpaces?: boolean;
    /** Ширина отступа; undefined — не задано. */
    tabSize?: number;
}

/*
 * Сколько каталогов проходить вверх.
 *
 * Обычно root=true находится в корне проекта и обход кончается там. Граница
 * нужна на случай файла вне проекта: без неё обход дошёл бы до корня диска.
 */
const MAX_DEPTH = 32;

export class RslEditorConfigService {
    /** Разобранные файлы: путь к .editorconfig — его секции. */
    private files = new Map<string, IEditorConfigFile | undefined>();
    /**
     * Готовый ответ по файлу.
     *
     * Не по каталогу: секция вида [src/*.mac] смотрит на путь, и два файла
     * одного каталога могут получить разный отступ.
     */
    private byFile = new Map<string, IRslIndentStyle>();

    /** Отступ для файла; пустой объект — .editorconfig ничего не говорит. */
    resolve(uri: string): IRslIndentStyle {
        const file = toFilePath(uri);

        if (!file) {
            return {};
        }

        const cached = this.byFile.get(file);

        if (cached) {
            return cached;
        }

        const result = this.read(path.dirname(file), file);

        this.byFile.set(file, result);

        return result;
    }

    /** Конфигурация могла измениться: перечитать при следующем запросе. */
    clear(): void {
        this.files.clear();
        this.byFile.clear();
    }

    private read(directory: string, file: string): IRslIndentStyle {
        const result: IRslIndentStyle = {};
        let current = directory;

        for (let depth = 0; depth < MAX_DEPTH; depth++) {
            const parsed = this.load(path.join(current, ".editorconfig"));

            if (parsed) {
                /*
                 * Ближний файл важнее дальнего, поэтому уже найденное не
                 * перезаписывается: обход идёт снизу вверх.
                 *
                 * Путь считается ОТ КАТАЛОГА найденного .editorconfig:
                 * именно к нему привязаны секции вида [src/*.mac].
                 */
                applySections(
                    parsed,
                    relativePath(current, file),
                    result
                );

                if (parsed.root) {
                    break;
                }
            }

            const parent = path.dirname(current);

            if (parent === current) {
                break;
            }

            current = parent;
        }

        return result;
    }

    private load(file: string): IEditorConfigFile | undefined {
        if (this.files.has(file)) {
            return this.files.get(file);
        }

        let parsed: IEditorConfigFile | undefined;

        try {
            parsed = parseEditorConfig(fs.readFileSync(file, "utf8"));
        } catch {
            /* Нет файла или нет доступа — просто нет настройки. */
            parsed = undefined;
        }

        this.files.set(file, parsed);

        return parsed;
    }
}

interface IEditorConfigSection {
    pattern: string;
    values: Map<string, string>;
}

interface IEditorConfigFile {
    root: boolean;
    sections: IEditorConfigSection[];
}

export function parseEditorConfig(text: string): IEditorConfigFile {
    const sections: IEditorConfigSection[] = [];
    let root = false;
    let current: IEditorConfigSection | undefined;

    for (const rawLine of text.split(/\r\n|\n|\r/)) {
        const line = rawLine.trim();

        if (line === "" || line.startsWith("#") || line.startsWith(";")) {
            continue;
        }

        if (line.startsWith("[") && line.endsWith("]")) {
            current = {
                pattern: line.slice(1, -1),
                values: new Map()
            };
            sections.push(current);
            continue;
        }

        const separator = line.indexOf("=");

        if (separator < 0) {
            continue;
        }

        const key = line.slice(0, separator).trim().toLowerCase();
        const value = line.slice(separator + 1).trim();

        if (!current) {
            if (key === "root") {
                root = value.toLowerCase() === "true";
            }

            continue;
        }

        current.values.set(key, value);
    }

    return { root, sections };
}

/** Значения всех подходящих секций, от общей к частной. */
function applySections(
    file: IEditorConfigFile,
    filePath: string,
    result: IRslIndentStyle
): void {
    const values = new Map<string, string>();

    for (const section of file.sections) {
        if (!matchesPattern(section.pattern, filePath)) {
            continue;
        }

        for (const [key, value] of section.values) {
            values.set(key, value);
        }
    }

    const style = values.get("indent_style");

    if (result.insertSpaces === undefined && style === "space") {
        result.insertSpaces = true;
    }

    if (result.insertSpaces === undefined && style === "tab") {
        result.insertSpaces = false;
    }

    const size = values.get("indent_size") === "tab"
        ? values.get("tab_width")
        : values.get("indent_size") || values.get("tab_width");
    const parsed = Number(size);

    if (result.tabSize === undefined && Number.isInteger(parsed) && parsed > 0) {
        result.tabSize = parsed;
    }
}

/**
 * Подходит ли шаблон секции этому файлу.
 *
 * Путь передаётся относительно каталога .editorconfig, через «/». Шаблон
 * без «/» относится к имени файла в любом подкаталоге — так велит формат;
 * шаблон с «/» привязан к каталогу самого .editorconfig.
 *
 * Поддержано подмножество: «*» внутри одного участка пути, «**» через
 * участки, «?» один символ, «{a,b}» перечисление. Диапазонов «[a-z]» и
 * числовых «{1..9}» нет: в конфигурациях RSL-проектов они не встречаются, а
 * неверно понятый шаблон хуже непонятого.
 */
export function matchesPattern(pattern: string, filePath: string): boolean {
    const normalized = filePath.split("\\").join("/");

    return expandBraces(pattern).some(item =>
        toRegExp(item).test(normalized));
}

function expandBraces(pattern: string): string[] {
    const open = pattern.indexOf("{");
    const close = pattern.indexOf("}", open + 1);

    if (open < 0 || close < 0) {
        return [pattern];
    }

    const before = pattern.slice(0, open);
    const after = pattern.slice(close + 1);

    return pattern
        .slice(open + 1, close)
        .split(",")
        .flatMap(part => expandBraces(before + part.trim() + after));
}

/**
 * Шаблон в регулярное выражение, одним проходом.
 *
 * Без промежуточной подстановки: она однажды уже оставила в исходнике
 * настоящий нулевой байт.
 */
function toRegExp(pattern: string): RegExp {
    let body = "";

    for (let index = 0; index < pattern.length; index++) {
        const character = pattern[index];

        if (character === "*") {
            if (pattern[index + 1] === "*") {
                body += ".*";
                index++;
                continue;
            }

            body += "[^/]*";
            continue;
        }

        if (character === "?") {
            body += "[^/]";
            continue;
        }

        body += character.replace(/[.+^$()|[\]{}\\]/gu, "\\$&");
    }

    /*
     * Шаблон без «/» относится к имени файла в любом подкаталоге; с «/» —
     * привязан к каталогу .editorconfig.
     */
    return pattern.includes("/")
        ? new RegExp("^" + body + "$", "iu")
        : new RegExp("(^|/)" + body + "$", "iu");
}

/** Путь файла относительно каталога .editorconfig, через «/». */
function relativePath(directory: string, file: string): string {
    const relative = path.relative(directory, file);

    return (relative || path.basename(file)).split(path.sep).join("/");
}

function toFilePath(uri: string): string | undefined {
    try {
        return uri.startsWith("file:") ? uriToPath(uri) : uri;
    } catch {
        return undefined;
    }
}
