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
 * Ошибки разбора: с ними макрос не скомпилируется.
 *
 * Уровень им задать можно, а подавить комментарием — нет: см. suppression.
 */
export const RSL_SYNTAX_ERROR_CODES: readonly string[] = [
    "expected-array-name",
    "expected-base-class",
    "expected-condition",
    "expected-dictionary-name",
    "expected-expression-operand",
    "expected-file-name",
    "expected-identifier",
    "expected-import-name",
    "expected-initializer-expression",
    "expected-key-number",
    "expected-parameter",
    "expected-return-type",
    "expected-type",
    "expected-variable-name",
    "expected-with-target",
    "invalid-assignment-target",
    "invalid-dictionary-name",
    "invalid-file-name",
    "invalid-for-header",
    "missing-closing-parenthesis",
    "missing-comma",
    "missing-const-initializer",
    "missing-member-name",
    "missing-opening-parenthesis",
    "missing-operand",
    "missing-semicolon",
    "multiple-inheritance-not-supported",
    "too-many-object-arguments",
    "trailing-comma",
    "unexpected-modifier"
];

/**
 * Коды, которые сервер умеет выдавать.
 *
 * Нужны, чтобы сказать о настройке с опечаткой. Молчать нельзя: правило,
 * названное с ошибкой, просто не применяется, и понять это по поведению
 * невозможно — выглядит как «настройка не работает».
 *
 * Здесь все коды: полноту сверяет с исходниками
 * tests/rule-severity-suppression.test.js.
 */
export const RSL_KNOWN_DIAGNOSTIC_CODES: readonly string[] = [
    ...RSL_SYNTAX_ERROR_CODES,
    "ambiguous-import",
    "ambiguous-reference",
    "argument-count",
    "argument-type",
    "assignment-to-constant",
    "assignment-to-method",
    "binary-file",
    "branch-without-if",
    "builtin-redefinition",
    "class-parameter-in-method",
    "condition-assignment",
    "conflicting-import",
    "constant-condition",
    "core-private-member-through-this",
    "cyclic-import",
    "deprecated-declaration",
    "duplicate-branch-condition",
    "duplicate-declaration",
    "duplicate-else",
    "duplicate-import",
    "duplicate-import-basename",
    "duplicate-onerror",
    "duplicate-operand",
    "duplicate-semicolon",
    "elif-after-else",
    "empty-declaration",
    "empty-declarator",
    "extra-byte-order-mark",
    "extra-closing-bracket",
    "extra-end",
    "hardcoded-password",
    "identifier-too-long",
    "implicit-string-concatenation",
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
    "platform-module-not-imported",
    "redundant-header-semicolon",
    "redundant-import",
    "self-assignment",
    "self-comparison",
    "self-import",
    "shadowed-declaration",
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
    "string-literal-too-long",
    "transaction-not-closed",
    "unclosed-comment",
    "unclosed-square-block",
    "unclosed-string",
    "undeclared-variable",
    "unknown-base-class",
    "unknown-member",
    "unknown-special-variable",
    "unknown-suppression-code",
    "unknown-variable",
    "unreachable-after-unit-end",
    "unreachable-code",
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
