/**
 * Наверняка ли слева от точки объект выведенного класса.
 *
 * Подсказке хватает вероятного типа. Сказать «нет такого члена» или
 * переименовать обращение можно, только если объект другого класса сюда
 * попасть не мог: ни с прошлого круга цикла, ни из вызванной процедуры, ни
 * через другую ссылку на тот же объект.
 *
 * Отвечает по цепочке обращений, а не по слову перед точкой: `(S).Go()`,
 * `With (S)` и `R2M(S, "Go")` спрашивают об одном и том же S.
 */

import {
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import type {
    IRslAssignedPlace,
    IRslAssignedValue
} from "../resolver/assignmentInference";
import { isRslOtherBranch, rslLoopAround } from "../resolver/codePlaces";
import { rslReturnValues } from "../resolver/returnTypeInference";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import {
    rslChainEnd,
    rslChainOf,
    type IRslAccessSegment
} from "./accessChain";
import { RslCallEffects } from "./callEffects";
import { RslRunReach } from "./runReach";

export interface IRslObjectDoubt {
    /** Другого класса здесь быть не может. */
    isCertain: boolean;
    /** Известные классы, объекты которых сюда кладут, — и выведенный тоже. */
    classes: readonly IIndexedSymbol[];
}

const CERTAIN: IRslObjectDoubt = { isCertain: true, classes: [] };
const UNCERTAIN: IRslObjectDoubt = { isCertain: false, classes: [] };

/** Дальше цепочку `S = S.Next()` не раскручиваем: ответа просто нет. */
const MAXIMUM_DEPTH = 200;

/** Ответы об одном файле; живёт столько же, сколько одна его проверка. */
export class RslObjectDoubts {
    private readonly effects: RslCallEffects;
    private readonly reach: RslRunReach;
    /** По месту слова или по списку присваиваний: см. once. */
    private readonly known = new Map<unknown, IRslObjectDoubt>();
    /** Что считается сейчас и на какой глубине. */
    private readonly running = new Map<unknown, number>();
    /** Ответы, верные только внутри незаконченного круга. */
    private readonly partial = new Map<
        unknown, { doubt: IRslObjectDoubt; reached: number }
    >();
    /** Ключи partial в порядке появления. */
    private readonly circle: unknown[] = [];
    /** Самая внешняя глубина, в которую упёрся расчёт. */
    private reached = Infinity;
    private readonly changes = new Map<string, readonly number[]>();
    private places: ReadonlyMap<string, readonly number[]> | undefined;
    /** Чужие макросы, где переменной дают другое: по набору присваиваний. */
    private readonly writers = new WeakMap<
        readonly IRslAssignedPlace[], Map<IRslSyntaxNode, Set<IRslSyntaxNode>>
    >();

    constructor(
        private readonly module: IIndexedModule,
        private readonly resolver: RslScopeResolver
    ) {
        const { workspaceIndex } = resolver;

        this.effects = new RslCallEffects(module, workspaceIndex);
        this.reach = new RslRunReach(module, workspaceIndex, this.effects);
    }

    of(chain: readonly IRslAccessSegment[]): IRslObjectDoubt {
        const last = chain[chain.length - 1];

        if (!last) {
            return CERTAIN;
        }

        return this.once(last.start, () => united([
            ...chain.length > 1 ? [this.ofMember(chain)] : [],
            last.call ? this.ofReturned(last) : this.ofVariable(last)
        ]));
    }

    /**
     * Считает один раз. `a = a.Next()` спрашивает о себе самом: спорить с
     * собой не о чем, и внутри круга ответ — «наверняка». Запоминается он,
     * когда посчитан весь круг, а до того служит только этому кругу: иначе
     * цепочка таких присваиваний считалась бы заново на каждом шаге.
     */
    private once(key: unknown, compute: () => IRslObjectDoubt): IRslObjectDoubt {
        const known = this.known.get(key);
        const partial = this.partial.get(key);
        const depth = this.running.size;

        if (known) {
            return known;
        }

        if (partial || this.running.has(key) || depth >= MAXIMUM_DEPTH) {
            this.reached = Math.min(this.reached,
                partial?.reached ?? this.running.get(key) ?? 0);

            return partial?.doubt || (this.running.has(key)
                ? CERTAIN : UNCERTAIN);
        }

        const outer = this.reached;
        const mark = this.circle.length;

        this.reached = Infinity;
        this.running.set(key, depth);

        const doubt = compute();
        const { reached } = this;

        this.running.delete(key);

        if (reached >= depth) {
            this.known.set(key, doubt);
            this.circle.splice(mark)
                .forEach(item => this.partial.delete(item));
            this.reached = outer;
        } else {
            this.partial.set(key, { doubt, reached });
            this.circle.push(key);
            this.reached = Math.min(outer, reached);
        }

        return doubt;
    }

    /** `S.item`: в S лежит другой объект — значит, и item не тот. */
    private ofMember(chain: readonly IRslAccessSegment[]): IRslObjectDoubt {
        const owner = this.of(chain.slice(0, -1));
        const last = chain[chain.length - 1];

        return {
            isCertain: owner.isCertain,
            classes: owner.classes.flatMap(item =>
                this.resolver.typeOfMember(this.module, item, last)?.found || [])
        };
    }

    /** Процедура этого файла без типа результата отдаёт то, что в return. */
    private ofReturned({ start }: IRslAccessSegment): IRslObjectDoubt {
        const { symbolTree, syntax: { tokens }, uri } = this.module;
        const called = this.resolver.resolveAt(uri, symbolTree, start);
        const declared = normalizeIdentifier(called?.symbol.typeName || "");

        return called?.uri !== uri || declared && declared !== "variant"
            ? CERTAIN
            : united(rslReturnValues(tokens, symbolTree, called.symbol)
                .map(({ first, last }) =>
                    this.of(rslChainOf(tokens, first, last + 1) || [])));
    }

    private ofVariable({ name, start }: IRslAccessSegment): IRslObjectDoubt {
        const { module, resolver } = this;
        const token = module.syntax
            .tokens[lowerBoundTokenIndex(module.syntax.tokens, start)];
        const values = normalizeIdentifier(name) === "this"
            ? undefined : resolver.assignedValuesAt(module, token);

        if (!values) {
            return CERTAIN;
        }

        const { from, ofClass, others, place, same } = values;
        /* В `S = A()` сам A выполняется раньше, чем S получит значение. */
        const begin = from === undefined
            ? Math.max(place.owner.start, 0) : this.assignedAt(from);
        const loop = rslLoopAround(place, begin);
        const isPassed = (offset: number): boolean =>
            offset > begin && offset < start ||
            loop !== undefined && loop.start <= offset && offset < loop.end;
        const anyPassed = (offsets: readonly number[]): boolean =>
            hasBetween(offsets, begin + 1, start) ||
            loop !== undefined && hasBetween(offsets, loop.start, loop.end);
        const reaching = (
            items: readonly IRslAssignedValue[]
        ): IRslAssignedValue[] => items.slice(
            firstFrom(items, Math.min(begin + 1, loop?.start ?? start)),
            firstFrom(items, Math.max(start, loop?.end ?? start))
        ).filter(item =>
            item.place.owner === place.owner && isPassed(item.offset) &&
            (loop !== undefined && item.offset >= loop.start ||
                !isRslOtherBranch(item.place, start)));
        /* `Fill(x)`: процедура кладёт в переменную своё. */
        const isChanged = anyPassed(this.changesOf(normalizeIdentifier(name)));

        /*
         * Своего присваивания выше нет — дойти могло любое; есть — то, что
         * сделано после него: здесь же, по ссылке или из вызванного макроса.
         */
        if (from === undefined) {
            return united([
                others.length === 0 && !isChanged &&
                    !this.isDerivedElsewhere(ofClass) ? CERTAIN : UNCERTAIN,
                this.ofValues(others), this.ofValues(same)
            ]);
        }

        const near = reaching(others);
        const isRewritten = anyPassed(this.reach.startsIn(
            place.owner, this.writersOf(others, place.owner)));

        return united([
            near.length === 0 && !isRewritten && !isChanged
                ? CERTAIN : UNCERTAIN,
            isRewritten || isChanged ? this.ofValues(others) : CERTAIN,
            ...near.map(item => this.ofValue(item)),
            ...reaching(same).map(item => this.ofValue(item)),
            ...same.slice(firstFrom(same, from), firstFrom(same, from + 1))
                .map(item => this.ofValue(item))
        ]);
    }

    /** Ответ на весь список один: его спрашивает каждое обращение. */
    private ofValues(values: readonly IRslAssignedValue[]): IRslObjectDoubt {
        return this.once(
            values, () => united(values.map(item => this.ofValue(item))));
    }

    /** `S = box.item`: сомнение в box — сомнение и в S. */
    private ofValue(
        { offset, typeName, uri }: IRslAssignedValue
    ): IRslObjectDoubt {
        const { module, resolver } = this;
        const { symbolTree } = module;
        const chain = uri === module.uri ? this.valueAt(offset) : [];
        /*
         * `T = S` вывод типа не разбирает: чей там объект, скажет цепочка. Она
         * же отличит закрытый класс чужого файла от открытого тёзки.
         */
        const exact = chain.length > 0
            ? resolver.typeOfChain(module.uri, symbolTree, chain)?.found
            : undefined;
        const found = exact || typeName &&
            resolver.resolveTypeName(module.uri, symbolTree, typeName);

        return united([
            this.of(chain), { isCertain: true, classes: found ? [found] : [] }
        ]);
    }

    /** Цепочка справа от `=` в присваивании, чьё имя стоит здесь. */
    private valueAt(offset: number): readonly IRslAccessSegment[] {
        const { tokens } = this.module.syntax;
        const { end, first } = this.valueSpan(offset);

        return rslChainOf(tokens, first, end) || [];
    }

    /** Последнее слово значения: дальше переменная уже новая. */
    private assignedAt(offset: number): number {
        return this.module.syntax.tokens[this.valueSpan(offset).end - 1].start;
    }

    private valueSpan(offset: number): { first: number; end: number } {
        const { tokens } = this.module.syntax;
        const first = lowerBoundTokenIndex(tokens, offset) + 2;

        return { first, end: tokens[first]?.kind === "identifier"
            ? rslChainEnd(tokens, first) : first };
    }

    private writersOf(
        others: readonly IRslAssignedPlace[], owner: IRslSyntaxNode
    ): ReadonlySet<IRslSyntaxNode> {
        let byOwner = this.writers.get(others);

        if (!byOwner) {
            byOwner = new Map();
            this.writers.set(others, byOwner);
        }

        let result = byOwner.get(owner);

        if (!result) {
            result = new Set(others.map(({ place }) => place.owner));
            result.delete(owner);
            byOwner.set(owner, result);
        }

        return result;
    }

    /** Места, где переменную с этим именем меняют по ссылке. */
    private changesOf(name: string): readonly number[] {
        const { tokens } = this.module.syntax;
        let result = this.changes.get(name);

        if (!this.places) {
            const places = new Map<string, number[]>();

            tokens.forEach(({ kind, value }, at) => {
                if (kind === "identifier") {
                    const key = normalizeIdentifier(value);
                    const known = places.get(key);

                    if (known) {
                        known.push(at);
                    } else {
                        places.set(key, [at]);
                    }
                }
            });
            this.places = places;
        }

        if (!result) {
            result = (this.places.get(name) || [])
                .filter(at => this.effects.changesForSure(at))
                .map(at => tokens[at].start);
            this.changes.set(name, result);
        }

        return result;
    }

    /** Есть ли в других файлах наследник: он кладёт в поле что захочет. */
    private isDerivedElsewhere(ofClass?: string): boolean {
        const { catalog } = this.resolver.workspaceIndex;
        const names = new Set(
            ofClass === undefined ? [] : [normalizeIdentifier(ofClass)]
        );

        for (const name of names) {
            for (const derived of catalog.implementationsOf(name)) {
                if (derived.uri !== this.module.uri) {
                    return true;
                }

                names.add(normalizeIdentifier(derived.name));
            }
        }

        return false;
    }
}

function united(parts: readonly IRslObjectDoubt[]): IRslObjectDoubt {
    const classes = new Map(parts.flatMap(part => part.classes)
        .map(item => [item.uri + " " + item.symbol.id, item]));

    return {
        isCertain: parts.every(({ isCertain }) => isCertain),
        classes: [...classes.values()]
    };
}

/** Есть ли смещение в [from, to); список по возрастанию. */
function hasBetween(
    offsets: readonly number[], from: number, to: number
): boolean {
    return offsets[firstOf(offsets, from, offset => offset)] < to;
}

/** Номер первого присваивания не раньше `from`. */
function firstFrom(items: readonly IRslAssignedPlace[], from: number): number {
    return firstOf(items, from, ({ offset }) => offset);
}

function firstOf<T>(
    items: readonly T[], from: number, offsetOf: (item: T) => number
): number {
    let low = 0;
    let high = items.length;

    while (low < high) {
        const middle = (low + high) >> 1;

        if (offsetOf(items[middle]) < from) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    return low;
}
