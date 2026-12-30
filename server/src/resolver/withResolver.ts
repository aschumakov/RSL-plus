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
import { readRslAccessChain, type IRslAccessSegment } from "../analysis/accessChain";
import { enclosingOf } from "../core/nestedRanges";
import { RslResolverPart } from "./resolverPart";

/** Тело With и объект, к которому относятся имена внутри. */
interface IWithBody {
    start: number;
    end: number;
    /** Номер токена сразу за объектом: закрывающая скобка With. */
    close: number;
}

export interface IRslWithMembers {
    /** По одному от каждого объекта, у которого он есть; ближний первым. */
    members: readonly IIndexedSymbol[];
    /** Класс одного из объектов неизвестен: такой член у него может быть. */
    isUnknown: boolean;
}

/** Тела With вокруг места, внутреннее первым; undefined — With в файле нет. */
type BodiesAround = ((offset: number) => readonly IWithBody[]) | undefined;

export class RslWithResolver extends RslResolverPart {
    private readonly bodies = new WeakMap<object, { around: BodiesAround }>();

    /** Есть ли в файле With: без него спрашивать об именах незачем. */
    hasBodies(module: IIndexedModule): boolean {
        return this.bodiesOf(module) !== undefined;
    }

    /** Члены объектов With под этим именем; undefined — место не внутри With. */
    membersAt(
        module: IIndexedModule,
        tree: RslSymbol,
        offset: number,
        name: string,
        /** Хватит ближайшего: так отвечает переход. */
        isFirst = false
    ): IRslWithMembers | undefined {
        const around = this.objectsAt(module, offset);

        if (around.length === 0) {
            return undefined;
        }

        const members: IIndexedSymbol[] = [];
        let isUnknown = false;

        for (const chain of around) {
            const type = chain.length > 0
                ? this.parts.members.typeOfChain(module.uri, tree, chain)?.found
                : undefined;

            if (!type) {
                isUnknown = true;
                continue;
            }

            const member = this.parts.hierarchy.resolveMemberInHierarchy(
                module.uri, tree, chain[chain.length - 1].start, type, name
            );

            if (member) {
                members.push(member);
            }

            if (isFirst && members.length > 0) {
                break;
            }
        }

        return { members, isUnknown };
    }

    /** Объекты всех With вокруг, ближний первым; пустой — это не цепочка. */
    objectsAt(
        module: IIndexedModule, offset: number
    ): IRslAccessSegment[][] {
        const around = this.bodiesOf(module)?.(offset) || [];
        const tokens = this.parts.getTokens(module);

        return around.map(({ close }) => readRslAccessChain(tokens, close));
    }

    private bodiesOf(module: IIndexedModule): BodiesAround {
        const known = this.bodies.get(module.syntax);

        if (known) {
            return known.around;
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

        const around = result.length > 0 ? enclosingOf(result) : undefined;

        this.bodies.set(module.syntax, { around });

        return around;
    }
}
