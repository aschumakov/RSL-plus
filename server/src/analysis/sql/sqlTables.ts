import {
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";
import { UNKNOWN_SQL } from "./sqlBinding";
import {
    rslSqlCode,
    SQL_NAME,
    sqlWord,
    type IRslSqlCode
} from "./sqlLexer";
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
    /** Весь текст запроса, сколько его собрано; у файла RSL его нет. */
    sql?: string;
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

/** Схема перед таблицей: `bank.`, `bank . ` и `"BANK".`. */
const SCHEMA = SQL_NAME + "\\s*\\.\\s*";
/** Действие — последние слова перед таблицей, возможно со схемой. */
const ACTION = new RegExp(
    sqlWord("(insert\\s+into|merge\\s+into|update|" +
        "delete(?:\\s+from)?|truncate\\s+table|into)") +
    "\\s*(?:" + SCHEMA + ")?$",
    "iu"
);
/** Слова, с которых начинается часть запроса. */
const CLAUSE = new RegExp(
    sqlWord("(select|from|join|using|where|set|values|into|on|" +
        "order|group|having|update|delete|begin|then|loop)"),
    "giu"
);
/** `from other dparty_dbt`: за именем или скобкой — псевдоним, не таблица. */
const ALIAS = new RegExp("(?:" + SQL_NAME + "|\\))\\s*$", "u");
const ENDS_WITH_SCHEMA = new RegExp(SCHEMA + "$", "u");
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
    const find = createTableSearch(names.sql);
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
        const before = continued ? texts.before(target) : "";
        /*
         * Склейка читается целиком и вместе с собранным раньше: и строка
         * SQL, и имя таблицы могли начаться в прежнем куске.
         */
        const literals: { from: number; token: IRslToken }[] = [];
        let sql = before;

        next = parts[parts.length - 1][1];

        for (const [from, to] of continued ? parts.slice(1) : parts) {
            if (to !== from + 1 || !isText(tokens[from])) {
                sql += UNKNOWN_SQL;
                continue;
            }

            literals.push({ from: sql.length, token: tokens[from] });
            sql += sqlOf(tokens[from]);
        }

        const parsed = rslSqlCode(sql);
        const found: IRslTableUse[] = [];
        let literal = 0;

        /* Дописанный кусок принадлежит и тем запросам, что начаты раньше. */
        const started = continued ? texts.started(target) : [];

        started.forEach(use => {
            use.sql += " " + sql.slice(before.length);
        });

        for (const start of find(parsed, before.length)) {
            while (literals[literal + 1]?.from <= start) {
                literal++;
            }

            const { from, token } = literals[literal];

            found.push({
                sql,
                action: actionOf(parsed.code.slice(0, start)),
                /* По написанному: `\n` в литерале строку файла не меняет. */
                line: token.line + (token.raw
                    .slice(1, 1 + Math.max(0, start - from))
                    .match(/\n/gu)?.length || 0)
            });
        }

        uses.push(...found);

        if (target) {
            texts.set(target, parsed.rest.slice(-NEAR), [...started, ...found]);
        }
    });

    return uses;
}

/** Где начинаются имена таблицы, которые кончаются после этого места. */
function createTableSearch(
    names: readonly string[]
): (sql: IRslSqlCode, from: number) => number[] {
    /* `D-PARTY` и ORDER таблицей бывают только в кавычках. */
    const plain = names.filter(name => PLAIN_NAME.test(name));
    const quoted = new Set(names);
    const longest = Math.max(0, ...plain.map(({ length }) => length));
    const table = new RegExp(
        sqlWord("(?:" + plain.map(escaped).join("|") + ")") +
        "(?!" + MEMBER + ")",
        "giu"
    );
    const plainIn = (code: string, from: number): number[] => {
        table.lastIndex = Math.max(0, from - longest);

        return [...code.matchAll(table)]
            .filter(({ index, 0: { length } }) => index + length > from)
            .map(({ index }) => index);
    };

    return ({ code, names: written }, from) => [
        ...plain.length > 0 ? plainIn(code, from) : [],
        ...written
            .filter(({ end, name }) => end > from &&
                quoted.has(name.trim().toLowerCase()) &&
                !IS_SCHEMA.test(code.slice(end, end + LONGEST_GAP)))
            .map(({ start }) => start)
    ].sort((left, right) => left - right);
}

/** За именем точка: это схема, а не таблица. */
const MEMBER = "\\s*\\.\\s*" + SQL_NAME;
const IS_SCHEMA = new RegExp("^" + MEMBER, "u");
const LONGEST_GAP = 40;
const PLAIN_NAME = new RegExp(
    "^(?!(?:select|from|join|using|where|set|values|into|on|order|group|" +
    "having|update|delete|insert|merge|truncate|table|begin|then|loop)$)" +
    "[\\p{L}\\p{N}_$#]+$",
    "iu"
);

/** Чем кончается текст, который собирают в переменных. */
class CollectedTexts {
    /** У каждой процедуры свои переменные: `sql` в B — не `sql` из A. */
    private readonly units: {
        texts: Map<string, string>;
        /** Запросы, текст которых ещё дописывают. */
        uses: Map<string, IRslTableUse[]>;
        depth: number;
    }[] = [{ texts: new Map(), uses: new Map(), depth: 0 }];
    /** Открытые блоки: каждый закрывает свой End. */
    private depth = 0;
    /** Переменная, которой сейчас присваивают, и её прежний текст. */
    private assigned: { name: string; text: string } | undefined;

    /** Текст до этого присваивания; неизвестный — UNKNOWN_SQL. */
    before(name: string): string {
        return this.assigned?.name === name ? this.assigned.text : this.of(name);
    }

    set(name: string, text: string, uses: IRslTableUse[] = []): void {
        const unit = this.units[this.units.length - 1];

        unit.texts.set(name, text);
        unit.uses.set(name, uses);
    }

    started(name: string): IRslTableUse[] {
        return this.units[this.units.length - 1].uses.get(name) || [];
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
                this.units.push({
                    texts: new Map(), uses: new Map(), depth: this.depth
                });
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

        const continues = wordOf(tokens[at + 1]) === name &&
            isSymbolToken(tokens[at + 2], "+");

        this.assigned = { name, text };
        this.set(name, continues ? text + UNKNOWN_SQL : UNKNOWN_SQL,
            continues ? this.started(name) : []);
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

    const clause = [...text.matchAll(CLAUSE)].pop();

    return clause && SOURCES.has(clause[1].toLowerCase()) &&
        !ALIAS.test(text.slice(clause.index + clause[0].length)
            .replace(ENDS_WITH_SCHEMA, ""))
        ? "read"
        : "mention";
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
