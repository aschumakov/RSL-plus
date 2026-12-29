import type { Diagnostic, Range } from "vscode-languageserver";

import { createWorkSlice } from "../core/timeSlice";
import { readRslSuppression } from "../diagnostics/suppression";
import {
    findTransactionWaits
} from "../analysis/transactions";
import { rangeInModule } from "../core/documentPosition";
import type { IRslToken } from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import { uriFileName } from "../core/uriFileName";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    collectCodeUnits,
    excerpt,
    fullUnitName,
    headerEnd,
    tokensBetween,
    unitNodeAt,
    unitsNamed,
    type ICodeUnit
} from "../analysis/codeUnits";
import {
    heaviestPart,
    measureComplexity,
    type IComplexityPart,
    type IUnitComplexity
} from "./complexity";
import { adviseExtraction } from "./extractionAdvice";
import { publicSource, withoutStringValues } from "./hiddenStrings";
import { findNamelessValues } from "./namelessValues";
import { describeProblems } from "./problemFindings";
import {
    DEFAULT_QUALITY_SETTINGS,
    type IRslComplexityRow,
    type IRslQualityFinding,
    type IRslQualityReport,
    type IRslQualitySettings,
    type IRslQualityUnitRow,
    type RslQualityLevel,
    type RslQualityRule
} from "./qualityTypes";
import { findRepeatedCode } from "./repeatedCode";
import { createModuleSqlScan } from "../analysis/sql/sqlRunner";
import {
    sqlTextOf,
    type ISqlTextUse
} from "../analysis/sql/sqlText";
import {
    describeSqlUses,
    describeTransactionWaits,
    earlyExitLevels,
    findCommentedCode,
    findLongConditions,
    findSameBranches,
    findSilentErrors,
    findSqlInLoops
} from "./unitChecks";

/**
 * С этой сложности макрос пора делить, а не просто иметь в виду.
 *
 * На рабочем проекте за ней 3,6 % макросов; порог «обратить внимание» — 15, как
 * у SonarQube и BSL Language Server, — превышают 13 %.
 */
const HIGH_COMPLEXITY = 50;
/** Повтор такой длины заметно утяжеляет файл. */
const LONG_REPEAT = 40;
/** Доля сложности, меньше которой строка в разборе ничего не объясняет. */
const VISIBLE_SHARE = 0.1;
const SPLIT_BY_MEANING = "Разделите на процедуры по смыслу.";
const MAX_COMPLEXITY_ROWS = 20;
const LEVELS: Record<RslQualityLevel, number> = { high: 0, medium: 1, low: 2 };

export interface IRslQualityRequest {
    /** Место курсора: отчёт о макросе или классе под ним. Нет — о файле. */
    offset?: number;
    /** То же по имени: «Макрос», «Класс» или «Класс.Метод». */
    unitName?: string;
    settings?: IRslQualitySettings;
    /** Проект: без него подключённые процедуры неизвестны. */
    index?: WorkspaceIndex;
    /** Готовые сообщения Problems; undefined — их ещё нет. */
    problems?: readonly Diagnostic[];
    isCancelled?(): boolean;
}

/**
 * Отчёт о файле либо о макросе или классе под курсором.
 *
 * undefined — запрос отменён либо нет такого макроса или класса.
 * Работа идёт порциями: пока считается большой файл, подсказки отвечают.
 */
export async function buildRslQualityReport(
    original: IIndexedModule,
    request: IRslQualityRequest = {}
): Promise<IRslQualityReport | undefined> {
    const limits = request.settings || DEFAULT_QUALITY_SETTINGS;
    /* Отчёт пересылают: куски кода в нём берутся из текста без паролей. */
    const module: IIndexedModule = {
        ...original,
        source: publicSource(original, limits.hideStrings)
    };
    const problems = limits.hideStrings
        ? withoutStringValues(original, request.problems || [])
        : request.problems || [];
    const whole = module.syntax.root;
    const root = request.unitName !== undefined
        ? unitsNamed(whole, request.unitName)[0]?.node
        : request.offset === undefined
            ? whole
            : unitNodeAt(whole, request.offset);

    if (!root) {
        return undefined;
    }

    const slice = createWorkSlice();
    const sqlRuns = await findSqlRuns(module, request.index, slice);
    const waitsOf = findTransactionWaits(module, request.index);
    const { isSuppressed } = readRslSuppression(module.lex.tokens);
    const units: IRslQualityUnitRow[] = [];
    const findings: IRslQualityFinding[] = [];
    let complexity: IRslComplexityRow[] | undefined;

    for (const unit of collectCodeUnits(module, root)) {
        const measured = measureUnit(
            module, unit, limits, sqlRuns, request.index
        );

        measured.findings.push(
            ...describeTransactionWaits(module, waitsOf(unit))
        );

        if (limits.sqlConcatenation) {
            measured.findings.push(
                ...describeSqlUses(
                    module, unit, measured.sqlUses, request.index
                )
                    .filter(item =>
                        !isSuppressed(item.rule, item.range.start.line))
                    /* Готовый вариант — это и есть текст запроса. */
                    .map(item => limits.hideStrings
                        ? { ...item, fix: undefined }
                        : item)
            );
        }

        /* Код вне макросов есть почти всегда: Import и переменные. */
        if (
            unit.kind === "macro" || measured.findings.length > 0 ||
            measured.row.complexity > 0
        ) {
            measured.findings.forEach(item => { item.unit = units.length; });
            units.push(measured.row);
            findings.push(...measured.findings);
        }

        if (unit.node === root && root.kind === "MacroDeclaration") {
            complexity = complexityRows(module, measured.complexity);
        }

        await slice.yieldIfNeeded();

        if (request.isCancelled?.()) {
            return undefined;
        }
    }

    const range = rangeInModule(module, root.start, root.end);
    const unitOf = unitsByLine(units);

    for (const finding of [
        ...describeRepeats(module, root),
        ...describeProblems(module, problems, range),
        ...(limits.repeatedValues > 0
            ? findNamelessValues(
                module,
                tokensBetween(module.syntax.tokens, root.start, root.end),
                limits.repeatedValues
            )
            : []),
        ...findCommentedCode(module, range)
    ]) {
        /* Группа сообщений из разных макросов ни к одному не относится. */
        const places = new Set(
            finding.rule === "repeat" || !finding.details
                ? [unitOf(finding.range.start.line)]
                : finding.details.map(detail =>
                    unitOf(detail.range.start.line))
        );
        const [at] = places;

        findings.push({
            ...finding,
            /* Константа нужна всему файлу, а не макросу первой строки. */
            unit: places.size > 1 || at < 0 ||
                (finding.rule === "constant" && units.length > 1)
                ? undefined
                : at
        });
    }

    for (const finding of findings) {
        if (DEFECTS.has(finding.rule)) {
            finding.defect = true;
        }

        const row = finding.unit === undefined
            ? undefined
            : units[finding.unit];

        if (row) {
            row.findings++;

            if (!row.level || LEVELS[finding.level] < LEVELS[row.level]) {
                row.level = finding.level;
            }
        }
    }

    findings.sort((left, right) =>
        Number(right.defect === true) - Number(left.defect === true) ||
        LEVELS[left.level] - LEVELS[right.level] ||
        Number(ADVICE.has(left.rule)) - Number(ADVICE.has(right.rule)) ||
        left.range.start.line - right.range.start.line);

    return {
        scope: root.kind === "MacroDeclaration"
            ? "macro"
            : root.kind === "ClassDeclaration" ? "class" : "file",
        uri: module.uri,
        title: root === whole
            ? uriFileName(module.uri)
            : fullUnitName(whole, root),
        range,
        limits,
        units,
        findings,
        totals: totalsOf(findings),
        problemsPending: request.problems ? undefined : true,
        complexity
    };
}

function totalsOf(
    findings: readonly IRslQualityFinding[]
): IRslQualityReport["totals"] {
    const totals = { defects: 0, high: 0, medium: 0, low: 0 };

    for (const { defect, level } of findings) {
        totals[defect ? "defects" : level]++;
    }

    return totals;
}

/** Свои проверки отчёта, которые тоже говорят о возможной ошибке. */
const DEFECTS: ReadonlySet<RslQualityRule> = new Set<RslQualityRule>([
    "same-branches", "onerror", "transaction-wait"
]);
/** Советы об устройстве кода: в своём уровне идут после дефектов. */
const ADVICE: ReadonlySet<RslQualityRule> = new Set<RslQualityRule>([
    "complexity", "nesting", "length", "parameters", "condition",
    "commented-code", "constant", "repeat"
]);

interface IMeasuredUnit {
    row: IRslQualityUnitRow;
    findings: IRslQualityFinding[];
    complexity: IUnitComplexity;
    sqlUses: readonly ISqlTextUse[];
}

/** Те же запуски, что проверяются в Problems. */
async function findSqlRuns(
    module: IIndexedModule,
    index: WorkspaceIndex | undefined,
    slice: ReturnType<typeof createWorkSlice>
): Promise<ReadonlySet<number>> {
    const scan = createModuleSqlScan(module, index);

    while (scan?.step()) {
        await slice.yieldIfNeeded();
    }

    return new Set(scan?.calls.map(({ token }) => token.start));
}

function measureUnit(
    module: IIndexedModule,
    unit: ICodeUnit,
    limits: IRslQualitySettings,
    /** Запуски SQL во всём файле: места имён вызовов. */
    sqlRuns: ReadonlySet<number>,
    index: WorkspaceIndex | undefined
): IMeasuredUnit {
    const complexity = measureComplexity(unit);
    const sql = sqlTextOf(module, unit, index);
    const runs = unit.tokens.filter(({ start }) => sqlRuns.has(start));
    const { codeLines, sqlLines } = countLines(unit.tokens, sql.literals);
    const row: IRslQualityUnitRow = {
        name: unit.name,
        kind: unit.kind,
        range: rangeInModule(module, unit.node.start, unit.node.end),
        codeLines,
        sqlLines,
        complexity: complexity.total,
        nesting: complexity.deepest.length,
        parameters: unit.kind === "macro"
            ? unit.node.children.filter(child =>
                child.kind === "Parameter").length
            : 0,
        sqlCalls: runs.length,
        findings: 0
    };

    return {
        row,
        complexity,
        sqlUses: sql.uses,
        findings: [
            ...describeSize(module, unit, complexity, row, limits),
            ...findSameBranches(module, unit, complexity),
            ...findLongConditions(module, complexity),
            ...findSilentErrors(module, unit, complexity),
            ...findSqlInLoops(module, complexity, runs)
        ]
    };
}

/** Сложность, вложенность, длина и число параметров. */
function describeSize(
    module: IIndexedModule,
    unit: ICodeUnit,
    complexity: IUnitComplexity,
    row: IRslQualityUnitRow,
    limits: IRslQualitySettings
): IRslQualityFinding[] {
    const result: IRslQualityFinding[] = [];
    const header = rangeInModule(
        module,
        unit.node.start,
        unit.kind === "macro"
            ? unit.node.parameterListEnd ?? headerEnd(unit.node)
            : unit.node.start
    );
    const exceeds = (value: number, limit: number): boolean =>
        limit > 0 && value > limit;
    const complex = exceeds(row.complexity, limits.maxComplexity);
    const long = exceeds(row.codeLines, limits.maxLines);
    if (complex) {
        result.push({
            rule: "complexity",
            level: row.complexity > HIGH_COMPLEXITY ? "high" : "medium",
            range: header,
            message: `Сложность ${row.complexity} при пороге ` +
                `${limits.maxComplexity}`,
            ...adviseSplitting(module, unit, complexity, limits)
        });
    }

    if (long) {
        result.push({
            rule: "length",
            level: "medium",
            range: header,
            message: `Строк кода ${row.codeLines} при пороге ` +
                `${limits.maxLines}`,
            /* О блоках уже сказано в замечании о сложности. */
            ...(complex
                ? { advice: SPLIT_BY_MEANING }
                : adviseSplitting(module, unit, complexity, limits))
        });
    }

    if (exceeds(row.nesting, limits.maxNesting)) {
        const innermost = complexity.deepest[complexity.deepest.length - 1];
        const levels = earlyExitLevels(unit, complexity.deepest);

        result.push({
            rule: "nesting",
            level: "medium",
            range: rangeInModule(module, innermost.start, headerEnd(innermost)),
            message: `Вложенность ${row.nesting} при пороге ` +
                `${limits.maxNesting}`,
            advice: levels > 0
                ? "Замените внешние условия ранним выходом «if (not …) " +
                    `return; end;»: уровней станет меньше на ${levels}.`
                : "Вынесите внутренний блок в процедуру.",
            details: complexity.deepest.map(node => ({
                range: rangeInModule(module, node.start, headerEnd(node)),
                text: headerText(module, node)
            }))
        });
    }

    if (exceeds(row.parameters, limits.maxParameters)) {
        result.push({
            rule: "parameters",
            level: "low",
            range: header,
            message: `Параметров ${row.parameters} при пороге ` +
                `${limits.maxParameters}`,
            advice: "Соберите связанные параметры в класс или запись."
        });
    }

    return result;
}

/** Какие блоки вынести; нечего — с какого начать. */
function adviseSplitting(
    module: IIndexedModule,
    unit: ICodeUnit,
    complexity: IUnitComplexity,
    limits: IRslQualitySettings
): Pick<IRslQualityFinding, "advice" | "details" | "extract"> {
    const blocks = adviseExtraction(
        module,
        unit,
        complexity,
        limits.maxParameters
    );

    if (blocks.length > 0) {
        return {
            advice: "Вынесите в отдельные процедуры:",
            details: blocks,
            extract: blocks[0].range
        };
    }

    /* Длинный, но простой макрос делят по смыслу, а не по сложности. */
    const heaviest = limits.maxComplexity > 0 &&
        complexity.total > limits.maxComplexity
        ? heaviestPart(complexity)
        : undefined;

    return heaviest
        ? {
            advice: "Разделите на процедуры, начните с самого сложного блока:",
            details: [{
                range: partRange(module, heaviest.node),
                text: `сложность ${heaviest.total}: ` +
                    headerText(module, heaviest.node)
            }]
        }
        : { advice: SPLIT_BY_MEANING };
}

/** Строка с одним текстом запроса — данные, а не код. */
function countLines(
    tokens: readonly IRslToken[],
    sql: ReadonlySet<IRslToken>
): { codeLines: number; sqlLines: number } {
    const code = new Set<number>();
    const text = new Set<number>();

    for (const token of tokens) {
        const lines = sql.has(token)
            ? text
            : token.kind === "symbol" ? undefined : code;

        for (let line = token.line; lines && line <= token.endLine; line++) {
            lines.add(line);
        }
    }

    for (const line of code) {
        text.delete(line);
    }

    return { codeLines: code.size, sqlLines: text.size };
}

/** Разбор сложности: крупные части, вложенные — с отступом. */
function complexityRows(
    module: IIndexedModule,
    complexity: IUnitComplexity
): IRslComplexityRow[] {
    const rows: IRslComplexityRow[] = [];
    const enough = complexity.total * VISIBLE_SHARE;
    const visit = (parts: readonly IComplexityPart[], depth: number): void => {
        for (const { node, total, parts: inner } of parts) {
            if (total < enough) {
                continue;
            }

            rows.push({
                range: partRange(module, node),
                depth,
                text: headerText(module, node),
                cost: total
            });
            visit(inner, depth + 1);
        }
    };

    visit(complexity.parts, 0);

    /* Не больше двадцати самых дорогих строк, порядок — как в коде. */
    const costs = rows.map(row => row.cost)
        .sort((left, right) => right - left);
    const cheapest = costs[MAX_COMPLEXITY_ROWS - 1] ?? 0;

    return rows.filter(row => row.cost >= cheapest);
}

function partRange(module: IIndexedModule, node: IRslSyntaxNode): Range {
    return rangeInModule(
        module,
        node.start,
        Math.max(node.end, headerEnd(node))
    );
}

function headerText(module: IIndexedModule, node: IRslSyntaxNode): string {
    return excerpt(module.source, node.start, headerEnd(node));
}

function describeRepeats(
    module: IIndexedModule,
    root: IRslSyntaxNode
): IRslQualityFinding[] {
    const tokens = module.syntax.tokens;

    return findRepeatedCode(tokens).flatMap(repeat => {
        const places = repeat.places.map(([from, to]) => ({
            start: tokens[from].start,
            end: tokens[to].end
        }));
        /* Для блока показываем повтор, если хоть одно место внутри него. */
        const own = places.find(place =>
            root.start <= place.start && place.end <= root.end);

        if (!own) {
            return [];
        }

        const ranges = places.map(place =>
            rangeInModule(module, place.start, place.end));
        const range = ranges[places.indexOf(own)];
        const other = ranges.find(item => item !== range) || range;

        return [{
            rule: "repeat" as const,
            level: repeat.lines >= LONG_REPEAT
                ? "medium" as const
                : "low" as const,
            range,
            message: `Одинаковый код в ${places.length} местах, строк ` +
                `${repeat.lines}`,
            advice: "Вынесите общую часть в процедуру: исправлять придётся " +
                "в одном месте.",
            details: places.map((place, at) => ({
                range: ranges[at],
                text: unitNodeAt(module.syntax.root, place.start)?.name ||
                    "код вне макросов"
            })),
            compare: [range, other] as [typeof range, typeof range]
        }];
    });
}

/**
 * По строке файла — самая внутренняя строка таблицы.
 *
 * Таблица идёт по порядку кода, вложенное — после внешнего: достаточно один
 * раз разложить её по строкам, и вопрос о каждом замечании стоит обращения к
 * массиву, а не обхода всех макросов.
 */
function unitsByLine(
    units: readonly IRslQualityUnitRow[]
): (line: number) => number {
    const owners: number[] = [];

    units.forEach(({ range }, at) => {
        for (let line = range.start.line; line <= range.end.line; line++) {
            owners[line] = at;
        }
    });

    return line => owners[line] ?? -1;
}
