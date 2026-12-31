/**
 * Имена правил диагностики и их уровней — без самих диагностик.
 *
 * Нужны и файлу настроек проекта (core), и применению уровней (diagnostics):
 * настройку проверяют при чтении, чтобы сразу назвать опечатку. Поэтому
 * список кодов живёт здесь, в нижнем слое, а применение — в diagnostics.
 */

/** Что можно назначить правилу. */
export type RslRuleSeverity =
    "none" | "hint" | "information" | "warning" | "error";

export type RslRuleSeverityMap = Record<string, RslRuleSeverity>;

const SEVERITY_NAMES = new Set<RslRuleSeverity>([
    "none", "hint", "information", "warning", "error"
]);

/**
 * Коды, которые сервер умеет выдавать.
 *
 * Нужны, чтобы сказать о настройке с опечаткой. Молчать нельзя: правило,
 * названное с ошибкой, просто не применяется, и понять это по поведению
 * невозможно — выглядит как «настройка не работает».
 */
export const RSL_KNOWN_DIAGNOSTIC_CODES: readonly string[] = [
    "ambiguous-import",
    "argument-count",
    "argument-type",
    "binary-file",
    "ambiguous-reference",
    "assignment-to-constant",
    "assignment-to-method",
    "branch-without-if",
    "builtin-redefinition",
    "class-parameter-in-method",
    "constant-condition",
    "cyclic-import",
    "deprecated-declaration",
    "duplicate-branch-condition",
    "duplicate-declaration",
    "duplicate-else",
    "duplicate-import",
    "duplicate-import-basename",
    "duplicate-onerror",
    "duplicate-operand",
    "elif-after-else",
    "empty-declarator",
    "empty-declaration",
    "extra-byte-order-mark",
    "extra-closing-bracket",
    "extra-end",
    "hardcoded-password",
    "identifier-too-long",
    "import-inside-macro",
    "import-resolution",
    "incompatible-override",
    "incomplete-context",
    "invalid-money-constant",
    "invalid-onerror-context",
    "local-visibility-violation",
    "macro-file-name-too-long",
    "member-on-scalar-type",
    "missing-byte-order-mark",
    "missing-closing-bracket",
    "missing-end",
    "missing-macro",
    "missing-reference-argument",
    "no-declaration",
    "overwritten-value",
    "shadowed-declaration",
    "redundant-import",
    "self-assignment",
    "self-comparison",
    "self-import",
    "string-literal-too-long",
    "unclosed-comment",
    "platform-module-not-imported",
    "condition-assignment",
    "conflicting-import",
    "single-quoted-string",
    "special-name-parameter",
    "sql-error-ignored",
    "sql-glued-words",
    "sql-parameter-duplicate",
    "sql-parameter-extra",
    "sql-parameter-missing",
    "sql-parameter-order",
    "sql-syntax",
    "sql-value",
    "sql-without-where",
    "transaction-not-closed",
    "unclosed-square-block",
    "unclosed-string",
    "undeclared-variable",
    "unknown-base-class",
    "unknown-member",
    "unknown-special-variable",
    "unknown-variable",
    "unreachable-code",
    "unreachable-after-unit-end",
    "unset-variable",
    "unused-declaration",
    "unused-expression",
    "unused-import",
    "use-before-declaration"
];

const KNOWN = new Set(RSL_KNOWN_DIAGNOSTIC_CODES);

/**
 * Приводит настройку к виду, в котором её можно применять.
 *
 * Неизвестный код и неизвестный уровень не применяются, а называются: тихо
 * проигнорированная настройка выглядит как поломка сервера.
 */
export function normalizeRslRuleSeverity(
    rules: Readonly<Record<string, unknown>> | undefined,
    onProblem?: (message: string) => void
): RslRuleSeverityMap | undefined {
    if (!rules) {
        return undefined;
    }

    const result: RslRuleSeverityMap = {};
    let count = 0;

    for (const [code, value] of Object.entries(rules)) {
        if (typeof value !== "string" || !SEVERITY_NAMES.has(value as RslRuleSeverity)) {
            onProblem?.(
                "Правило «" + code + "»: неизвестный уровень " +
                JSON.stringify(value) + "; допустимы none, hint, information, " +
                "warning, error"
            );

            continue;
        }

        if (!KNOWN.has(code)) {
            onProblem?.(
                "Правило «" + code + "»: такого кода диагностики нет"
            );

            continue;
        }

        result[code] = value as RslRuleSeverity;
        count++;
    }

    return count > 0 ? result : undefined;
}

/**
 * Уровни по умолчанию: правила, выключенные, пока их не включат явно.
 *
 * `macro-file-name-too-long` — норма «имя макрофайла не длиннее 24
 * символов» из документации. Современный RSL её не проверяет: модули из 29
 * символов работают в проде, и на рабочем проекте правило давало 52 ошибки
 * на исправных файлах. Для старых версий RSL его включают настройкой
 * `rslPlus.diagnostics.rules`.
 */
export const RSL_DEFAULT_RULE_SEVERITY: Readonly<RslRuleSeverityMap> =
    Object.freeze({
        "macro-file-name-too-long": "none"
    });
