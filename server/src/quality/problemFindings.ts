import type { Diagnostic, Range } from "vscode-languageserver";

import { startsWithin } from "../core/documentPosition";
import type { IIndexedModule } from "../workspaceIndex";
import { excerpt } from "../analysis/codeUnits";
import type { IRslQualityFinding, RslQualityLevel } from "./qualityTypes";

/** Мелочь: одна строка на вид, важнее «на заметку» не бывает. */
const MINOR = new Set([
    "unused-declaration", "unused-import", "redundant-import",
    "duplicate-import", "deprecated-declaration", "shadowed-declaration",
    "implicit-string-concatenation", "redundant-header-semicolon",
    "duplicate-semicolon", "empty-declarator", "empty-declaration"
]);
/** Для ревью важнее, чем их уровень в Problems. */
const RAISED = new Map<string, RslQualityLevel>([
    ["transaction-not-closed", "high"],
    ["unset-variable", "high"],
    ["sql-error-ignored", "medium"]
]);
/**
 * Предупреждения о том, что код, вероятно, работает не так, как задумано.
 *
 * В отчёте они стоят отдельно: среди неиспользуемых переменных и забытых
 * debugbreak их не заметить. Всё с уровнем «ошибка» попадает туда же.
 */
const DEFECTS = new Set([
    "ambiguous-reference", "argument-count", "argument-type",
    "assignment-to-constant", "assignment-to-method", "binary-file",
    "class-parameter-in-method",
    "condition-assignment", "conflicting-import", "constant-condition",
    "duplicate-branch-condition", "duplicate-operand",
    "incompatible-override", "member-on-scalar-type",
    "missing-byte-order-mark", "missing-macro", "missing-reference-argument",
    "self-comparison", "sql-glued-words", "sql-parameter-duplicate",
    "sql-parameter-missing", "sql-parameter-order", "sql-syntax",
    "sql-without-where", "transaction-not-closed", "undeclared-variable",
    "unknown-member", "unknown-special-variable", "unknown-variable",
    "unset-variable", "unused-expression", "use-before-declaration"
]);
/** Остальное видно по отдельности, пока его немного. */
const GROUP_FROM = 4;
const NAMED_PLACES = 5;
/** Виды, у которых место сообщения — само имя: его и называем. */
const NAMED: Record<string, string> = {
    "unused-declaration": "Объявлено, но не используется",
    "unused-import": "Import, возможно, не нужны",
    "redundant-import": "Import, которые приходят и через другие модули",
    "deprecated-declaration": "Устаревшие конструкции",
    "implicit-string-concatenation": "Строки соединены без «+»",
    "undeclared-variable": "Переменные без объявления",
    "unknown-variable": "Имена не найдены"
};

/**
 * Сообщения Problems в отчёте о качестве.
 *
 * Они не считаются заново, а берутся готовыми — с теми же уровнями и
 * отключёнными правилами, что видит пользователь.
 */
export function describeProblems(
    module: IIndexedModule,
    problems: readonly Diagnostic[],
    /** Макрос или класс; нет — весь файл. */
    within: Range | undefined
): IRslQualityFinding[] {
    const groups = new Map<string, Diagnostic[]>();

    for (const problem of problems) {
        if (
            /* О вклеенных в SQL значениях отчёт говорит сам и подробнее. */
            problem.code === "sql-value" ||
            within && !startsWithin(within, problem.range)
        ) {
            continue;
        }

        const key = `${String(problem.code)} ${problem.severity}`;
        const group = groups.get(key);

        if (group) {
            group.push(problem);
        } else {
            groups.set(key, [problem]);
        }
    }

    return [...groups.values()].flatMap(group => {
        const code = String(group[0].code);

        return group.length > 1 &&
            (MINOR.has(code) || group.length >= GROUP_FROM)
            ? [describeGroup(module, code, group)]
            : group.map(problem => finding(problem, problem.message));
    });
}

function describeGroup(
    module: IIndexedModule,
    code: string,
    group: readonly Diagnostic[]
): IRslQualityFinding {
    const names = [...new Set(group.map(problem =>
        textAt(module, problem.range)))];
    const title = NAMED[code];
    /* Одинаковое сообщение повторять незачем: различаются только места. */
    const same = group.every(({ message }) => message === group[0].message);

    return {
        ...finding(group[0], title
            ? `${title}: ${names.slice(0, NAMED_PLACES).join(", ")}` +
                (names.length > NAMED_PLACES
                    ? ` и ещё ${names.length - NAMED_PLACES}`
                    : "")
            : `${group[0].message} — и ещё таких же: ${group.length - 1}`),
        details: group.map(problem => ({
            range: problem.range,
            text: same
                ? lineAt(module, problem)
                : problem.message
        }))
    };
}

function finding(problem: Diagnostic, message: string): IRslQualityFinding {
    return {
        rule: "problem",
        code: String(problem.code ?? ""),
        level: levelOf(problem),
        ...(isDefect(problem) ? { defect: true } : {}),
        range: problem.range,
        message,
        advice: ""
    };
}

function isDefect({ code, severity = 1 }: Diagnostic): boolean {
    const name = String(code);

    return !MINOR.has(name) &&
        (severity === 1 || severity === 2 && DEFECTS.has(name));
}

function levelOf(problem: Diagnostic): RslQualityLevel {
    if ((problem.severity ?? 1) === 1) {
        return "high";
    }

    const code = String(problem.code);

    return RAISED.get(code) ||
        (problem.severity === 2 && !MINOR.has(code) ? "medium" : "low");
}

/** Строка кода с этим местом. */
function lineAt(module: IIndexedModule, { range }: Diagnostic): string {
    const lines = module.lex.lineStarts;

    return excerpt(
        module.source,
        lines[range.start.line],
        lines[range.start.line + 1] ?? module.source.length
    );
}

function textAt(module: IIndexedModule, { start, end }: Range): string {
    const lines = module.lex.lineStarts;

    return excerpt(
        module.source,
        lines[start.line] + start.character,
        lines[end.line] + end.character,
        40
    );
}
