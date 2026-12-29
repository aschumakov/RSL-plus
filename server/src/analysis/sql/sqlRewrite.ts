import { sqlRunnerAt } from "./sqlRunner";
import { findSqlPlaces, UNKNOWN_SQL } from "./sqlBinding";
import { rangeInModule } from "../../core/documentPosition";
import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    type IRslToken
} from "../../parsing/lexer";
import { RslCallEffects } from "../callEffects";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    declaredNames,
    isSemicolon,
    unitNodesAround,
    wordOf,
    type ICodeUnit,
    type ISourceNote
} from "../codeUnits";
import { assignedNameAt } from "../flow/wordUse";
import { targetOf, type ISqlTextUse, type ISqlValue } from "./sqlText";
import { getScopeChain } from "../../resolver/scopeLookup";
import { isCallableKind } from "../../symbols/rslSymbol";

/**
 * Тот же запрос с SqlParam вместо склейки.
 *
 * Показывается только там, где замена однозначна: запрос собран одним
 * выражением и сразу выполняется, других параметров у него нет, а вклеенное
 * стоит на месте целого значения. Результат сверяется тем же разбором, что
 * ищет ошибки в параметрах: RS-Bank связывает их по порядку, и повторное
 * имя запрос уронит.
 */

/** Дольше читать незачем: остальные строки не меняются. */
const MAX_LINES = 12;
/** Имена, которые Oracle параметром не примет (ORA-01745). */
const RESERVED = new Set([
    "access", "add", "all", "alter", "and", "any", "as", "asc", "audit",
    "between", "by", "char", "check", "cluster", "column", "comment",
    "compress", "connect", "create", "current", "date", "decimal", "default",
    "delete", "desc", "distinct", "drop", "else", "exclusive", "exists",
    "file", "float", "for", "from", "grant", "group", "having", "identified",
    "immediate", "in", "increment", "index", "initial", "insert", "integer",
    "intersect", "into", "is", "level", "like", "lock", "long", "maxextents",
    "minus", "mode", "modify", "new", "noaudit", "nocompress", "not",
    "nowait", "null", "number", "of", "offline", "old", "on", "online",
    "option", "or", "order", "pctfree", "prior", "public", "raw", "rename",
    "resource", "revoke", "row", "rowid", "rownum", "rows", "select",
    "session", "set", "share", "size", "smallint", "start", "successful",
    "synonym", "sysdate", "table", "then", "to", "trigger", "uid", "union",
    "unique", "update", "user", "validate", "values", "varchar", "varchar2",
    "view", "whenever", "where", "with"
]);
/** `DATE '2024-01-01'` — часть литерала: параметр туда не поставить. */
const TYPED_LITERAL = /\b(?:date|timestamp|interval|n|q|nq)\s*'$/iu;

/** Команды, которые принимают параметры; блоки PL/SQL не проверялись. */
const ACCEPTS = /^\s*(?:select|insert|update|delete|merge|with)\b/iu;
/** Эти функции ждут строку: дату и число склейка переводила в неё сама. */
const FROM_TEXT = /\bto_(?:date|number|timestamp)\s*\(\s*'$/iu;
/** Цикл, другая ветка, другой блок, вычисление «по необходимости». */
const LEAVES_ORDER = new Set([
    "while", "for", "with", "else", "elif", "end", "onerror", "and", "or",
    "macro", "class", "break", "continue"
]);
const RETURNS_TEXT = new Set([
    "string", "substr", "trim", "strsubst", "strupr", "strlwr", "orastring"
]);

interface IEdit {
    start: number;
    end: number;
    text: string;
}

export function rewriteWithParameters(
    module: IIndexedModule,
    unit: ICodeUnit,
    use: ISqlTextUse,
    /** Без него процедуры других файлов считаются способными на всё. */
    index?: WorkspaceIndex
): ISourceNote | undefined {
    if (!use.expression) {
        return undefined;
    }

    const { tokens } = unit;

    const [from, to] = use.expression;
    const call = runnerOf(module, unit, from, to, index);

    if (!call) {
        return undefined;
    }

    if (reordersCalls(module, unit, use, to, index)) {
        return undefined;
    }

    const names: string[] = [];
    const edits: IEdit[] = [];
    const parameters: string[] = [];

    for (const value of use.values) {
        const name = parameterName(tokens, value, names);
        const edit = placeholder(tokens, value, to, name);

        if (!edit) {
            return undefined;
        }

        names.push(name);
        edits.push(edit);
        parameters.push(
            `SqlParam("${name}", ${valueText(module, tokens, value)})`
        );
    }

    const sql = sqlAfter(module, tokens, use, edits);
    const places = findSqlPlaces(sql);

    if (
        !ACCEPTS.test(sql) ||
        places.unclear || places.names.length !== names.length ||
        places.names.some((name, at) => name !== names[at].toLowerCase())
    ) {
        return undefined;
    }

    edits.push({ ...call.edit, text: `, MakeArray(${parameters.join(", ")})` });

    const lines = module.lex.lineStarts;
    const assigned = assignedNameAt(tokens, from);
    const start = lines[tokens[assigned < 0 ? from - 2 : assigned].line];
    const lineBreak = module.source.indexOf("\n", call.end);
    const end = lineBreak < 0 ? module.source.length : lineBreak;

    return {
        range: rangeInModule(module, tokens[from].start, tokens[to - 1].end),
        text: changedLines(module.source, start, end, edits)
    };
}

/**
 * Поменяет ли перенос значений в MakeArray порядок вычислений.
 *
 * `"… b = '" + calls + "'" + GetClause()`: значение уезжает в конец, и
 * GetClause выполнится раньше, чем прочитают calls. Если она меняет эту
 * переменную, курсор или состояние объекта, запрос станет другим. Готового
 * варианта тогда нет — остаётся совет словами.
 */
function reordersCalls(
    module: IIndexedModule,
    unit: ICodeUnit,
    use: ISqlTextUse,
    to: number,
    index?: WorkspaceIndex
): boolean {
    const { tokens } = unit;
    const all = module.syntax.tokens;
    const effects = new RslCallEffects(module, index);
    const placeOf = (at: number): number =>
        lowerBoundTokenIndex(all, tokens[at].start);
    const isCall = (at: number): boolean =>
        effects.mayCall(placeOf(at)) && !effects.isPureCall(placeOf(at));
    const procedure = getScopeChain(module.symbolTree, unit.node.end - 1)
        .filter(({ kind }) => isCallableKind(kind)).pop();
    /** Переменные значений, которые уже стоят левее. */
    const passed = new Set<string>();
    /** Среди них есть то, что меняет и чужой вызов. */
    let fragile = false;

    for (let at = use.values[0]?.at[0] ?? to; at < to; at++) {
        if (tokens[at].kind !== "identifier") {
            continue;
        }

        const name = wordOf(tokens[at]);

        if (use.values.some(({ at: [start, end] }) => at >= start && at < end)) {
            /* Имя вызова без последствий: `StrUpr(a)` читает только a. */
            if (effects.isPureCall(placeOf(at))) {
                continue;
            }

            passed.add(name);
            fragile ||= isAfterDot(tokens, at) || isCall(at) ||
                !procedure || !effects.isLocal(procedure, name);
        } else if (
            fragile && isCall(at) ||
            passed.has(name) && effects.mayChange(placeOf(at))
        ) {
            return true;
        }
    }

    return false;
}

/**
 * Вызов, который выполняет этот текст, и место для массива параметров.
 *
 * Либо текст — его первый аргумент, либо переменная с текстом отдаётся ему
 * следующим же оператором и больше нигде не нужна.
 */
function runnerOf(
    module: IIndexedModule,
    unit: ICodeUnit,
    from: number,
    to: number,
    index: WorkspaceIndex | undefined
): { edit: Omit<IEdit, "text">; end: number } | undefined {
    const { tokens } = unit;

    if (
        isSymbolToken(tokens[from - 1], "(") &&
        isRunner(module, tokens, from - 2, index)
    ) {
        return parametersPlace(tokens, from - 1, to);
    }

    const name = targetOf(tokens, from);

    if (!name || !isSemicolon(tokens[to])) {
        return undefined;
    }

    const assigned = assignedNameAt(tokens, from);
    let found = -1;

    for (let at = 0; at < tokens.length; at++) {
        if (at === assigned || wordOf(tokens[at]) !== name) {
            continue;
        }

        /* `sql = sql + …` или второе применение: одной правкой не обойтись. */
        if (at > from || isSymbolToken(tokens[at + 1], "=")) {
            if (found >= 0 || at < from) {
                return undefined;
            }

            found = at;
        }
    }

    if (
        found < 0 || !isSymbolToken(tokens[found - 1], "(") ||
        !isRunner(module, tokens, found - 2, index) ||
        !runsNext(tokens.slice(to + 1, found - 2)) ||
        isSharedVariable(module, unit, name)
    ) {
        return undefined;
    }

    return parametersPlace(tokens, found - 1, found + 1);
}

/**
 * Выполнится ли запрос сразу после своей сборки.
 *
 * Значения параметров считаются уже при запуске, поэтому между сборкой и
 * запуском не должно быть ничего, что их меняет: `if (rs.MoveNext())`
 * перевёл бы набор на другую запись. Допустимо только начало следующего
 * оператора: `rs = `, `return `, `if (not `.
 */
function runsNext(between: readonly IRslToken[]): boolean {
    return between.every((token, at) => token.kind === "identifier"
        ? !LEAVES_ORDER.has(wordOf(token))
        /* «)» — уже законченный вызов или условие. */
        : token.kind === "symbol" && (
            ["=", ".", ":"].includes(token.raw) ||
            /* `if (` и `F(` — сам вызов запроса вычисляется раньше F. */
            (token.raw === "(" && at > 0)
        ));
}

/** Переменную файла или класса с этим текстом прочтут и другие макросы. */
function isSharedVariable(
    module: IIndexedModule,
    { node }: ICodeUnit,
    name: string
): boolean {
    const [scope, ...outer] = unitNodesAround(module.syntax.root, node)
        .map(scope => declaredNames(scope));

    return outer.length === 0 ||
        (!scope.has(name) && outer.some(names => names.has(name)));
}

function isRunner(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    at: number,
    index: WorkspaceIndex | undefined
): boolean {
    /* Массив отдаём только тому, кто его ждёт; у LoansExecSql он свой. */
    return at >= 0 && wordOf(tokens[at]) !== "loansexecsql" &&
        !isAfterDot(tokens, at) &&
        sqlRunnerAt(module, tokens[at], index) === "parameters";
}

/** После первого аргумента: пусто или NULL вместо массива. */
function parametersPlace(
    tokens: readonly IRslToken[],
    open: number,
    after: number
): { edit: Omit<IEdit, "text">; end: number } | undefined {
    const close = matchingParenIndex(tokens, open);

    if (close < 0) {
        return undefined;
    }

    const { end } = tokens[close];
    const start = tokens[after - 1].end;

    if (after === close) {
        return { edit: { start, end: start }, end };
    }

    return isSymbolToken(tokens[after], ",") &&
        wordOf(tokens[after + 1]) === "null" &&
        (after + 2 === close || isSymbolToken(tokens[after + 2], ","))
        ? { edit: { start, end: tokens[after + 1].end }, end }
        : undefined;
}

/** `'" + name + "'` → `:name`; `= " + id` → `= :id"`. */
function placeholder(
    tokens: readonly IRslToken[],
    { at: [from, to], quoted }: ISqlValue,
    end: number,
    name: string
): IEdit | undefined {
    const before = tokens[from - 2];
    const after = to < end ? tokens[to + 1] : undefined;

    if (
        before?.kind !== "string" ||
        (to < end && (after?.kind !== "string" ||
            /* За литералом идёт не «+»: это часть большего выражения. */
            (to + 2 < end && !isSymbolToken(tokens[to + 2], "+"))))
    ) {
        return undefined;
    }

    const left = before.raw.slice(1, -1);
    const right = after?.raw.slice(1, -1) || "";

    if (quoted) {
        return after && /(?<!')'$/u.test(left) && /^'(?!')/u.test(right) &&
            !TYPED_LITERAL.test(left)
            ? { start: before.end - 2, end: after.start + 2, text: ":" + name }
            : undefined;
    }

    return !after
        ? {
            start: before.end - 1,
            end: tokens[to - 1].end,
            text: ":" + name + before.raw.slice(-1)
        }
        : /^[\w$#.]/u.test(right)
            ? undefined
            : { start: before.end - 1, end: after.start + 1, text: ":" + name };
}

/** Имя по самому значению: `rs.value("T_ID")` → `T_ID`. */
function parameterName(
    tokens: readonly IRslToken[],
    { at: [from, to] }: ISqlValue,
    taken: readonly string[]
): string {
    let name = "";

    for (let at = from; at < to; at++) {
        const token = tokens[at];
        const text = token.kind === "string"
            ? token.raw.slice(1, -1)
            : isSymbolToken(tokens[at + 1], "(")
                ? ""
                /* `{curdate}` — имя в скобках. */
                : token.raw.replace(/^\{\s*|\s*\}$/gu, "");

        if (/^[a-z]\w{0,25}$/iu.test(text)) {
            name = text;
        }
    }

    name = !name
        ? "p"
        : RESERVED.has(name.toLowerCase()) ? "p_" + name : name;

    const used = new Set(taken.map(item => item.toLowerCase()));
    let result = name;

    for (let number = 2; used.has(result.toLowerCase()); number++) {
        result = name + number;
    }

    return result;
}

/**
 * Само значение.
 *
 * Без кавычек число в строку больше переводить незачем. В кавычках база
 * получала строку, и для числа или даты её надо сохранить: иначе сравнение
 * пойдёт по другому типу.
 */
function valueText(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    { at: [from, to], quoted, text }: ISqlValue
): string {
    const plain = !quoted && to - from === 4 &&
        wordOf(tokens[from]) === "string" &&
        tokens[from + 2].kind === "identifier";
    const [first, last] = plain ? [from + 2, from + 2] : [from, to - 1];

    const value = module.source.slice(tokens[first].start, tokens[last].end);

    return quoted && !RETURNS_TEXT.has(wordOf(tokens[from])) &&
        (!text || FROM_TEXT.test(tokens[from - 2].raw.slice(1, -1)))
        ? `String(${value})`
        : value;
}

/** Каким станет текст запроса; прочие слагаемые неизвестны. */
function sqlAfter(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    { expression }: ISqlTextUse,
    edits: readonly IEdit[]
): string {
    const [from, to] = expression as readonly [number, number];
    const text = edited(
        module.source, tokens[from].start, tokens[to - 1].end, edits
    );
    let sql = "";

    /* В RSL строки в кавычках, поэтому остаток между ними — вычисляемое. */
    for (const [piece] of text.matchAll(/"(?:\\.|[^"\\])*"|[^"]+/gu)) {
        sql += piece.startsWith("\"")
            ? piece.slice(1, -1)
            : /^\s*\+\s*$/u.test(piece) ? "" : UNKNOWN_SQL;
    }

    return sql;
}

function edited(
    source: string,
    start: number,
    end: number,
    edits: readonly IEdit[]
): string {
    let result = "";
    let from = start;

    for (const edit of edits) {
        result += source.slice(from, edit.start) + edit.text;
        from = edit.end;
    }

    return result + source.slice(from, end);
}

/** Новый код без общего отступа; из длинного — только изменённые строки. */
function changedLines(
    source: string,
    start: number,
    end: number,
    edits: readonly IEdit[]
): string {
    const lines = edited(source, start, end, edits).split(/\r\n|\r|\n/u);
    const indent = Math.min(...lines.filter(line => line.trim())
        .map(line => line.length - line.trimStart().length));
    const before = new Set(
        source.slice(start, end).split(/\r\n|\r|\n/u)
    );
    const long = lines.length > MAX_LINES;
    const result: string[] = [];

    for (const line of lines) {
        if (!long || !before.has(line)) {
            result.push(line.slice(indent));
        } else if (result[result.length - 1] !== "…") {
            result.push("…");
        }
    }

    return result.join("\n").trimEnd();
}
