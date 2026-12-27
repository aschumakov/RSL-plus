import { DiagnosticSeverity, type Diagnostic } from "vscode-languageserver";

import { createTokenDiagnostic } from "./diagnosticFactory";
import { isRslKeyword } from "../language/rslLanguageReference";
import {
    lowerBoundTokenIndex,
    normalizeIdentifier,
    syntaxTokens,
    type IRslToken
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Присваивание в условии `if` и `elif`.
 *
 * `if (i = 0)` — обычная описка: вместо сравнения написано присваивание, и
 * условие получает не тот ответ, который имел в виду автор. Поймать это по
 * тексту нельзя, а по разбору можно точно: лексер различает `=`, `==`, `!=`,
 * `>=` и `<=` отдельными токенами, а разбор говорит, где начинается оператор
 * и где кончается его условие.
 *
 * Дерево выражения для этого не строится: на рабочем пути оно выключено ради
 * скорости (см. buildExpressionTree), и заводить его ради одной проверки
 * значило бы платить за неё на каждом файле. Берутся токены условия — те же
 * самые, что разбор уже собрал для этого оператора.
 *
 * Быстрого исправления у проверки нет намеренно. `=` вместо `==` бывает и
 * задуманным — присваивание внутри условия язык допускает, — и переписать за
 * автора значит поменять смысл программы там, где он, возможно, прав.
 */

export const RSL_CONDITION_ASSIGNMENT_CODE = "condition-assignment";

const MESSAGE = "Присваивание внутри условия. Возможно, требуется `==`.";

/** Операторы, начинающие условие: у обоих оно в скобках следом за словом. */
const CONDITION_OWNERS = new Set(["IfStatement", "ElseIfClause"]);

export function buildRslConditionAssignmentDiagnostics(
    module: IIndexedModule,
    limit: number
): Diagnostic[] {
    if (limit <= 0) {
        return [];
    }

    const tokens = module.syntax.tokens;

    if (tokens.length === 0) {
        return [];
    }

    const result: Diagnostic[] = [];

    visit(module.syntax.root, node => {
        if (result.length >= limit || !CONDITION_OWNERS.has(node.kind)) {
            return;
        }

        for (const token of suspiciousAssignments(
            conditionTokens(tokens, node)
        )) {
            if (result.length >= limit) {
                return;
            }

            result.push(createTokenDiagnostic(
                token,
                DiagnosticSeverity.Warning,
                MESSAGE,
                RSL_CONDITION_ASSIGNMENT_CODE
            ));
        }
    });

    return result;
}

function visit(
    node: IRslSyntaxNode,
    action: (node: IRslSyntaxNode) => void
): void {
    action(node);

    for (const child of node.children || []) {
        visit(child, action);
    }
}

/**
 * Токены условия: всё внутри первых скобок оператора, на любой глубине.
 *
 * Глубина важна: в `if ((x = 1) and (y == 2))` присваивание стоит во
 * вложенных скобках, и остановиться на верхнем уровне значило бы его не
 * заметить. Какие из них задуманы, решает suspiciousAssignments.
 *
 * Границы берутся у самого оператора: у `IfStatement` его span включает и
 * ветви `elif`, поэтому считается ПЕРВАЯ сбалансированная группа после
 * ключевого слова, а не всё подряд до конца узла.
 */
function conditionTokens(
    tokens: readonly IRslToken[],
    node: IRslSyntaxNode
): IRslToken[] {
    const inside: IRslToken[] = [];
    let depth = 0;

    for (
        let at = lowerBoundTokenIndex(tokens, node.start);
        at < tokens.length;
        at++
    ) {
        const token = tokens[at];

        if (token.start >= node.end) {
            break;
        }

        if (token.kind !== "symbol") {
            if (depth > 0) {
                inside.push(token);
            }

            continue;
        }

        if (token.raw === "(") {
            depth++;

            if (depth > 1) {
                inside.push(token);
            }

            continue;
        }

        if (token.raw === ")") {
            depth--;

            if (depth === 0) {
                /* Условие закрылось: дальше тело оператора, оно не наше. */
                break;
            }

            inside.push(token);

            continue;
        }

        if (depth > 0) {
            inside.push(token);
        }
    }

    return inside;
}

/** Сравнения: рядом с ними присваивание в скобках — это `(x = F()) > 0`. */
const COMPARISONS = new Set(["==", "!=", "<", ">", "<=", ">="]);

/**
 * Присваивания, похожие на описку.
 *
 * Два вида задуманы заведомо, и заменить в них `=` на `==` нельзя без потери
 * смысла: присваивание в своих скобках, результат которого тут же сравнивают
 * — `(x = F()) > 0`, — и присваивание в аргументе вызова —
 * `ListPt(key = TRecHandler("party"))`. На проекте банка на них приходилась
 * половина сообщений правила.
 */
function suspiciousAssignments(
    condition: readonly IRslToken[]
): IRslToken[] {
    const code = syntaxTokens(condition);
    const result: IRslToken[] = [];
    /* Открытые скобки: чем они открыты и что в них присвоено. */
    const groups: { intended: boolean; found: IRslToken[] }[] = [];
    let current = { intended: false, found: result };

    code.forEach((token, at) => {
        if (token.kind !== "symbol") {
            return;
        }

        if (token.raw === "(") {
            const before = code[at - 1];

            groups.push(current);
            current = {
                intended: before !== undefined && (
                    (before.kind === "identifier" &&
                        !isRslKeyword(normalizeIdentifier(before.value))) ||
                    /* `this.(fld = "sum")` — запомнить имя поля. */
                    before.raw === "." ||
                    isComparison(before)
                ),
                found: []
            };
        } else if (token.raw === ")") {
            const closed = current;

            current = groups.pop() || { intended: false, found: result };

            if (!closed.intended && !isComparison(code[at + 1])) {
                current.found.push(...closed.found);
            }
        } else if (
            token.raw === "=" && !assignsCallResult(code, at) &&
            !assignsAnswer(code, at)
        ) {
            current.found.push(token);
        }
    });

    return result.sort((left, right) => left.start - right.start);
}

/** Эти только преобразуют значение: `if (a = trim(b))` похоже на описку. */
const CONVERSIONS = new Set([
    "abs", "date", "double", "int", "integer", "money", "round", "string",
    "strlwr", "strupr", "substr", "trim"
]);

/**
 * `if (node = FindNode(xml, "id"))` — запомнить ответ и сразу проверить.
 *
 * Так пишут намеренно: на рабочем проекте это 556 сообщений правила из 762.
 * Описка выглядит иначе: `if (kind = 113)`, `if (cmd = DLG_KEY)`.
 */
function assignsCallResult(code: readonly IRslToken[], at: number): boolean {
    let next = at + 1;

    if (normalizeIdentifier(code[next]?.value || "") === "not") {
        next++;
    }

    while (
        code[next]?.kind === "identifier" &&
        code[next + 1]?.raw === "." &&
        code[next + 2]?.kind === "identifier"
    ) {
        next += 2;
    }

    const name = normalizeIdentifier(code[next]?.value || "");

    return code[next]?.kind === "identifier" && code[next + 1]?.raw === "(" &&
        !isRslKeyword(name) && !CONVERSIONS.has(name);
}

/**
 * `if (inRec = (cmd == DLG_INREC))` — запомнить ответ на вопрос.
 *
 * Скобка начинает само значение и в ней сравнение или NOT: описка вместо
 * `==` так не выглядит.
 */
function assignsAnswer(code: readonly IRslToken[], at: number): boolean {
    if (code[at + 1]?.raw !== "(") {
        return false;
    }

    let depth = 0;
    let answers = false;

    for (let next = at + 1; next < code.length; next++) {
        const token = code[next];

        if (token.raw === "(") {
            depth++;
        } else if (token.raw === ")" && --depth === 0) {
            break;
        } else if (depth === 1) {
            answers ||= isComparison(token) ||
                normalizeIdentifier(token.value) === "not";
        }
    }

    return answers;
}

function isComparison(token: IRslToken | undefined): boolean {
    return token?.kind === "symbol" && COMPARISONS.has(token.raw);
}
