import {
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import { wordOf } from "../codeUnits";

/**
 * Что делает с именем место, где оно написано.
 *
 * Один ответ на все проверки порядка выполнения. Пока каждая смотрела только
 * на само имя, `Var RsbThrow = 5` считалось брошенной ошибкой, а `u == NULL` —
 * присваиванием.
 */
export type RslVariableUse =
    /** `u.id` */
    | "member"
    /** Значение прочитали: переменная какой была, такой и осталась. */
    | "read"
    /** `u = …` */
    | "assign"
    /** Могли изменить: аргумент вызова, элемент, `@u`. */
    | "change";

/** Рядом с ними стоит значение, а не сама переменная. */
const VALUE_SIGNS = new Set([
    "==", "!=", "<", ">", "<=", ">=", "+", "-", "*", "/"
]);
const VALUE_WORDS = new Set(["and", "or", "not"]);
/** Скобка после них — не список аргументов. */
const CONDITIONS = new Set([
    "if", "elif", "while", "return", "and", "or", "not"
]);
/** После них имя объявляют или возвращают, а не вызывают. */
const NOT_A_STATEMENT = new Set([
    "var", "const", "private", "public", "local", "return", "macro", "class",
    "array", "record", "file", "and", "or", "not"
]);
const AFTER_STATEMENT = new Set(["end", "else", "elif", "onerror"]);

export function variableUseAt(
    tokens: readonly IRslToken[],
    at: number
): RslVariableUse {
    const next = tokens[at + 1];
    const previous = tokens[at - 1];

    if (isSymbolToken(next, ".")) {
        return "member";
    }

    if (isSymbolToken(next, "=")) {
        return "assign";
    }

    if (isSymbolToken(next, "(") || isSymbolToken(next, "[")) {
        return "change";
    }

    return isValueSign(previous) || isValueSign(next) ||
        isSymbolToken(previous, "=") || wordOf(previous) === "return" ||
        (isSymbolToken(previous, "(") && isSymbolToken(next, ")") &&
            CONDITIONS.has(wordOf(tokens[at - 2])))
        ? "read"
        : "change";
}

/**
 * Чему присваивают выражение, которое здесь начинается; -1 — ничему.
 *
 * `a = …`, `Var a: String = …` и `obj.a = …`: ответ — место имени `a`.
 */
export function assignedNameAt(
    tokens: readonly IRslToken[],
    start: number
): number {
    if (!isSymbolToken(tokens[start - 1], "=")) {
        return -1;
    }

    const at = isSymbolToken(tokens[start - 3], ":") ? start - 4 : start - 2;

    return tokens[at]?.kind === "identifier" ? at : -1;
}

/**
 * Записывают ли в переменную прямо здесь: `u = …`, `u[1] = …` или `@u`.
 *
 * Уже, чем `change`: аргумент вызова мог измениться, но на вопрос «кто это
 * меняет» отвечают места, где запись видна.
 */
export function isWrittenAt(
    tokens: readonly IRslToken[],
    at: number
): boolean {
    let next = at + 1;

    while (isSymbolToken(tokens[next], "[")) {
        let depth = 0;

        do {
            depth += isSymbolToken(tokens[next], "[") ? 1
                : isSymbolToken(tokens[next], "]") ? -1 : 0;
            next++;
        } while (depth > 0 && next < tokens.length);
    }

    return isSymbolToken(tokens[next], "=") ||
        isSymbolToken(tokens[at - 1], "@");
}

function isValueSign(token: IRslToken | undefined): boolean {
    return token !== undefined && (token.kind === "symbol"
        ? VALUE_SIGNS.has(token.raw)
        : VALUE_WORDS.has(wordOf(token)));
}

/**
 * Вызов ли это: `Имя(…)`, отдельный оператор `Имя;` или член объекта —
 * `rslDefCon.CommitTrans` пишут и без скобок. `d.CommitDate = …` — поле.
 *
 * Процедуру без скобок внутри выражения узнают по объявлению: см.
 * RslCallEffects.
 */
export function isCallAt(tokens: readonly IRslToken[], at: number): boolean {
    const next = tokens[at + 1];
    const previous = tokens[at - 1];

    if (isSymbolToken(next, "=")) {
        return false;
    }

    if (isAfterDot(tokens, at) || isSymbolToken(next, "(")) {
        return !NOT_A_STATEMENT.has(wordOf(previous)) ||
            VALUE_WORDS.has(wordOf(previous)) || wordOf(previous) === "return";
    }

    return (next === undefined || isSymbolToken(next, ";") ||
            AFTER_STATEMENT.has(wordOf(next))) &&
        (previous === undefined || (previous.kind === "symbol"
            ? previous.raw === ";" || previous.raw === ")"
            : !NOT_A_STATEMENT.has(wordOf(previous))));
}

/**
 * Каким по счёту аргументом стоит имя в скобках, открытых на `open`; у
 * метода после точки — тоже: `d.Execute(a, x)` — x второй.
 */
export function argumentIndexOf(
    tokens: readonly IRslToken[],
    open: number,
    at: number
): number {
    let position = 0;
    let depth = 0;

    for (let index = open + 1; index < at; index++) {
        const token = tokens[index];

        if (isSymbolToken(token, "(")) {
            depth++;
        } else if (isSymbolToken(token, ")")) {
            depth--;
        } else if (depth === 0 && isSymbolToken(token, ",")) {
            position++;
        }
    }

    return position;
}

/**
 * Меняет ли это место переменную: присваивание, `@имя`, счётчик цикла,
 * встроенная функция ввода — `GetInt(id)` пишет в переменную и без `@`.
 */
export function isWritten(tokens: readonly IRslToken[], index: number): boolean {
    const word = (at: number): string => tokens[at]?.kind === "identifier"
        ? normalizeIdentifier(tokens[at].value)
        : "";

    if (
        isSymbolToken(tokens[index + 1], "=") ||
        isSymbolToken(tokens[index - 1], "@")
    ) {
        return true;
    }

    const open = word(index - 1) === "var" ? index - 2 : index - 1;

    if (isSymbolToken(tokens[open], "(") && word(open - 1) === "for") {
        return true;
    }

    /* Ввод пишет в первый аргумент, GetParm и ReadBlob — во второй. */
    for (let at = index - 1; at > 0 && !isSymbolToken(tokens[at], ";"); at--) {
        if (isSymbolToken(tokens[at], "(")) {
            return WRITING_BUILTINS.has(word(at - 1));
        }
    }

    return false;
}

const WRITING_BUILTINS = new Set([
    "getint", "getdouble", "getmoney", "getnumeric", "getstring",
    "getstringr", "gettime", "getdate", "getparm", "readblob"
]);
