import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { isSymbolToken, type IRslToken } from "../lexer";
import type { IIndexedModule } from "../workspaceIndex";
import { createTokenDiagnostic } from "./diagnosticFactory";

/**
 * Пароль, записанный прямо в коде.
 *
 * Два случая: строка присвоена переменной с говорящим именем и пароль внутри
 * строки подключения. Само значение в сообщение не попадает: Problems и
 * отчёты читают и пересылают.
 */
export const RSL_HARDCODED_PASSWORD_CODE = "hardcoded-password";

const NAME = /(?:password|passwd|pwd|пароль)_?$|(?:^|_)pass$|[a-z]Pass$/iu;
/** `[a-z]Pass` — по регистру, иначе сюда попадёт и `bypass`. */
const CAMEL = /[a-z]Pass$/u;
const PLAIN_PASS = /[a-z]pass$/iu;
/** Имя поля, подпись, XML и шаблон паролем не бывают. */
const VALUE = /^(?!t_)[^\s<>:?&]{4,}$/iu;
const CONNECTION = /\b(?:data source|dsn|provider|server|user id|uid)\s*=/iu;
const INSIDE = /\b(?:password|pwd)\s*=\s*[^\s;'"?:&+<>{}]{3,}/iu;

export function buildRslPasswordDiagnostics(
    module: IIndexedModule
): Diagnostic[] {
    return passwordTokens(module.syntax.tokens).map(token =>
        createTokenDiagnostic(
            token,
            DiagnosticSeverity.Warning,
            "Пароль записан прямо в коде: его увидит каждый, у кого " +
                "есть исходники. Храните его в настройках",
            RSL_HARDCODED_PASSWORD_CODE
        ));
}

/**
 * Текст файла со звёздочками на месте паролей; смещения не меняются.
 *
 * Для отчётов: на строке с паролем бывает и другое замечание, и правило о
 * паролях бывает выключено.
 */
export function sourceWithoutPasswords(module: IIndexedModule): string {
    let result = "";
    let from = 0;

    for (const { start, end } of passwordTokens(module.syntax.tokens)) {
        result += module.source.slice(from, start + 1) +
            "*".repeat(end - start - 2);
        from = end - 1;
    }

    return result + module.source.slice(from);
}

function passwordTokens(tokens: readonly IRslToken[]): IRslToken[] {
    const result: IRslToken[] = [];

    for (let at = 0; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind !== "string") {
            continue;
        }

        const owner = assignedName(tokens, at);

        if (
            (owner?.kind === "identifier" && isPassword(owner, token) &&
                /* `pwd = "Введите" + …` — уже не значение, а сборка. */
                !isSymbolToken(tokens[at + 1], "+")) ||
            (token.value.includes("=") && CONNECTION.test(token.value) &&
                INSIDE.test(token.value))
        ) {
            result.push(token);
        }
    }

    return result;
}

/** Чему присваивают строку: `a = "…"`, `a: string = "…"`, `a = ("…")`. */
function assignedName(
    tokens: readonly IRslToken[],
    index: number
): IRslToken | undefined {
    let at = index - 1;

    while (isSymbolToken(tokens[at], "(")) {
        at--;
    }

    if (!isSymbolToken(tokens[at], "=")) {
        return undefined;
    }

    return isSymbolToken(tokens[at - 2], ":")
        ? tokens[at - 3]
        : tokens[at - 1];
}

function isPassword(owner: IRslToken, { value }: IRslToken): boolean {
    const name = owner.raw;

    return NAME.test(name) &&
        (CAMEL.test(name) || !PLAIN_PASS.test(name)) &&
        VALUE.test(value) &&
        /* `Password = "Password"` — имя настройки, а не её значение. */
        !NAME.test(value);
}
