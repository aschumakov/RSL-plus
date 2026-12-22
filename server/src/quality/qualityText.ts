import type { Range } from "vscode-languageserver";

import type { IIndexedModule } from "../workspaceIndex";
import { publicSource } from "./hiddenStrings";
import type {
    IRslQualityFinding,
    IRslQualityReport,
    IRslQualityUnitRow,
    RslQualityLevel
} from "./qualityTypes";

/** Сколько макросов попадает в скопированный отчёт. */
const MAX_UNITS = 15;
/** Столько мест у одного замечания: остальные видны в редакторе. */
const MAX_DETAILS = 12;
const LEVEL_TITLES: Array<[RslQualityLevel, string]> = [
    ["high", "Важно"],
    ["medium", "Стоит поправить"],
    ["low", "На заметку"]
];

/** Отчёт текстом: для замечания в ревью, задачи или вопроса к ИИ. */
export function formatRslQualityText(
    report: IRslQualityReport,
    source?: readonly string[]
): string {
    return [
        `Качество кода: ${report.title}`,
        "",
        ...describeRslQuality(report, source)
    ].join("\n");
}

/**
 * То же без заголовка: командная строка и агент ставят свой.
 *
 * С текстом файла у замечания есть ещё код правила и строка кода: по ним
 * агент правит место, не перечитывая файл.
 */
export function describeRslQuality(
    report: IRslQualityReport,
    source?: readonly string[]
): string[] {
    const lines: string[] = [];
    const units = [...report.units]
        .filter(unit => unit.findings > 0)
        .sort((left, right) => right.complexity - left.complexity);

    for (const unit of units.slice(0, MAX_UNITS)) {
        lines.push(
            `- ${unit.name} (строка ${lineOf(unit.range)}): ` +
            describeRslQualityUnit(unit)
        );
    }

    if (units.length > MAX_UNITS) {
        lines.push(`- и ещё ${units.length - MAX_UNITS}`);
    }

    if (report.complexity?.length) {
        lines.push("", "Из чего складывается сложность:");
        report.complexity.forEach(row => lines.push(
            `${"  ".repeat(row.depth)}- ${row.cost}: строки ` +
            `${lineOf(row.range)}–${row.range.end.line + 1}, ${row.text}`
        ));
    }

    for (const [level, title] of LEVEL_TITLES) {
        const findings = report.findings.filter(item => item.level === level);

        if (findings.length > 0) {
            lines.push("", title + ":");
            findings.forEach(item => lines.push(
                ...describe(report, item, source)
            ));
        }
    }

    if (report.limits.hideStrings) {
        lines.push("", "Значения строк и комментарии скрыты.");
    }

    if (report.problemsPending) {
        lines.push("", "Проверка файла ещё идёт: её сообщений в отчёте нет.");
    }

    if (report.findings.length === 0) {
        lines.push(...(lines.length > 0 ? [""] : []), "Замечаний нет.");
    }

    return lines;
}

export function describeRslQualityUnit(unit: IRslQualityUnitRow): string {
    return `сложность ${unit.complexity}, вложенность ${unit.nesting}, ` +
        `строк кода ${unit.codeLines}`;
}

function describe(
    report: IRslQualityReport,
    finding: IRslQualityFinding,
    source: readonly string[] | undefined
): string[] {
    const unit = finding.unit === undefined
        ? undefined
        : report.units[finding.unit];
    const owner = unit?.kind === "macro" && report.scope !== "macro"
        ? unit.name
        : "";
    const where = (owner ? ", " + owner : "") +
        (source ? ` [${ruleOf(finding)}]` : "");

    const details = finding.details || [];
    const code = source && finding.level !== "low" && details.length === 0
        ? codeOfFinding(finding, source)
        : undefined;

    return [
        `- строка ${lineOf(finding.range)}${where}` +
            (where ? ": " : ", ") + sentence(finding),
        ...(code ? ["    > " + code] : []),
        ...details.slice(0, MAX_DETAILS).map(detail =>
            `    - строка ${lineOf(detail.range)}: ${detail.text}`),
        ...(details.length > MAX_DETAILS
            ? [`    - и ещё мест: ${details.length - MAX_DETAILS}`]
            : []),
        ...(finding.fix || []).flatMap(fix => [
            `    Готовый вариант, строка ${lineOf(fix.range)}:`,
            ...fix.text.split("\n").map(line => "      " + line)
        ])
    ];
}

/** Имя правила: у сообщений Problems — их код, его и отключают. */
export function ruleOf({ rule, code }: IRslQualityFinding): string {
    return code || rule;
}

const MAX_CODE = 200;

/** Строки файла для отчёта: найденных паролей в них нет. */
export function reportSource(
    module: IIndexedModule,
    { limits }: IRslQualityReport
): string[] {
    return publicSource(module, limits.hideStrings).split(/\r\n|\r|\n/u);
}

/** Строка кода с замечанием. */
export function codeOfFinding(
    finding: IRslQualityFinding,
    source: readonly string[]
): string | undefined {
    const code = (source[finding.range.start.line] || "").trim();

    return !code || /^\/[/*]/u.test(code)
        ? undefined
        : code.length > MAX_CODE ? code.slice(0, MAX_CODE) + "…" : code;
}

/** Сообщение и совет одной строкой. */
export function sentence(finding: IRslQualityFinding): string {
    return finding.advice
        ? `${finding.message}. ${finding.advice}`
        : finding.message;
}

function lineOf(range: Range): number {
    return range.start.line + 1;
}
