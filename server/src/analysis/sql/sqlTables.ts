import {
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { UNKNOWN_SQL } from "./sqlBinding";
import { rslSqlCode, rslSqlName } from "./sqlLexer";
import { concatenation, targetOf } from "./sqlText";

/**
 * Что код делает с таблицей: меняет, читает или только называет.
 *
 * Таблица стоит в тексте запроса, и действие видно по словам перед ней:
 * `insert into`, `update`, `from`. Запрос склеивают из кусков, поэтому
 * смотрят на весь текст слева, а не на одну строку. Вторая дорога — файл
 * RSL: `file acc (accblnc) write` или `TBFile("accblnc.dbt")` открывает ту
 * же таблицу без SQL.
 */
export type RslTableAction =
    "insert" | "update" | "delete" | "merge" | "truncate" | "read" |
    "file" | "file write" | "mention";

export interface IRslTableUse {
    action: RslTableAction;
    /** С нуля. */
    line: number;
}

export interface IRslTableNames {
    /** Имена в тексте запроса. */
    sql: readonly string[];
    /** Имя файла RSL: `accblnc` у таблицы daccblnc_dbt. */
    file?: string;
}

/** Действия, которые меняют таблицу. */
export const RSL_TABLE_WRITES: ReadonlySet<RslTableAction> = new Set([
    "insert", "update", "delete", "merge", "truncate", "file write"
] as const);

/** `daccblnc_dbt`, `accblnc` и `accblnc.dbt` — одна таблица. */
export function rslTableNames(written: string): IRslTableNames {
    const name = written.trim().toLowerCase().replace(/^.*[\\/]/u, "")
        .replace(/\.dbt$/u, "");
    const file = /^d(.+)_dbt$/u.exec(name)?.[1];

    return file
        ? { sql: [name], file }
        : { sql: [name, "d" + name + "_dbt"], file: name };
}

const LETTER = "[\\p{L}\\p{N}_$#]";
/**
 * Действие — последние слова перед таблицей, возможно со схемой:
 * `bank.`, `bank . ` и `"BANK".` — кавычки к этому месту уже убраны.
 */
const ACTION = new RegExp(
    "(?<!" + LETTER + ")(insert\\s+into|merge\\s+into|update|" +
    "delete(?:\\s+from)?|truncate\\s+table|into)\\s+" +
    "(?:" + LETTER + "+\\s*\\.\\s*)?$",
    "iu"
);
/** Слова, с которых начинается часть запроса. */
const CLAUSE = new RegExp(
    "(?<!" + LETTER + ")(select|from|join|using|where|set|values|into|on|" +
    "order|group|having|update|delete|begin|then|loop)(?!" + LETTER + ")",
    "giu"
);
const SOURCES = new Set(["from", "join", "using"]);
/** Перенос строки в литерале: `\` в конце строки и `\n`. */
const ESCAPE = /\\(?:\r?\n|.)/gu;
/** Столько текста перед таблицей хватает, чтобы узнать действие. */
const NEAR = 4000;

export function findRslTableUses(
    /** Без пробелов и комментариев; SQL в `[ ... ]` — тоже текст запроса. */
    tokens: readonly IRslToken[],
    names: IRslTableNames
): IRslTableUse[] {
    const table = new RegExp(
        "(?<!" + LETTER + ")(?:" + names.sql
            .map(name => escaped(rslSqlName(name))).join("|") + ")" +
        "(?!" + LETTER + "|\\s*\\.\\s*" + LETTER + ")",
        "giu"
    );
    const uses: IRslTableUse[] = [];
    const texts = new CollectedTexts();
    let next = 0;

    tokens.forEach((token, at) => {
        texts.pass(tokens, at);

        if (names.file && token.kind === "identifier") {
            const opened = openedFile(tokens, at, names.file);

            if (opened) {
                uses.push({ action: opened, line: token.line });
            }
        }

        if (at < next || !isText(token)) {
            return;
        }

        const parts = concatenation(tokens, at);
        const target = targetOf(tokens, parts[0][0]);
        /* `sql = sql + "…"`: первым слагаемым — то, что уже собрали. */
        const continued = target !== "" &&
            wordOf(tokens[parts[0][0]]) === target;
        let before = continued ? texts.before(target) : "";

        next = parts[parts.length - 1][1];

        for (const [from, to] of continued ? parts.slice(1) : parts) {
            if (to !== from + 1 || !isText(tokens[from])) {
                before += UNKNOWN_SQL;
                continue;
            }

            const text = sqlOf(tokens[from]);
            /*
             * Строки и комментарии запроса — пробелами, имена в кавычках —
             * без кавычек. Начало берётся вместе с собранным раньше: строка
             * SQL могла открыться в прежнем куске.
             */
            const { code: joined, open } = rslSqlCode(before + text);
            const code = joined.slice(joined.length - text.length);

            for (const found of code.matchAll(table)) {
                uses.push({
                    action: actionOf(joined.slice(0, joined.length -
                        text.length + found.index)),
                    /* По написанному: `\n` в литерале строку файла не меняет. */
                    line: tokens[from].line + (tokens[from].raw
                        .slice(1, 1 + found.index).match(/\n/gu)?.length || 0)
                });
            }

            before = tailOf(joined, before + text, open);
        }

        if (target) {
            texts.set(target, before);
        }
    });

    return uses;
}

/**
 * Чем кончается собранный текст. Хранится уже разобранным: обрезанный
 * посреди строки SQL исходный текст считал бы кавычки наоборот. Как написано,
 * остаётся только незакрытое — его закроет следующий кусок.
 */
function tailOf(code: string, written: string, open?: number): string {
    if (open === undefined) {
        return code.slice(-NEAR);
    }

    return written.length - open > NEAR
        ? UNKNOWN_SQL
        : (code.slice(0, open) + written.slice(open)).slice(-NEAR);
}

/** Чем кончается текст, который собирают в переменных. */
class CollectedTexts {
    /** У каждой процедуры свои переменные: `sql` в B — не `sql` из A. */
    private readonly units: { texts: Map<string, string>; depth: number }[] =
        [{ texts: new Map(), depth: 0 }];
    /** Открытые блоки: каждый закрывает свой End. */
    private depth = 0;
    /** Переменная, которой сейчас присваивают, и её прежний текст. */
    private assigned: { name: string; text: string } | undefined;

    /** Текст до этого присваивания; неизвестный — UNKNOWN_SQL. */
    before(name: string): string {
        return this.assigned?.name === name ? this.assigned.text : this.of(name);
    }

    set(name: string, text: string): void {
        this.units[this.units.length - 1].texts.set(name, text);
    }

    pass(tokens: readonly IRslToken[], at: number): void {
        const token = tokens[at];

        if (isSymbolToken(token, "=")) {
            this.assign(tokens, at);
            return;
        }

        if (token.kind !== "identifier" || isSymbolToken(tokens[at - 1], ".")) {
            return;
        }

        const word = wordOf(token);

        if (BLOCKS.has(word)) {
            this.depth++;

            if (STARTS_UNIT.has(word)) {
                this.units.push({ texts: new Map(), depth: this.depth });
            }
        } else if (word === "end") {
            const { depth } = this.units[this.units.length - 1];

            if (this.units.length > 1 && depth === this.depth) {
                /* Вложенная процедура кончилась: дальше — текст внешней. */
                this.units.pop();
            }

            this.depth = Math.max(0, this.depth - 1);
        }
    }

    /**
     * `sql = GetStart()`: прежний текст заменён, новый неизвестен. Литерал
     * справа, если он есть, запишет собранное точнее.
     */
    private assign(tokens: readonly IRslToken[], at: number): void {
        const name = targetOf(tokens, at + 1);

        if (!name) {
            return;
        }

        const text = this.of(name);

        this.assigned = { name, text };
        this.set(name, wordOf(tokens[at + 1]) === name &&
            isSymbolToken(tokens[at + 2], "+")
            ? text + UNKNOWN_SQL : UNKNOWN_SQL);
    }

    private of(name: string): string {
        return this.units[this.units.length - 1].texts.get(name) || UNKNOWN_SQL;
    }
}

function isText(token: IRslToken): boolean {
    return token.kind === "string" || token.kind === "square";
}

/**
 * Текст запроса в литерале той же длины, что и написан: смещения нужны для
 * номера строки. `\"` — кавычка имени, `\n` и `\` в конце строки —
 * перевод строки: за `--` комментарий кончается на нём.
 */
function sqlOf(token: IRslToken): string {
    const text = token.raw.slice(1, -1);

    return token.kind === "square"
        ? text
        : text.replace(ESCAPE, unescaped);
}

/** Экранированный знак той же длины: `\n` → ` \n`, `\"` → ` "`. */
function unescaped(found: string): string {
    const char = found.slice(1);

    if (char === "n") {
        return " \n";
    }

    if (char === "\n" || char === "\r\n") {
        return " " + char;
    }

    return " " + (char === "t" || char === "r" ? " " : char);
}

/** Код перед таблицей: строки и комментарии запроса уже пробелами. */
function actionOf(before: string): RslTableAction {
    const text = before.slice(-NEAR);
    const written = ACTION.exec(text)?.[1].toLowerCase().split(/\s/u)[0];

    /* `insert all into a into b`: у второй таблицы слово insert — раньше. */
    if (written === "into") {
        return /(?:^|\W)insert\s+(?:all|first)\s/iu.test(text)
            ? "insert"
            : "mention";
    }

    if (written) {
        return written as RslTableAction;
    }

    const clause = [...text.matchAll(CLAUSE)].pop()?.[1].toLowerCase();

    return clause && SOURCES.has(clause) ? "read" : "mention";
}

/** `file acc ("accblnc.dbt") key 0 write` и `TBFile("accblnc.dbt", "W")`. */
function openedFile(
    tokens: readonly IRslToken[],
    at: number,
    file: string
): RslTableAction | undefined {
    const word = wordOf(tokens[at]);
    const open = word === "file" ? at + 2 : word === "tbfile" ? at + 1 : -1;

    if (
        open < 0 || !isSymbolToken(tokens[open], "(") || !tokens[open + 1] ||
        rslTableNames(normalizeIdentifier(
            tokens[open + 1].value.replace(/^"|"$/gu, "")
        )).file !== file
    ) {
        return undefined;
    }

    if (word === "tbfile") {
        const mode = isSymbolToken(tokens[open + 2], ",")
            ? tokens[open + 3]?.value.replace(/"/gu, "").toLowerCase()
            : "";

        return mode && /w/u.test(mode) ? "file write" : "file";
    }

    let next = open;

    while (next < tokens.length && !isSymbolToken(tokens[next], ")")) {
        next++;
    }

    for (next++; next < tokens.length; next++) {
        const mode = wordOf(tokens[next]);

        if (mode === "write") {
            return "file write";
        }

        if (!FILE_MODES.has(mode) && tokens[next].kind !== "number") {
            break;
        }
    }

    return "file";
}

/** С них начинается процедура: собранный текст запроса — уже чужой. */
const STARTS_UNIT = new Set(["macro", "class"]);
const BLOCKS = new Set(["macro", "class", "if", "while", "for", "with"]);

const FILE_MODES = new Set(["key", "mem", "normal", "sort", "txt", "append"]);

const escaped = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
