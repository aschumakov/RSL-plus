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
        if (kind !== "string" && kind !== "comment") {
            continue;
        }

        /* Кавычки и начало комментария остаются: видно, что здесь было. */
        const inside = start + (kind === "string" ? 1 : 2);
        const last = kind === "string" ? end - 1 : end;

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
    const names = new Set<string>();
    const values = new Set<string>();

    for (const token of module.syntax.tokens) {
        if (token.kind === "identifier") {
            names.add(normalizeIdentifier(token.value));
        } else if (token.kind === "string") {
            for (const value of [token.raw.slice(1, -1), token.value]) {
                values.add(value.trim());
            }
        }
    }

    /* Имя из кода — не тайна, а без него сообщение не понять. */
    const secret = [...values]
        .filter(value => value.length >= MEANINGFUL &&
            !names.has(normalizeIdentifier(value)))
        .sort((left, right) => right.length - left.length);
    const known = new Map<string, string>();

    return problems.map(problem => {
        let message = known.get(problem.message);

        if (message === undefined) {
            message = problem.message
                .replace(/"(?:\\.|[^"\\])*"/gu, `"${HIDDEN}"`);

            for (const value of secret) {
                if (message.includes(value)) {
                    message = message.split(value).join(HIDDEN);
                }
            }

            known.set(problem.message, message);
        }

        return { ...problem, message };
    });
}
