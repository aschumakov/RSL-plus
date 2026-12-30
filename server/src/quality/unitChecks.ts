/*
 * Замечания отчёта о макросе: длинные условия, одинаковые ветки, SQL в цикле,
 * закомментированный код.
 *
 * Каждая проверка смотрит на один макрос. Сложность считает complexity,
 * повторы ищет repeatedCode, собирает отчёт qualityReport.
 */

import type { Range } from "vscode-languageserver";

import { isSymbolToken, type IRslToken } from "../parsing/lexer";
import { rangeInModule, startsWithin } from "../core/documentPosition";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type {
    IRslTransactionWait
} from "../analysis/transactions";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    excerpt,
    headerEnd,
    isSemicolon,
    tokenKey,
    tokensBetween,
    wordOf,
    type ICodeUnit
} from "../analysis/codeUnits";
import {
    logicalOperators,
    type IUnitComplexity
} from "./complexity";
import type {
    IRslQualityDetail,
    IRslQualityFinding
} from "./qualityTypes";
import { rewriteWithParameters } from "../analysis/sql/sqlRewrite";
import {
    describeBareSql,
    describeQuotedSql,
    isQuotedSql
} from "../analysis/sql/sqlSummary";
import type { ISqlTextUse } from "../analysis/sql/sqlText";

/** Сколько AND и OR в условии ещё читается с первого раза. */
const MAX_LOGICAL_OPERATORS = 4;
/** Столько вклеенных значений называем по именам. */
const NAMED_VALUES = 4;
/** Дальше исправление повторяется, и образца хватает. */
const MAX_FIXES = 2;
/** Меньше операторов в комментарии — скорее пример, чем брошенный код. */
const MIN_COMMENTED_LINES = 5;

/** Условия, которые пора назвать переменной или функцией. */
export function findLongConditions(
    module: IIndexedModule,
    complexity: IUnitComplexity
): IRslQualityFinding[] {
    return complexity.conditions.flatMap(node => {
        const count = logicalOperators(node);

        return count > MAX_LOGICAL_OPERATORS
            ? [{
                rule: "condition" as const,
                level: "low" as const,
                range: rangeInModule(module, node.start, headerEnd(node)),
                message: `В условии ${count} AND и OR`,
                advice: "Вынесите условие в функцию или переменную с " +
                    "говорящим именем."
            }]
            : [];
    });
}

/** IF, все ветви которого делают одно и то же. */
export function findSameBranches(
    module: IIndexedModule,
    unit: ICodeUnit,
    complexity: IUnitComplexity
): IRslQualityFinding[] {
    return complexity.branches.flatMap(node => {
        const clauses = node.children.filter(child =>
            child.kind === "ElseIfClause" || child.kind === "ElseClause");
        const last = clauses[clauses.length - 1];

        if (last?.kind !== "ElseClause") {
            return [];
        }

        const close = node.tokens[node.tokens.length - 1];
        const starts = [node, ...clauses];
        const bodies = starts.map((clause, at) => bodyKey(tokensBetween(
            unit.tokens,
            headerEnd(clause),
            at + 1 < starts.length ? starts[at + 1].start : close.start
        )));

        return bodies[0] && bodies.every(body => body === bodies[0])
            ? [{
                rule: "same-branches" as const,
                level: "high" as const,
                range: rangeInModule(module, node.start, headerEnd(node)),
                message: clauses.length > 1
                    ? "Все ветви IF делают одно и то же"
                    : "IF и ELSE делают одно и то же",
                advice: "Условие ни на что не влияет: либо в одной из " +
                    "ветвей ошибка, либо IF лишний."
            }]
            : [];
    });
}

function bodyKey(tokens: readonly IRslToken[]): string {
    let end = tokens.length;

    while (end > 0 && isSemicolon(tokens[end - 1])) {
        end--;
    }

    return tokens.slice(0, end).map(tokenKey).join(" ");
}

const SILENT_RETURN = new Set([
    "return", "return null", "return false", "return true",
    "return 0", "return 1", "return - 1"
]);

/** ONERROR, после которого об ошибке никто не узнает. */
export function findSilentErrors(
    module: IIndexedModule,
    unit: ICodeUnit,
    complexity: IUnitComplexity
): IRslQualityFinding[] {
    return complexity.onErrors.flatMap(node => {
        const end = unit.kind === "macro"
            ? closingEnd(unit.tokens)?.start ?? node.end
            : node.end;
        const body = tokensBetween(unit.tokens, headerEnd(node), end)
            .filter(token => !isSemicolon(token));
        const text = body.map(tokenKey).join(" ")
            .replace(/^return \( (.*) \)$/u, "return $1");

        if (body.length > 0 && !SILENT_RETURN.has(text)) {
            return [];
        }

        return [{
            rule: "onerror" as const,
            level: body.length === 0 ? "medium" as const : "low" as const,
            range: rangeInModule(module, node.start, headerEnd(node)),
            message: body.length === 0
                ? "Пустой ONERROR: ошибка пройдёт незаметно"
                : "ONERROR только возвращает значение: причина ошибки " +
                    "потеряется",
            advice: "Если так и задумано, оставьте. Иначе запишите ошибку " +
                "в журнал или покажите её."
        }];
    });
}

/** END самого макроса: его токенов нет в узле ONERROR. */
function closingEnd(
    tokens: readonly IRslToken[]
): IRslToken | undefined {
    for (let at = tokens.length - 1; at >= 0; at--) {
        if (wordOf(tokens[at]) === "end") {
            return tokens[at];
        }
    }

    return undefined;
}

/** Запросы, которые выполняются на каждом шаге цикла. */
export function findSqlInLoops(
    module: IIndexedModule,
    complexity: IUnitComplexity,
    runs: readonly IRslToken[]
): IRslQualityFinding[] {
    return complexity.loops.flatMap(loop => {
        /* Заголовок FOR выполняется один раз, условие WHILE — всегда. */
        const from = loop.kind === "ForStatement"
            ? headerEnd(loop)
            : loop.start;
        const inside = runs.filter(token =>
            from <= token.start && token.start < loop.end);

        return inside.length > 0
            ? [{
                rule: "sql-loop" as const,
                level: "medium" as const,
                range: rangeInModule(module, loop.start, headerEnd(loop)),
                message: inside.length === 1
                    ? "Запрос выполняется на каждом шаге цикла"
                    : `Запросов на каждом шаге цикла: ${inside.length}`,
                advice: "Проверьте, нельзя ли выбрать или обновить всё " +
                    "одним запросом до цикла.",
                details: inside.map(token => ({
                    range: rangeInModule(module, token.start, token.end),
                    text: lineOf(module, token)
                }))
            }]
            : [];
    });
}

/** Окна и ввод, пока транзакция открыта: одно замечание на макрос. */
export function describeTransactionWaits(
    module: IIndexedModule,
    waits: readonly IRslTransactionWait[]
): IRslQualityFinding[] {
    if (waits.length === 0) {
        return [];
    }

    /* Свои окна важнее тех, что покажет вызванный макрос. */
    const direct = waits.filter(wait => wait.direct);
    const names = [...new Set((direct.length > 0 ? direct : waits)
        .map(({ token }) => token.value))].slice(0, NAMED_VALUES).join(", ");
    const rangeOf = ({ token }: IRslTransactionWait): Range =>
        rangeInModule(module, token.start, token.end);

    return [{
        rule: "transaction-wait",
        level: direct.length > 0 ? "medium" : "low",
        range: rangeOf(direct[0] || waits[0]),
        message: direct.length > 0
            ? `Транзакция открыта, а макрос ждёт пользователя: ${names}`
            : "Транзакция открыта, а вызванный макрос может показать окно: " +
                names,
        advice: "Пока окно открыто, изменённые строки заблокированы для " +
            "других. Спросите до BeginTrans, а сообщите после CommitTrans " +
            "или RollbackTrans.",
        details: waits.length > 1
            ? waits.map(wait => ({
                range: rangeOf(wait),
                text: lineOf(module, wait.token)
            }))
            : undefined
    }];
}

/** Строка кода с этим словом. */
function lineOf(module: IIndexedModule, token: IRslToken): string {
    return excerpt(
        module.source,
        module.lex.lineStarts[token.line],
        lineEnd(module.source, token.end)
    );
}

/**
 * Вклеенные в SQL значения макроса: одно замечание на уровень.
 *
 * Лечатся они одинаково, и двадцать запросов одного макроса двадцатью
 * советами только заслоняли бы остальное.
 */
export function describeSqlUses(
    module: IIndexedModule,
    unit: ICodeUnit,
    uses: readonly ISqlTextUse[],
    index?: WorkspaceIndex
): IRslQualityFinding[] {
    const quoted = uses.filter(isQuotedSql);
    const bare = uses.filter(use => !isQuotedSql(use));

    return [
        ...describeQuotedSql(module, uses).map(summary => ({
            rule: "sql-value" as const,
            level: "high" as const,
            ...summary,
            fix: fixesOf(module, unit, quoted, index)
        })),
        ...describeBareSql(module, bare).map(summary => ({
            rule: "sql-value" as const,
            level: "low" as const,
            ...summary,
            fix: fixesOf(module, unit, bare, index)
        }))
    ];
}

function fixesOf(
    module: IIndexedModule,
    unit: ICodeUnit,
    uses: readonly ISqlTextUse[],
    index?: WorkspaceIndex
): IRslQualityDetail[] | undefined {
    const fixes: IRslQualityDetail[] = [];

    for (const use of uses) {
        const fix = rewriteWithParameters(module, unit, use, index);

        if (fix && fixes.push(fix) === MAX_FIXES) {
            break;
        }
    }

    return fixes.length > 0 ? fixes : undefined;
}

function lineEnd(source: string, from: number): number {
    const end = source.indexOf("\n", from);

    return end < 0 ? source.length : end;
}

/**
 * Закомментированный код: пять и больше операторов подряд.
 *
 * Комментарий-пояснение тоже может кончиться точкой с запятой, поэтому строка
 * обязана ещё и быть похожей на код.
 */
export function findCommentedCode(
    module: IIndexedModule,
    /** Макрос или класс; нет — весь файл. */
    within: Range | undefined
): IRslQualityFinding[] {
    const found: Array<{ range: Range; count: number }> = [];
    let run: IRslToken[] = [];
    const flush = (): void => {
        if (run.length >= MIN_COMMENTED_LINES) {
            add(run[0].start, run[run.length - 1].end, run.length);
        }

        run = [];
    };
    const add = (start: number, end: number, count: number): void => {
        const range = rangeInModule(module, start, end);

        if (!within || startsWithin(within, range)) {
            found.push({ range, count });
        }
    };

    for (const token of module.lex.tokens) {
        if (token.kind !== "comment") {
            continue;
        }

        if (token.raw.startsWith("/*")) {
            const lines = token.raw.split(/\r?\n/u)
                .filter(line => isCodeLine(line)).length;

            flush();

            if (lines >= MIN_COMMENTED_LINES) {
                add(token.start, token.end, lines);
            }

            continue;
        }

        const previous = run[run.length - 1];

        if (previous && token.line !== previous.line + 1) {
            flush();
        }

        if (isCodeLine(token.raw)) {
            run.push(token);
        } else {
            flush();
        }
    }

    flush();

    if (found.length === 0) {
        return [];
    }

    const total = found.reduce((sum, item) => sum + item.count, 0);

    return [{
        rule: "commented-code",
        level: "low",
        range: found[0].range,
        message: `Закомментированный код: операторов ${total}` +
            (found.length > 1 ? `, мест ${found.length}` : ""),
        advice: "Удалите, если он больше не нужен: прежний текст остаётся " +
            "в истории версий.",
        details: found.length > 1
            ? found.map(({ range, count }) => ({
                range,
                text: `операторов ${count}`
            }))
            : undefined
    }];
}

function isCodeLine(line: string): boolean {
    return /;\s*(\*\/)?\s*$/u.test(line) &&
        /[=(]|\b(end|return|var|break)\b/iu.test(line);
}

/**
 * Сколько внешних IF самой глубокой цепочки можно заменить ранним выходом.
 *
 * У такого IF нет ELSE, и после него до конца макроса ничего не выполняется —
 * иначе выход пропустил бы этот код. Вне макроса выходить неоткуда.
 */
export function earlyExitLevels(
    unit: ICodeUnit,
    deepest: readonly IRslSyntaxNode[]
): number {
    if (unit.kind !== "macro") {
        return 0;
    }

    let limit = unit.node.children.find(child =>
        child.kind === "OnErrorClause")?.start ??
        closingEnd(unit.tokens)?.start ?? 0;
    let levels = 0;

    for (const node of deepest) {
        if (
            node.kind !== "IfStatement" || node.end > limit || !closes(node) ||
            node.children.some(child =>
                child.kind === "ElseIfClause" || child.kind === "ElseClause") ||
            !tokensBetween(unit.tokens, node.end, limit).every(isSemicolon)
        ) {
            break;
        }

        levels++;
        limit = node.tokens[node.tokens.length - 1].start;
    }

    return levels;
}

function closes(node: IRslSyntaxNode): boolean {
    return wordOf(node.tokens[node.tokens.length - 1]) === "end" &&
        isSymbolToken(node.tokens[1], "(");
}
