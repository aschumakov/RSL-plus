import {
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import type { IRslSyntaxNode } from "../../parsing/syntaxParser";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import { sqlRunnerAt } from "./sqlRunner";
import {
    SQL_COMMANDS,
    SQL_DIRECT,
    SQL_RECORDSETS
} from "./sqlNames";
import { sqlTextUsesOf, type ISqlTextUses } from "./sqlTextUses";
import {
    isUnitNode,
    openBracketBefore,
    unitNodesAround,
    wordOf,
    type ICodeUnit
} from "../codeUnits";
import { assignedNameAt } from "../flow/wordUse";

/**
 * Значения, вклеенные в текст SQL: `"... = '" + name + "'"`.
 *
 * Разбор здесь свой, а не из analysis/sqlCalls: тому нужен итоговый текст
 * запроса, и всё вычисляемое он считает неизвестным. Здесь, наоборот,
 * интересно само вычисляемое и место, куда его вклеили.
 *
 * Имя таблицы, поле сортировки и кусок условия параметром не передать,
 * поэтому о них молчим: значением считается только то, что стоит в кавычках
 * SQL, после знака сравнения или в списке VALUES.
 */
export interface ISqlValue {
    first: IRslToken;
    last: IRslToken;
    /** Стоит внутри кавычек SQL и может оказаться любым текстом. */
    text: boolean;
    /** Стоит внутри кавычек SQL. */
    quoted: boolean;
    /** Номера токенов: первый и следующий за последним. */
    at: Part;
}

export interface ISqlTextUse {
    values: ISqlValue[];
    /** Выражение с запросом; нет — запрос собирают в нескольких местах. */
    expression?: Part;
}

export interface ISqlTextScan {
    uses: ISqlTextUse[];
    /** Строковые литералы, в которых лежит текст запроса. */
    literals: ReadonlySet<IRslToken>;
}

const SQL_TEXT = new RegExp(
    [
        "\\bselect\\b[\\s\\S]*\\bfrom\\b",
        "\\bupdate\\s+[\\w.]+(\\s+\\w+)?\\s+set\\b",
        "\\binsert\\s+into\\b",
        "\\bdelete\\s+from\\b",
        "\\bwhere\\s+[\\w.(]",
        "\\bvalues\\s*\\(",
        "\\bset\\s+[\\w.]+\\s*=",
        "^\\W*(and|or)\\s+[(\\w.]+\\s*(=|<|>|like\\b|in\\b|between\\b|is\\b)",
        "\\bfrom\\s+[\\w.]*_dbt\\b"
    ].join("|"),
    "iu"
);
/** CREATE VIEW и прочие команды схемы параметров не принимают. */
const SCHEMA = /^\s*(?:create|alter|drop|truncate|grant|revoke|comment)\b/iu;
const COMPARISON = /(=|<|>|\blike|\bbetween\s+\S+\s+and|\bbetween)\s*\(?\s*$/iu;
const VALUES = /\bvalues\s*$/iu;
/** Столько текста перед значением хватает, чтобы узнать его место. */
const NEAR = 300;
/** Продолжение начинается с кавычки, закрывающей прежнее значение. */
const CLOSES_QUOTE = /^\s*'\s*(,|\)|\band\b|\bor\b|\bgroup\b|\border\b|$)/iu;
/** Функции, которые сами готовят значение для SQL. */
const PREPARED = /sql|quot|кавыч/iu;
/**
 * Дата, число или номер: апострофа внутри быть не может.
 *
 * Тип в RSL пишут редко, поэтому судим и по имени: `clientid_ref`, `FnCash`,
 * `nDep`. Ошибка здесь безобидна — замечание останется, но без «важно».
 */
const PLAIN = /^(date|curdate|dttm|time|int|integer|double|money|floor|abs|round|day|month|year|\d+)$|date|дата|^dt\d*$|id$|_ref$|fncash|department|usernumber|creditnumber|referenc|amount|sum$/iu;
const NUMBER_NAME = /^n[\p{Lu}]/u;
const PLAIN_TYPES = new Set([
    "integer", "double", "money", "moneyl", "doublel", "numeric", "decimal",
    "date", "time", "datetime", "dttm", "bool"
]);

const scansByUnit = new WeakMap<IRslSyntaxNode, ISqlTextScan>();
const namesByRoot = new WeakMap<
    IRslSyntaxNode,
    (unit: ICodeUnit) => ISqlNames
>();

/**
 * Имена и вклеенные значения блока: один разбор на версию файла.
 *
 * Об одном и том же спрашивают и Problems, и отчёт о качестве.
 */
export function sqlTextOf(
    module: IIndexedModule,
    unit: ICodeUnit
): ISqlTextScan {
    let scan = scansByUnit.get(unit.node);

    if (!scan) {
        const { root } = module.syntax;
        const names = namesByRoot.get(root) || createSqlNames(module);

        namesByRoot.set(root, names);
        scan = scanSqlText(
            unit.tokens, names(unit), sqlTextUsesOf(module.syntax.tokens)
        );
        scansByUnit.set(unit.node, scan);
    }

    return scan;
}

function scanSqlText(
    tokens: readonly IRslToken[],
    names: ISqlNames,
    textUses: ISqlTextUses
): ISqlTextScan {
    const uses: ISqlTextUse[] = [];
    const literals = new Set<IRslToken>();
    /** Какой переменной принадлежит запрос, который собирают по частям. */
    const open = new Map<string, ISqlTextUse>();
    /** Переменные, в которых собирают команду схемы. */
    const schema = new Set<string>();
    let next = 0;

    for (let at = 0; at < tokens.length; at++) {
        if (at < next || tokens[at].kind !== "string") {
            continue;
        }

        const parts = concatenation(tokens, at);

        next = parts[parts.length - 1][1];

        const texts = parts
            .filter(([from]) => tokens[from].kind === "string")
            .map(([from]) => tokens[from]);

        if (
            !SQL_TEXT.test(texts.map(token => inner(token)).join(" ")) ||
            /* Текст отдают человеку, а не базе. */
            textUses.isShownAt(texts[0])
        ) {
            continue;
        }

        const target = targetOf(tokens, parts[0][0]);

        if (target &&
            textUses.isOnlyShown(tokens[assignedNameAt(tokens, parts[0][0])])) {
            continue;
        }

        texts.forEach(token => literals.add(token));

        const values = valuesOf(tokens, parts, names);
        const continued = target !== "" &&
            wordOf(tokens[parts[0][0]]) === target;

        if (target && !continued) {
            open.delete(target);
            schema.delete(target);
        }

        if (!continued && SCHEMA.test(inner(texts[0]))) {
            schema.add(target);
            continue;
        }

        if (values.length === 0 || (continued && schema.has(target))) {
            continue;
        }

        const known = target ? open.get(target) : undefined;

        if (known) {
            known.values.push(...values);
            known.expression = undefined;
            continue;
        }

        const use: ISqlTextUse = {
            values,
            expression: continued ? undefined : [parts[0][0], next]
        };

        uses.push(use);

        if (target) {
            open.set(target, use);
        }
    }

    return { uses, literals };
}

export type Part = readonly [number, number];

/** Слагаемые выражения, в котором стоит этот литерал. */
export function concatenation(tokens: readonly IRslToken[], at: number): Part[] {
    let start = at;

    for (let depth = 0, back = at - 1; back >= 0; back--) {
        const token = tokens[back];

        if (isSymbolToken(token, ")")) {
            depth++;
        } else if (isSymbolToken(token, "(")) {
            if (depth-- === 0) {
                break;
            }
        } else if (depth === 0 && endsExpression(token)) {
            break;
        }

        start = back;
    }

    const parts: Part[] = [];
    let from = start;
    let depth = 0;
    let end = start;

    for (; end < tokens.length; end++) {
        const token = tokens[end];

        if (isSymbolToken(token, "(")) {
            depth++;
        } else if (isSymbolToken(token, ")")) {
            if (depth-- === 0) {
                break;
            }
        } else if (depth === 0) {
            if (endsExpression(token)) {
                break;
            }

            if (isSymbolToken(token, "+")) {
                parts.push([from, end]);
                from = end + 1;
            }
        }
    }

    parts.push([from, end]);

    /* `a + ` без второго слагаемого пишется прямо сейчас. */
    const complete = parts.filter(([first, last]) => first < last);

    return complete.length > 0 ? complete : [[at, at + 1]];
}

const BREAKS = new Set([
    ",", "=", "==", "!=", "<", ">", "<=", ">=", ";", "[", "]"
]);
const BREAK_WORDS = new Set([
    "and", "or", "not", "return", "if", "elif", "else", "while", "end", "var"
]);

function endsExpression(token: IRslToken): boolean {
    return token.kind === "symbol"
        ? BREAKS.has(token.raw)
        : token.kind === "square" || BREAK_WORDS.has(wordOf(token));
}

/** `sql = …`, `var sql: String = …`: переменная, которой присваивают. */
export function targetOf(tokens: readonly IRslToken[], start: number): string {
    const at = assignedNameAt(tokens, start);

    return at < 0 || isAfterDot(tokens, at) ? "" : wordOf(tokens[at]);
}

function valuesOf(
    tokens: readonly IRslToken[],
    parts: readonly Part[],
    names: ISqlNames
): ISqlValue[] {
    const result: ISqlValue[] = [];
    const firstText = parts.find(([from]) => tokens[from].kind === "string");
    let quoted = firstText !== parts[0] && firstText !== undefined &&
        CLOSES_QUOTE.test(inner(tokens[firstText[0]]));
    let before = "";

    for (const [from, to] of parts) {
        const token = tokens[from];

        if (token.kind === "string" && to === from + 1) {
            const text = inner(token);

            for (const char of text) {
                if (char === "'") {
                    quoted = !quoted;
                }
            }

            before += text;
            continue;
        }

        if (before && (quoted || expectsValue(before))) {
            const operand = tokens.slice(from, to);

            if (!isPrepared(operand, names)) {
                result.push({
                    first: token,
                    last: tokens[to - 1],
                    text: quoted && !isPlain(operand, names),
                    quoted,
                    at: [from, to]
                });
            }
        }

        /* Место значения: иначе следующее показалось бы идущим за «=». */
        before += "?";
    }

    return result;
}

/**
 * Ждёт ли запрос на этом месте значения: после сравнения или в VALUES.
 *
 * Смотрим только конец текста: запрос в тысячу строк иначе перечитывался
 * бы целиком на каждом вклеенном значении.
 */
function expectsValue(before: string): boolean {
    if (COMPARISON.test(before.slice(-NEAR))) {
        return true;
    }

    const open = before.lastIndexOf("(");

    return open > before.lastIndexOf(")") &&
        VALUES.test(before.slice(Math.max(0, open - NEAR), open));
}

function isPrepared(
    operand: readonly IRslToken[],
    names: ISqlNames
): boolean {
    const [first] = operand;

    if (operand.length === 1) {
        return first.kind === "number" || first.kind === "string" ||
            names(wordOf(first)) === "constant" ||
            /* CF_COMPLIT, LO_DUTY, cf_storno: так пишут константы из Import. */
            /^(\p{Lu}[\p{Lu}\d]*_[\p{Lu}\d_]+|cf_\w+)$/u.test(first.value);
    }

    return operand.some((token, at) =>
        (token.kind === "string" && token.raw.includes("''")) ||
        (token.kind === "identifier" && PREPARED.test(token.value) &&
            isSymbolToken(operand[at + 1], "("))
    );
}

function isPlain(
    operand: readonly IRslToken[],
    names: ISqlNames
): boolean {
    return operand.some(token =>
        token.raw.startsWith("{") ||
        (token.kind === "identifier" && (
            PLAIN.test(token.value) || NUMBER_NAME.test(token.value) ||
            names(wordOf(token)) === "plain"
        )));
}

function inner(token: IRslToken): string {
    return token.raw.slice(1, -1);
}

type SqlNameKind = "constant" | "plain" | "other";

/** Что известно об имени по его объявлению; undefined — не объявлено. */
type ISqlNames = (name: string) => SqlNameKind | undefined;

/**
 * Имена, видимые из макроса: свои, затем охватывающих макросов, класса и файла.
 *
 * Ближайшее объявление закрывает внешние, а соседние макросы не
 * учитываются: `Const name` в одном ничего не говорит о `name` в другом.
 */
function createSqlNames(
    module: IIndexedModule
): (unit: ICodeUnit) => ISqlNames {
    const known = new Map<IRslSyntaxNode, Map<string, SqlNameKind>>();
    const namesIn = (scope: IRslSyntaxNode): Map<string, SqlNameKind> => {
        let names = known.get(scope);

        if (!names) {
            names = new Map();
            collectNames(scope, false, names);
            known.set(scope, names);
        }

        return names;
    };

    return ({ node }) => {
        const scopes = unitNodesAround(module.syntax.root, node);

        return name => {
            for (const scope of scopes) {
                const kind = namesIn(scope).get(name);

                if (kind) {
                    return kind;
                }
            }

            return undefined;
        };
    };
}

function collectNames(
    node: IRslSyntaxNode,
    constant: boolean,
    names: Map<string, SqlNameKind>
): void {
    for (const child of node.children) {
        if (isUnitNode(child)) {
            continue;
        }

        if (
            child.name &&
            (child.kind === "VariableDeclarator" || child.kind === "Parameter")
        ) {
            names.set(
                normalizeIdentifier(child.name),
                constant
                    ? "constant"
                    : PLAIN_TYPES.has((child.typeName || "").toLowerCase())
                        ? "plain"
                        : "other"
            );
        }

        collectNames(
            child,
            child.kind === "VariableDeclaration" && child.name === "const",
            names
        );
    }
}

/** Места, где запрос уходит в базу. */
export function sqlRuns(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    index?: WorkspaceIndex
): IRslToken[] {
    const commands = new Set<string>();
    /** Переменные, в которых лежит текст. */
    const texts = new Set<string>();
    const result: IRslToken[] = [];

    for (let at = 0; at < tokens.length; at++) {
        const { kind } = tokens[at];

        if (kind === "string" || kind === "square") {
            texts.add(targetOf(tokens, at));
            continue;
        }

        const word = wordOf(tokens[at]);

        if (!word || !isSymbolToken(tokens[at + 1], "(") ||
            wordOf(tokens[at - 1]) === "macro") {
            continue;
        }

        if (isAfterDot(tokens, at)) {
            /* `cmd.Execute()` и `RsdCommand(текст).Execute()`. */
            if (word === "execute" && (commands.has(wordOf(tokens[at - 2])) ||
                isSymbolToken(tokens[at - 2], ")") && SQL_COMMANDS.has(wordOf(
                    tokens[openBracketBefore(tokens, at - 2) - 1]
                )))) {
                result.push(tokens[at]);
            }
        } else if (SQL_COMMANDS.has(word)) {
            /* cmd = RsdCommand(текст): выполнит его cmd.execute(). */
            const assigned = assignedNameAt(tokens, at);

            if (assigned >= 0) {
                commands.add(wordOf(tokens[assigned]));
            }
        } else if (
            SQL_DIRECT.has(word) || sqlRunnerAt(module, tokens[at], index) ||
            SQL_RECORDSETS.has(word) && isTextAt(tokens, at + 2, texts)
        ) {
            result.push(tokens[at]);
        }
    }

    return result;
}

/** Текст ли здесь, а не команда: `RsdRecordset("select …")`. */
function isTextAt(
    tokens: readonly IRslToken[],
    at: number,
    texts: ReadonlySet<string>
): boolean {
    const word = wordOf(tokens[at]);

    return word ? texts.has(word) || SQL_COMMANDS.has(word)
        : tokens[at]?.kind === "string" || tokens[at]?.kind === "square";
}
