/**
 * Имена внутри With: `With (panel) Width = 800; End;` — это panel.Width.
 *
 * Что важнее, член объекта или одноимённое внешнее имя, в документации не
 * сказано. Поэтому член отвечает, только если внешнего имени нет, а
 * переименование спрашивает, однозначно ли имя.
 */

import {
    isSymbolToken,
    lowerBoundTokenIndex,
    matchingParenIndex
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import { readRslAccessChain } from "../analysis/accessChain";
import { RslResolverPart } from "./resolverPart";

/** Тело With и объект, к которому относятся имена внутри. */
interface IWithBody {
    start: number;
    end: number;
    /** Номер токена сразу за объектом: закрывающая скобка With. */
    close: number;
}

export interface IRslWithMember {
    member?: IIndexedSymbol;
    /** Класс объекта неизвестен: такой член у него может быть. */
    isUnknown: boolean;
}

const NONE: readonly IWithBody[] = [];

export class RslWithResolver extends RslResolverPart {
    private readonly bodies = new WeakMap<object, readonly IWithBody[]>();

    /** Есть ли в файле With: без него спрашивать об именах незачем. */
    hasBodies(module: IIndexedModule): boolean {
        return this.bodiesOf(module).length > 0;
    }

    /** Член объекта With под этим именем; undefined — имя не внутри With. */
    memberAt(
        module: IIndexedModule,
        tree: RslSymbol,
        offset: number,
        name: string
    ): IRslWithMember | undefined {
        const around = this.bodiesOf(module).filter(({ start, end }) =>
            start <= offset && offset < end);

        if (around.length === 0) {
            return undefined;
        }

        const tokens = this.parts.getTokens(module);
        let isUnknown = false;

        /* Внутренний With стоит позже и отвечает первым. */
        for (const { close } of around.reverse()) {
            const chain = readRslAccessChain(tokens, close);
            const type = chain.length > 0
                ? this.parts.members.typeOfChain(module.uri, tree, chain)?.found
                : undefined;

            if (!type) {
                isUnknown = true;
                continue;
            }

            const member = this.parts.hierarchy.resolveMemberInHierarchy(
                module.uri, tree, tokens[close - 1].start, type, name
            );

            if (member) {
                return { member, isUnknown };
            }
        }

        return { isUnknown };
    }

    private bodiesOf(module: IIndexedModule): readonly IWithBody[] {
        const known = this.bodies.get(module.syntax);

        if (known) {
            return known;
        }

        const tokens = this.parts.getTokens(module);
        const result: IWithBody[] = [];

        /* With редок: дерево обходят только ради файла, где он есть. */
        if (tokens.some(({ kind, value }) => kind === "identifier" &&
            value.length === 4 && value.toLowerCase() === "with")) {
            const visit = (node: IRslSyntaxNode): void => {
                if (node.kind === "WithStatement") {
                    const open = lowerBoundTokenIndex(tokens, node.start) + 1;
                    const close = isSymbolToken(tokens[open], "(")
                        ? matchingParenIndex(tokens, open) : -1;

                    if (close > open) {
                        result.push({
                            start: tokens[close].end, end: node.end, close
                        });
                    }
                }

                node.children.forEach(visit);
            };

            visit(module.syntax.root);
        }

        const bodies = result.length > 0 ? result : NONE;

        this.bodies.set(module.syntax, bodies);

        return bodies;
    }
}
