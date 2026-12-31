/**
 * Какие вызовы макроса могут дойти до других макросов файла — сами или через
 * цепочку вызовов.
 *
 * Граф строится один раз на файл: спрашивают о нём у каждого обращения к
 * объекту, и обход вызовов заново делал F2 квадратичным.
 */

import {
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import type { RslCallEffects } from "./callEffects";
import { visibleDeclaration } from "./calledDeclaration";
import { collectRslCallSites, type IRslCallSite } from "./callSiteFacts";
import { collectCodeUnits } from "./codeUnits";
import { addToGroup } from "../core/groups";

/** Запускают процедуру, имя которой бывает известно только при работе. */
const CALL_BY_NAME = new Set([
    "execmacro", "execmacro2", "execmacrofile", "r2m", "callr2m"
]);

interface IRun {
    /** Закрывающая скобка вызова: аргументы вычисляются до него. */
    runsAt: number;
    /** Макросы файла с этим именем: одноимённых бывает несколько. */
    nodes: readonly IRslSyntaxNode[];
    /** Кого запустят, отсюда не видно: возможно, любой из них. */
    isOpen: boolean;
}

export class RslRunReach {
    private built: ReadonlyMap<IRslSyntaxNode, readonly IRun[]> | undefined;
    private readonly answers = new WeakMap<
        ReadonlySet<IRslSyntaxNode>, ReadonlyMap<IRslSyntaxNode, readonly number[]>
    >();

    constructor(
        private readonly module: IIndexedModule,
        private readonly index: WorkspaceIndex,
        private readonly effects: RslCallEffects
    ) {}

    /** Где в этом макросе могут запустить один из wanted: по возрастанию. */
    startsIn(
        owner: IRslSyntaxNode, wanted: ReadonlySet<IRslSyntaxNode>
    ): readonly number[] {
        if (wanted.size === 0) {
            return [];
        }

        let answer = this.answers.get(wanted);

        if (!answer) {
            answer = this.reaching(wanted);
            this.answers.set(wanted, answer);
        }

        return answer.get(owner) || [];
    }

    private reaching(
        wanted: ReadonlySet<IRslSyntaxNode>
    ): ReadonlyMap<IRslSyntaxNode, readonly number[]> {
        const runs = this.runs();
        const callers = new Map<IRslSyntaxNode, IRslSyntaxNode[]>();
        const found = new Set(wanted);

        for (const [unit, items] of runs) {
            for (const { nodes, isOpen } of items) {
                if (isOpen) {
                    found.add(unit);
                }

                for (const node of nodes) {
                    const known = callers.get(node);

                    if (known) {
                        known.push(unit);
                    } else {
                        callers.set(node, [unit]);
                    }
                }
            }
        }

        /* Набор растёт на ходу: так обход доходит до всех вызывающих. */
        for (const node of found) {
            callers.get(node)?.forEach(caller => found.add(caller));
        }

        return new Map([...runs].map(([unit, items]) => [unit, items
            .filter(({ nodes, isOpen }) =>
                isOpen || nodes.some(node => found.has(node)))
            .map(({ runsAt }) => runsAt)
            .sort((left, right) => left - right)]));
    }

    private runs(): ReadonlyMap<IRslSyntaxNode, readonly IRun[]> {
        if (this.built) {
            return this.built;
        }

        const { module } = this;
        const { root, tokens } = module.syntax;
        const units = collectCodeUnits(module, root);
        const own = new Map<string, IRslSyntaxNode[]>();
        /** По месту ExecMacro, R2M или Sort: кого они назвали строкой. */
        const named = new Map<number, IRslCallSite[]>();

        for (const { node } of units) {
            const name = normalizeIdentifier(node.name || "");

            if (name) {
                addToGroup(own, name, node);
            }
        }

        for (const site of collectRslCallSites(tokens)) {
            if (site.calleeOffset !== undefined) {
                named.set(site.calleeOffset,
                    [...named.get(site.calleeOffset) || [], site]);
            }
        }

        this.built = new Map(units.map(unit => {
            const items: IRun[] = [];

            for (const { kind, start, value } of unit.tokens) {
                if (kind !== "identifier") {
                    continue;
                }

                const name = normalizeIdentifier(value);
                const nodes = own.get(name) || [];
                const byName = nodes.length > 0 ? [] : named.get(start) || [];
                const written = byName.map(site => {
                    const target = site.moduleName || site.isModuleUnknown
                        ? undefined
                        : own.get(normalizeIdentifier(site.targetName));

                    /* R2M метод не запускает: чужой нам ничем не грозит. */
                    return site.kind === "r2m" ? target || [] : target;
                });
                const isOpen = nodes.length === 0 && (
                    written.includes(undefined) ||
                    CALL_BY_NAME.has(name) && byName.length === 0 ||
                    this.mayCallBack(start)
                );

                if (isOpen || nodes.length > 0 || written.length > 0) {
                    items.push({
                        runsAt: this.runsAt(start), isOpen,
                        nodes: [...nodes, ...written.flatMap(item => item || [])]
                    });
                }
            }

            return [unit.node, items];
        }));

        return this.built;
    }

    private runsAt(start: number): number {
        const { tokens } = this.module.syntax;
        const at = lowerBoundTokenIndex(tokens, start);
        const close = isSymbolToken(tokens[at + 1], "(")
            ? matchingParenIndex(tokens, at + 1) : at;

        return tokens[close]?.start ?? start;
    }

    /** Код другого файла: что он зовёт обратно, отсюда не видно. */
    private mayCallBack(start: number): boolean {
        const { effects, index, module } = this;
        const { syntax: { tokens }, uri } = module;
        const at = lowerBoundTokenIndex(tokens, start);

        if (isAfterDot(tokens, at)) {
            return isSymbolToken(tokens[at + 1], "(") &&
                effects.leavesTrace(at, true);
        }

        if (!effects.mayCall(at)) {
            return false;
        }

        const found = visibleDeclaration(module, tokens[at].value, start, index);

        return found !== undefined && found.uri !== uri &&
            !found.symbol.isBuiltin;
    }
}
