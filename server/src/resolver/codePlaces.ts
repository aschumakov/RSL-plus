/**
 * Где в программе стоит место: в каком макросе, классе и ветке — по дереву
 * разбора.
 *
 * Порядок строк отвечает на вопрос «что выполнится раньше» только внутри
 * одного макроса. Метод, написанный выше, могут позвать позже, а ветка ELSE
 * после THEN не выполняется никогда.
 */

import { innermostOf, type InnermostAt } from "../core/nestedRanges";
import {
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import type { IIndexedModule } from "../workspaceIndex";

export interface IRslCodePlace {
    start: number;
    end: number;
    parent?: IRslCodePlace;
    /** Макрос, класс или файл: внутри него команды идут по порядку. */
    owner: IRslSyntaxNode;
    /** Класс, внутри которого стоит место. */
    inClass?: IRslSyntaxNode;
    /** Тело IF, цикла или ONERROR: может не выполниться. */
    isBranch?: boolean;
    /** Тело цикла: на втором круге сюда дойдёт и сделанное ниже. */
    isLoop?: boolean;
    /** Конец IF: в остальных его ветках сделанное здесь не видно. */
    deadUntil?: number;
}

const places = new WeakMap<IRslSyntaxNode, InnermostAt<IRslCodePlace>>();

/** Самое внутреннее место; считается раз на разбор файла. */
export function rslPlaceAt(
    { syntax: { root, tokens } }: IIndexedModule, offset: number
): IRslCodePlace {
    let known = places.get(root);

    if (!known) {
        known = innermostOf(collect(root, tokens));
        places.set(root, known);
    }

    return known(offset)!;
}

function collect(
    root: IRslSyntaxNode, tokens: readonly IRslToken[]
): IRslCodePlace[] {
    const result: IRslCodePlace[] = [];
    const add = (place: IRslCodePlace): IRslCodePlace => {
        result.push(place);

        return place;
    };
    /*
     * Простых команд в дереве нет — их читают по токенам, поэтому тело
     * начинается сразу за скобками условия.
     */
    const bodyStart = ({ start }: IRslSyntaxNode): number => {
        const at = lowerBoundTokenIndex(tokens, start);

        /* `If x` без скобок при наборе: чужую скобку ниже не берём. */
        return isSymbolToken(tokens[at + 1], "(")
            ? tokens[matchingParenIndex(tokens, at + 1)]?.end ?? tokens[at].end
            : tokens[at].end;
    };
    const visit = (node: IRslSyntaxNode, parent: IRslCodePlace): void => {
        const { start, end, children, kind } = node;
        const inside = { start, end, parent, ...ownerOf(parent) };
        let place = parent;

        switch (kind) {
            case "MacroDeclaration":
                place = add({ ...inside, owner: node });
                break;
            case "ClassDeclaration":
                place = add({ ...inside, owner: node, inClass: node });
                break;
            case "ForStatement":
            case "WhileStatement":
                place = add({ ...inside, isBranch: true, isLoop: true });
                break;
            case "OnErrorClause":
                place = add({ ...inside, isBranch: true });
                break;
            case "IfStatement": {
                /* Условие IF проверяют всегда, условие ELIF — не всегда. */
                const clauses = children.filter(isClause);
                const body = add({
                    ...inside, start: bodyStart(node),
                    end: clauses[0]?.start ?? end,
                    isBranch: true, deadUntil: end
                });

                for (const child of children) {
                    if (!isClause(child)) {
                        visit(child, child.start < body.start ? parent : body);
                        continue;
                    }

                    const around = child.kind === "ElseClause" ? parent : add({
                        ...inside, start: child.start, end: child.end,
                        isBranch: true
                    });
                    const clause = add({
                        ...inside, parent: around,
                        start: child.kind === "ElseClause"
                            ? child.start : bodyStart(child),
                        end: child.end, isBranch: true, deadUntil: end
                    });

                    child.children.forEach(item => visit(
                        item, item.start < clause.start ? around : clause
                    ));
                }
                return;
            }
            default:
                break;
        }

        children.forEach(child => visit(child, place));
    };
    const whole = add({ start: 0, end: Infinity, owner: root });

    root.children.forEach(node => visit(node, whole));

    return result;
}

function isClause({ kind }: IRslSyntaxNode): boolean {
    return kind === "ElseIfClause" || kind === "ElseClause";
}

function ownerOf(
    { owner, inClass }: IRslCodePlace
): Pick<IRslCodePlace, "owner" | "inClass"> {
    return { owner, inClass };
}

/** Не доходит ли сделанное в `from` до этого места: другая ветка того же IF. */
export function isRslOtherBranch(from: IRslCodePlace, offset: number): boolean {
    for (let at: IRslCodePlace | undefined = from; at; at = at.parent) {
        if (at.end <= offset && offset < (at.deadUntil || 0)) {
            return true;
        }
    }

    return false;
}

/**
 * Самый внешний цикл вокруг места, начатый после `after`: что стоит в нём
 * ниже или в другой ветке, на следующем круге окажется раньше.
 */
export function rslLoopAround(
    from: IRslCodePlace, after: number
): IRslCodePlace | undefined {
    let result: IRslCodePlace | undefined;

    for (
        let at: IRslCodePlace | undefined = from;
        at && at.owner === from.owner && at.start > after;
        at = at.parent
    ) {
        result = at.isLoop ? at : result;
    }

    return result;
}

interface IRslFileClasses {
    byName: ReadonlyMap<string, IRslSyntaxNode>;
    /** Класс и его предки. */
    lines: Map<IRslSyntaxNode, readonly IRslSyntaxNode[]>;
}

/* По корню, а не по классу: при наборе узел класса живёт дольше его предка. */
const fileClasses = new WeakMap<IRslSyntaxNode, IRslFileClasses>();

/** Класс и его предки из этого же файла: ближний первым. */
export function rslOwnClassLine(
    { syntax: { root } }: IIndexedModule, from: IRslSyntaxNode | undefined
): readonly IRslSyntaxNode[] {
    if (!from) {
        return [];
    }

    const { byName, lines } = classesOf(root);
    let result = lines.get(from);

    if (!result) {
        const line = new Set<IRslSyntaxNode>();

        for (
            let at: IRslSyntaxNode | undefined = from;
            at && !line.has(at);
            at = byName.get(normalizeIdentifier(at.baseClassName || ""))
        ) {
            line.add(at);
        }

        result = [...line];
        lines.set(from, result);
    }

    return result;
}

function classesOf(root: IRslSyntaxNode): IRslFileClasses {
    let result = fileClasses.get(root);

    if (!result) {
        /* Из одноимённых классов годится первый: он и стоит в Map последним. */
        result = {
            byName: new Map(root.children
                .filter(({ kind, name }) => kind === "ClassDeclaration" && name)
                .reverse()
                .map(node => [normalizeIdentifier(node.name!), node])),
            lines: new Map()
        };
        fileClasses.set(root, result);
    }

    return result;
}
