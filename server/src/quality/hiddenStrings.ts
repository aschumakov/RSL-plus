import type { Diagnostic } from "vscode-languageserver";

import { sourceWithoutPasswords } from "../analysis/passwords";
import { normalizeIdentifier } from "../parsing/lexer";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Отчёт без значений строк.
 *
 * Распознать любой пароль или номер счёта по коду нельзя, поэтому для
 * передачи отчёта наружу есть режим попроще и надёжнее: в нём нет ни одной
 * строки и ни одного комментария. Имена, числа и устройство кода остаются.
 */

/** Короче этого значение ни о чём не говорит: `"Да"`, `","`. */
const MEANINGFUL = 3;
const HIDDEN = "***";

/** Что прячется целиком: строки, комментарии и SQL в `[ ... ]`. */
const HIDDEN_KINDS = new Set(["string", "comment", "square"]);

const sources = new WeakMap<IIndexedModule, Map<boolean, string>>();

/**
 * Текст файла для отчёта; смещения и номера строк не меняются.
 *
 * Готовится один раз на версию файла: его просят и сам отчёт, и его вывод, и
 * номера замечаний.
 */
export function publicSource(module: IIndexedModule, hide = false): string {
    const known = sources.get(module) || new Map<boolean, string>();
    let source = known.get(hide);

    if (source === undefined) {
        source = hide
            ? sourceWithoutStrings(module)
            : sourceWithoutPasswords(module);
        sources.set(module, known.set(hide, source));
    }

    return source;
}

/** Он же по строкам. */
export function publicLines(module: IIndexedModule, hide = false): string[] {
    return publicSource(module, hide).split(/\r\n|\r|\n/u);
}

function sourceWithoutStrings(module: IIndexedModule): string {
    let result = "";
    let from = 0;

    for (const { kind, start, end } of module.lex.tokens) {
        if (!HIDDEN_KINDS.has(kind)) {
            continue;
        }

        /* Кавычки, скобки и начало комментария остаются: видно, что было. */
        const inside = start + (kind === "comment" ? 2 : 1);
        const last = kind === "comment" ? end : end - 1;

        if (last > inside) {
            result += module.source.slice(from, inside) +
                module.source.slice(inside, last).replace(/[^\r\n]/g, "*");
            from = last;
        }
    }

    return result + module.source.slice(from);
}

/** Те же сообщения без значений строк этого файла. */
export function withoutStringValues(
    module: IIndexedModule,
    problems: readonly Diagnostic[]
): Diagnostic[] {
    const secret = secretsOf(module);
    const known = new Map<string, string>();

    return problems.map(problem => {
        let message = known.get(problem.message);

        if (message === undefined) {
            message = hideSecrets(problem.message, secret);
            known.set(problem.message, message);
        }

        return { ...problem, message };
    });
}

/**
 * Что нельзя показывать: строки, комментарии и SQL в скобках, как в коде и
 * со сжатыми пробелами — так их печатают куски кода в сообщениях.
 */
function secretsOf(module: IIndexedModule): string[] {
    const names = new Set<string>();
    const values = new Set<string>();
    const add = (value: string): void => {
        for (const variant of [value, value.replace(/\s+/gu, " ")]) {
            values.add(variant.trim());
        }
    };

    for (const token of module.syntax.tokens) {
        if (token.kind === "identifier") {
            names.add(normalizeIdentifier(token.value));
        }
    }

    for (const token of module.lex.tokens) {
        if (token.kind === "string") {
            add(token.raw.slice(1, -1));
            add(token.value);
        } else if (token.kind === "comment") {
            add(token.raw.replace(/^(?:\/\/|\/\*|--)/u, "")
                .replace(/\*\/$/u, ""));
        } else if (token.kind === "square") {
            add(token.raw.slice(1, -1));
        }
    }

    /* Имя из кода — не тайна, а без него сообщение не понять. */
    return [...values]
        .filter(value => value.length >= MEANINGFUL &&
            !names.has(normalizeIdentifier(value)))
        .sort((left, right) => right.length - left.length);
}

function hideSecrets(text: string, secret: readonly string[]): string {
    /* Строки и комментарии, в том числе оборванные многоточием. */
    let message = text
        .replace(/"(?:\\.|[^"\\])*(?:"|…)/gu,
            found => `"${HIDDEN}${found.endsWith("…") ? "…" : "\""}`)
        .replace(/\/\*[^]*?(?:\*\/|…)/gu,
            found => `/*${HIDDEN}${found.endsWith("…") ? "…" : "*/"}`);

    for (const value of secret) {
        if (message.includes(value)) {
            message = message.split(value).join(HIDDEN);
        }
    }

    return hideCutSecrets(message, secret);
}

/**
 * Кусок кода, обрезанный многоточием: `F("CANARY_0123…`. Значения целиком в
 * нём уже нет, есть только его начало — его и прячем.
 */
function hideCutSecrets(message: string, secret: readonly string[]): string {
    return message.replace(/[^…]+(?=…)/gu, before => {
        for (let from = 0; from <= before.length - MEANINGFUL; from++) {
            const tail = before.slice(from).trimStart();

            if (
                tail.length >= MEANINGFUL &&
                secret.some(value => value.startsWith(tail))
            ) {
                return before.slice(0, before.length - tail.length) + HIDDEN;
            }
        }

        return before;
    });
}
