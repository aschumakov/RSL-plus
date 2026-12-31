import {
    type IRslAccessSegment,
    readRslAccessChain,
    rslChainEnd
} from "../analysis/accessChain";
import { type IRslHotStamp, sameRslHotStamp } from "../analysis/semanticState";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import {
    isRslOtherBranch,
    rslOwnClassLine,
    rslPlaceAt,
    type IRslCodePlace
} from "./codePlaces";
import type { IRslSyntaxNode } from "../parsing/syntaxTree";
import { RslResolverPart } from "./resolverPart";
import { isSameRslClass } from "./returnTypeInference";
import { getScopeChain, isAssignableObject } from "./scopeLookup";
import { endsStatement, isInsideAssignedValue } from "./tokenLookup";

/** Где переменной присвоили значение. */
export interface IRslAssignedPlace {
    /** Позиция имени цели присваивания. */
    offset: number;
    /** Макрос, класс и ветка, где оно стоит. */
    place: IRslCodePlace;
}

export interface IRslAssignedValue extends IRslAssignedPlace {
    /** Файл с этим присваиванием: у чужой переменной бывает не наш. */
    uri: string;
    /** Класс объекта; пусто — неизвестен. */
    typeName: string;
}

/** Что могло оказаться в переменной к этому месту. */
export interface IRslAssignedValues {
    /** Где стоит сам вопрос. */
    place: IRslCodePlace;
    /** Ближайшее присваивание, которое закрывает прежние, если оно есть. */
    from?: number;
    /** Присваивания, где кладут объект другого или неизвестного класса. */
    others: readonly IRslAssignedValue[];
    /** Присваивания, где кладут объект выведенного класса. */
    same: readonly IRslAssignedValue[];
    /** Класс, если это его поле и пишут в него не только отсюда. */
    ofClass?: string;
}

/** Ответы по предмету и вопросу: см. remembered. */
type RslAnswers<T> = WeakMap<object, Map<unknown, {
    stamp: IRslHotStamp;
    returnInference: boolean;
    answer: T;
}>>;

/**
 * Тип из присваивания.
 *
 * Имени мало: закрытый класс, объект которого отдаёт чужая процедура, и
 * открытый класс из Import бывают тёзками. Имя и класс идут вместе, одним
 * расчётом: два обхода цепочки `S = S.Step()` множили бы друг друга на каждом
 * звене.
 */
export interface IRslAssignedType {
    typeName: string;
    /** Сам класс; нет — известно лишь имя. */
    found?: IIndexedSymbol;
    /** Одноимённых классов несколько, и какой из них здесь, не сказать. */
    isMixed?: boolean;
}

const UNKNOWN_TYPE: IRslAssignedType = { typeName: "" };

/** Общий тип двух присваиваний; undefined — типы разные. */
function sharedType(
    left: IRslAssignedType,
    right: IRslAssignedType
): IRslAssignedType | undefined {
    if (normalizeIdentifier(left.typeName) !==
        normalizeIdentifier(right.typeName)) {
        return undefined;
    }

    return left.isMixed || right.isMixed || left.found && right.found &&
        !isSameRslClass(left.found, right.found)
        ? { typeName: right.typeName, isMixed: true }
        : { typeName: right.typeName, found: right.found || left.found };
}

/** Дальше цепочку `S = S.Next()` не раскручиваем: стек не бесконечен. */
const MAXIMUM_CHAIN = 200;

function byOffset<T extends IRslAssignedPlace>(items: T[]): T[] {
    return items.sort((left, right) => left.offset - right.offset);
}

type IRslSplitValues = Pick<IRslAssignedValues, "others" | "same">;

/**
 * Присваивание, из которого можно вывести тип переменной.
 *
 * Ни тип, ни класс получателя здесь не вычисляются: и то и другое требует
 * разрешения имён В ПОЗИЦИИ ВЫЗОВА, а индекс строится один раз на модуль.
 * Раньше тип прямого вызова считался при построении индекса — глобальным
 * поиском по всему workspace, без области видимости и без позиции, — и
 * `x = Get()` получал тип чужого класса Get из произвольного файла проекта.
 */
interface IConstructorAssignment extends IRslAssignedPlace {
    /** NULL, число, строка или `a + b`: членов у такого значения нет. */
    isPlain?: boolean;
    /** Имя в правой части: конструктор класса или процедура. */
    callee?: string;
    /**
     * Голое имя в правой части: `MessageText = TStringList;`.
     *
     * Отличается от callee тем, что типом считается только класс. Пропустить
     * такое имя через getCallableResultType нельзя: у `callback = SomeMacro`
     * переменная получила бы тип результата процедуры, хотя присвоена сама
     * процедура, а не то, что она возвращает.
     */
    bareClass?: string;
    /**
     * Цепочка обращений: `rs = cmd.Execute()`, `env = Make().Environment()`.
     *
     * Тип здесь нельзя посчитать на этапе разбора токенов: сначала нужно
     * выяснить класс получателя, а это уже разрешение имён. Поэтому
     * запоминаются звенья, а тип берётся при выводе (см. inferAssignedType).
     * Пустая — начало цепочки осталось на другой строке.
     */
    chain?: readonly IRslAccessSegment[];
}

/**
 * Ключ присваивания.
 *
 * Объявленная переменная адресуется своим symbolId — то есть областью, в
 * которой объявлена. Переменная без объявления symbolId не имеет, и ключом
 * становится область самого присваивания плюс имя.
 *
 * Раньше ключом было одно имя на весь модуль, и тип «протекал» между
 * одноимёнными переменными разных Macro, методов и классов: `doc = TBFile(...)`
 * в одной процедуре задавал тип `doc` во всех остальных. Именно поэтому ключ
 * теперь всегда содержит область.
 */
function declaredAssignmentKey(symbol: RslSymbol): string {
    return `sym:${symbol.id}`;
}

function implicitAssignmentKey(scope: RslSymbol, name: string): string {
    return `scope:${scope.id}/${normalizeIdentifier(name)}`;
}

/**
 * Тип переменной по присваиваниям, которые доходят до места вопроса.
 */
export class RslAssignmentInference extends RslResolverPart {
    private constructorAssignmentsByModule = new WeakMap<
        IIndexedModule,
        Map<string, IConstructorAssignment[]>
    >();

    /** Тип присваивания: его спрашивает каждое обращение к переменной ниже. */
    private assignedTypes: RslAnswers<IRslAssignedType> = new WeakMap();

    /**
     * Ответ valuesAt без места вопроса: он один на все обращения к
     * переменной, которым вывели один тип.
     */
    private splitValues: RslAnswers<IRslSplitValues> = new WeakMap();

    /** Что переменной дают чужие макросы: ответ один на весь макрос. */
    private outerTypes: RslAnswers<IRslAssignedType | undefined> = new WeakMap();

    /** Места `имя =` по имени: собираются по первому вопросу. */
    private writesByModule = new WeakMap<
        IIndexedModule, ReadonlyMap<string, readonly number[]>
    >();

    /** Присваивания, тип которых сейчас вычисляется: защита от цикла. */
    private memberTypeGuard = new Set<IConstructorAssignment>();

    /** Модули, индекс присваиваний которых строится сейчас. */
    private assignmentIndexInProgress = new WeakSet<IIndexedModule>();

    /**
     * Поддерживает распространённый RSL-шаблон:
     *     Var command;
     *     command = RsdCommand(...);
     *     command.Execute();
     *
     * Индекс присваиваний строится один раз на immutable module model, поэтому
     * Semantic Tokens не сканирует весь Macro заново для каждого вызова.
     *
     * Тип берётся из ближайшего ПРЕДШЕСТВУЮЩЕГО присваивания той же
     * переменной — не одноимённой. Объявленная переменная адресуется своим
     * symbolId, переменная без объявления — областью присваивания и именем; для
     * неявной переменной области просматриваются от текущей к модулю, поэтому
     * `doc = TBFile(...)` на уровне модуля продолжает давать тип внутри Macro, а
     * присваивание в соседнем Macro — нет.
     */
    inferAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        receiverName: string,
        offset: number,
        declaredSymbol?: RslSymbol
    ): IRslAssignedType {
        for (const assignments of this.assignmentsOf(
            module, tree, receiverName, offset, declaredSymbol
        )) {
            const assigned = this.assignedTypeAt(
                module, tree, assignments, offset, declaredSymbol
            );

            if (assigned.typeName) {
                return assigned;
            }
        }

        return UNKNOWN_TYPE;
    }

    /** Присваивания имени — от внутренней области к внешней. */
    private assignmentsOf(
        module: IIndexedModule,
        tree: RslSymbol,
        name: string,
        offset: number,
        declaredSymbol?: RslSymbol
    ): IConstructorAssignment[][] {
        const index = this.getConstructorAssignments(module);
        /*
         * От внутренней области к модулю: одноимённая переменная соседнего
         * Macro в эту цепочку не попадает никогда.
         */
        const keys = declaredSymbol
            ? [declaredAssignmentKey(declaredSymbol)]
            : getScopeChain(tree, offset).reverse()
                .map(scope => implicitAssignmentKey(scope, name));

        return keys.map(key => index.get(key) || [])
            .filter(item => item.length > 0);
    }

    /**
     * Все присваивания, которые спорят с выведенным типом. Дойдут ли они до
     * этого места, решает analysis/objectTypeCertainty: ему видны вызовы.
     */
    valuesAt(
        module: IIndexedModule,
        tree: RslSymbol,
        name: string,
        offset: number,
        symbol?: RslSymbol
    ): IRslAssignedValues {
        const place = rslPlaceAt(module, offset);
        const known = this.assignmentsOf(module, tree, name, offset, symbol);
        const assignments = known.find(item => this.assignedTypeAt(
            module, tree, item, offset, symbol
        ).typeName) || known[0] || [];
        const own = this.reachingType(module, tree, assignments, offset);
        const typeName = normalizeIdentifier(this.assignedTypeAt(
            module, tree, assignments, offset, symbol
        ).typeName);

        const owner = symbol && !symbol.isPrivate && rslPlaceAt(
            module, symbol.selectionRange.start
        ).owner;

        return {
            place,
            ofClass: owner && owner.kind === "ClassDeclaration"
                ? owner.name : undefined,
            from: own.isFinal && own.typeName ? own.from : undefined,
            ...this.splitByType(module, tree, assignments, typeName, symbol)
        };
    }

    /**
     * То же для переменной и поля из другого файла: пишут в них и там, где они
     * объявлены, и здесь — просто по имени или через объект.
     */
    sharedValuesAt(
        module: IIndexedModule,
        offset: number,
        home: IIndexedModule,
        symbol: RslSymbol
    ): IRslAssignedValues {
        const { symbolTree, uri } = module;
        const typeName = normalizeIdentifier(this.parts.variables
            .declarationTypeName(home.uri, home.symbolTree, symbol));
        const shared = this.remembered(
            this.splitValues, symbol, uri + " " + typeName, module, () => {
                const there = this.assignmentsOf(home, home.symbolTree,
                    symbol.name, symbol.selectionRange.start, symbol).flat();
                const outside = this.computeSplit(
                    home, home.symbolTree, there, typeName, symbol, home.uri);
                const here = this.computeSplit(
                    module, symbolTree, [], typeName, symbol, home.uri);

                return {
                    others: [...outside.others, ...here.others],
                    same: here.same
                };
            }
        );

        if (isAfterDot(module.syntax.tokens,
            lowerBoundTokenIndex(module.syntax.tokens, offset))) {
            return { place: rslPlaceAt(module, offset), ...shared };
        }

        const own = this.valuesAt(module, symbolTree, symbol.name, offset);

        return {
            ...own,
            ...this.remembered(this.splitValues, own.others, shared, module, () => {
                /* Присваивание по имени уже учтено в own — со своим типом. */
                const known = new Set([...own.others, ...own.same]
                    .map(item => item.offset));
                const isNew = (item: IRslAssignedValue): boolean =>
                    item.uri !== uri || !known.has(item.offset);

                return {
                    others: byOffset(
                        [...own.others, ...shared.others.filter(isNew)]),
                    same: byOffset([...own.same, ...shared.same.filter(isNew)])
                };
            })
        };
    }

    private splitByType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        typeName: string,
        symbol?: RslSymbol
    ): IRslSplitValues {
        /* Дерево набираемого текста новее модели: ответ по нему не общий. */
        const key = tree !== module.symbolTree ? undefined
            : assignments.length > 0 ? assignments : symbol;

        return this.remembered(
            this.splitValues, key, typeName, module,
            () => this.computeSplit(module, tree, assignments, typeName, symbol)
        );
    }

    private computeSplit(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        typeName: string,
        symbol?: RslSymbol,
        homeUri = module.uri
    ): IRslSplitValues {
        const typed = byOffset([
            ...assignments,
            ...symbol ? this.throughObject(
                module, tree, symbol, homeUri, assignments
            ) : []
        ].filter(({ isPlain }) => !isPlain).map(item => ({
            offset: item.offset,
            place: item.place,
            uri: module.uri,
            typeName: this.assignedTypeOf(module, tree, item).typeName
        })));
        const isSame = (item: { typeName: string }): boolean =>
            normalizeIdentifier(item.typeName) === typeName;

        return {
            others: typed.filter(item => !isSame(item)),
            same: typed.filter(isSame)
        };
    }

    /**
     * Ответ живёт до правки того, от чего зависит. Запоминается, только если
     * расчёт не упёрся в защиту от цикла: такой ответ верен лишь для того,
     * кто этот расчёт начал.
     */
    private remembered<T>(
        answers: RslAnswers<T>,
        key: object | undefined,
        question: unknown,
        { uri }: IIndexedModule,
        compute: () => T
    ): T {
        if (!key) {
            return compute();
        }

        const stamp = this.state.hotStamp(uri);
        const returnInference = this.parts.returns.returnInferenceEnabled;
        const byQuestion = answers.get(key);
        const known = byQuestion?.get(question);

        if (
            known && known.returnInference === returnInference &&
            sameRslHotStamp(known.stamp, stamp)
        ) {
            return known.answer;
        }

        const guardHits = this.parts.guardHits;
        const answer = compute();

        if (guardHits === this.parts.guardHits) {
            const kept = byQuestion || new Map();

            answers.set(key, kept);
            kept.set(question, { stamp, returnInference, answer });
        }

        return answer;
    }

    /**
     * Поле меняют и так: `doc.Sums = …`, `With (doc) Sums = …`.
     *
     * Спрашивают об этом только перед сообщением об ошибке и при F2, поэтому
     * заранее такие места не собираются.
     */
    private throughObject(
        module: IIndexedModule,
        tree: RslSymbol,
        symbol: RslSymbol,
        homeUri: string,
        known: readonly IConstructorAssignment[]
    ): IConstructorAssignment[] {
        const tokens = this.parts.getTokens(module);
        const name = normalizeIdentifier(symbol.name);
        const seen = new Set(known.map(({ offset }) => offset));
        const result: IConstructorAssignment[] = [];

        for (const at of this.writesOf(module).get(name) || []) {
            const { start } = tokens[at];

            if (seen.has(start)) {
                continue;
            }

            const field = this.parts.tokens.resolveAt(module.uri, tree, start);
            const item = readAssignment(module, tokens, at);

            /*
             * Чьё это поле, неизвестно — судим по значению: число или
             * неизвестный вызов о нашем поле ничего не говорит.
             */
            if (field
                ? field.uri === homeUri && field.symbol.id === symbol.id
                : isAfterDot(tokens, at) &&
                    this.assignedTypeOf(module, tree, item).typeName !== "") {
                result.push(item);
            }
        }

        return result;
    }

    private writesOf(
        module: IIndexedModule
    ): ReadonlyMap<string, readonly number[]> {
        const known = this.writesByModule.get(module);

        if (known) {
            return known;
        }

        const tokens = this.parts.getTokens(module);
        const result = new Map<string, number[]>();

        for (let at = 0; at + 3 < tokens.length; at++) {
            if (tokens[at].kind === "identifier" &&
                isSymbolToken(tokens[at + 1], "=")) {
                const name = normalizeIdentifier(tokens[at].value);
                const places = result.get(name);

                if (places) {
                    places.push(at);
                } else {
                    result.set(name, [at]);
                }
            }
        }

        this.writesByModule.set(module, result);

        return result;
    }

    /**
     * Тип, который к этому месту дают присваивания.
     *
     * Свой макрос выполняется по порядку: ближайшее присваивание выше
     * закрывает все прежние. Остальные макросы вызывают неизвестно когда,
     * поэтому важно не где они написаны, а что присваивают: типы обязаны
     * совпасть.
     */
    private assignedTypeAt(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        offset: number,
        symbol?: RslSymbol
    ): IRslAssignedType {
        const own = this.reachingType(module, tree, assignments, offset);

        if (own.isFinal) {
            return own;
        }

        const { owner, inClass } = rslPlaceAt(module, offset);
        const outer = this.remembered(
            this.outerTypes,
            tree === module.symbolTree ? assignments : undefined,
            owner, module,
            () => this.outerType(
                module, tree, assignments, owner, inClass, symbol
            )
        );

        if (outer?.typeName && own.typeName) {
            return sharedType(own, outer) || UNKNOWN_TYPE;
        }

        return !outer ? UNKNOWN_TYPE : outer.typeName ? outer : own;
    }

    /** Тип из других макросов; undefined — они расходятся. */
    private outerType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        owner: IRslSyntaxNode,
        inClass?: IRslSyntaxNode,
        symbol?: RslSymbol
    ): IRslAssignedType | undefined {
        const others = assignments.filter(({ place }) => place.owner !== owner);
        /*
         * Полю тип даёт свой класс, а если он молчит — ближайший предок:
         * соседний наследник кладёт в `Sums` свой объект, а не наш.
         */
        const isField = symbol !== undefined && rslPlaceAt(
            module, symbol.selectionRange.start
        ).owner.kind === "ClassDeclaration";
        const nearest = isField ? rslOwnClassLine(module, inClass)
            .map(level => others.filter(({ place, isPlain }) =>
                place.inClass === level && !isPlain))
            .find(level => level.length > 0) : undefined;

        return this.commonType(module, tree, nearest || others);
    }

    /** Один тип на все присваивания объектов; undefined — типы разные. */
    private commonType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[]
    ): IRslAssignedType | undefined {
        let result = UNKNOWN_TYPE;

        for (const assignment of assignments) {
            if (assignment.isPlain) {
                continue;
            }

            const assigned = this.assignedTypeOf(module, tree, assignment);
            const shared = result.typeName
                ? sharedType(result, assigned) : assigned;

            if (!shared?.typeName) {
                return undefined;
            }

            result = shared;
        }

        return result;
    }

    /**
     * Тип, к которому приводят ВСЕ пути своего макроса до этой точки.
     *
     * Обход идёт назад от ближайшего присваивания. Присваивание вне ветки —
     * или в той, где стоит сам вопрос, — выполняется гарантированно, и на нём
     * поиск заканчивается. Условное добавляется в число возможных, и обход
     * продолжается: последним могло выполниться и оно, и что-то до него.
     * Другая ветка того же IF сюда не доходит вовсе.
     *
     * Расхождение возможных типов означает, что тип неизвестен: подставить один
     * из них — значит предложить члены класса, которого в этой ветке нет.
     *
     * Единственное условное присваивание без альтернативы даёт свой тип: путь
     * либо прошёл через него, либо переменная не инициализирована вовсе, а у
     * неинициализированной членов всё равно нет.
     */
    private reachingType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        offset: number
    ): IRslAssignedType & { isFinal: boolean; from: number } {
        const { owner } = rslPlaceAt(module, offset);
        let result = UNKNOWN_TYPE;

        for (
            let index = upperBoundAssignmentOffset(assignments, offset) - 1;
            index >= 0;
            index--
        ) {
            const assignment = assignments[index];
            const { place } = assignment;

            if (
                /* У `x = NULL` членов нет: раз их зовут, там было другое. */
                assignment.isPlain ||
                place.owner !== owner || isRslOtherBranch(place, offset) ||
                /* В `FD = Doc(FD.Kind)` справа ещё прежнее значение FD. */
                isInsideAssignedValue(
                    module.syntax.tokens, assignment.offset, offset
                )
            ) {
                continue;
            }

            const assigned = this.assignedTypeOf(module, tree, assignment);
            const shared = result.typeName
                ? sharedType(result, assigned) : assigned;

            /*
             * Тип этой ветки неизвестен — значит неизвестен и общий: именно она
             * могла выполниться последней.
             */
            if (!shared?.typeName) {
                return { ...UNKNOWN_TYPE, isFinal: true, from: 0 };
            }

            result = shared;

            if (!place.isBranch ||
                place.start <= offset && offset <= place.end) {
                return { ...result, isFinal: true, from: assignment.offset };
            }
        }

        return { ...result, isFinal: false, from: -1 };
    }

    private assignedTypeOf(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): IRslAssignedType {
        /* Дерево набираемого текста новее модели: ответ по нему не общий. */
        return this.remembered(
            this.assignedTypes,
            tree === module.symbolTree ? assignment : undefined,
            "", module,
            () => this.computeAssignedType(module, tree, assignment)
        );
    }

    private computeAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): IRslAssignedType {
        const { bareClass, callee, chain, offset } = assignment;
        const { members, returns, variables } = this.parts;

        if (chain) {
            return this.memberResultType(module, tree, assignment);
        }

        if (bareClass) {
            return { typeName: variables
                .bareClassName(module.uri, tree, bareClass, offset) };
        }

        if (!callee) {
            return UNKNOWN_TYPE;
        }

        const typeName = returns
            .getCallableResultType(module.uri, tree, callee, offset);
        const found = members.typeOfChain(
            module.uri, tree, [{ call: true, name: callee, start: offset }]
        )?.found;

        return {
            typeName,
            found: found && normalizeIdentifier(found.symbol.name) ===
                normalizeIdentifier(typeName) ? found : undefined
        };
    }

    /**
     * Тип результата вызова метода получателя: `rs = cmd.Execute()`.
     *
     * Класс получателя ищется на позиции самого присваивания, а не запроса:
     * дальше по тексту переменной могли присвоить что-то другое.
     *
     * Защита от зацикливания обязательна: у кода вида `a = a.Next()` разрешение
     * получателя привело бы обратно к этому же присваиванию.
     */
    private memberResultType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): IRslAssignedType {
        const { chain } = assignment;

        if (!chain?.length) {
            return UNKNOWN_TYPE;
        }

        if (this.memberTypeGuard.has(assignment) ||
            this.memberTypeGuard.size >= MAXIMUM_CHAIN) {
            this.parts.guardHits++;
            return UNKNOWN_TYPE;
        }

        this.memberTypeGuard.add(assignment);
        try {
            return this.parts.members
                .typeOfChain(module.uri, tree, chain) || UNKNOWN_TYPE;
        } finally {
            this.memberTypeGuard.delete(assignment);
        }
    }

    private getConstructorAssignments(
        module: IIndexedModule
    ): ReadonlyMap<string, IConstructorAssignment[]> {
        const cached = this.constructorAssignmentsByModule.get(module);
        if (cached) {
            return cached;
        }

        /*
         * Защита от повторного входа.
         *
         * Построение индекса разрешает имена целей присваивания, а разрешение
         * имени в принципе способно дойти до вывода типа — то есть обратно
         * сюда. Сегодня такого пути нет, но обнаружился бы он переполнением
         * стека, а не понятной ошибкой. Незавершённый индекс отвечает «нет
         * присваиваний»: тип просто останется невыведенным.
         */
        if (this.assignmentIndexInProgress.has(module)) {
            this.parts.guardHits++;
            return EMPTY_ASSIGNMENTS;
        }
        this.assignmentIndexInProgress.add(module);

        const result = new Map<string, IConstructorAssignment[]>();
        const tokens = this.parts.getTokens(module);
        const tree = module.symbolTree;

        for (let index = 0; index + 3 < tokens.length; index++) {
            const target = tokens[index];
            const equals = tokens[index + 1];

            if (
                target.kind !== "identifier" ||
                equals.kind !== "symbol" || equals.raw !== "="
            ) {
                continue;
            }

            /*
             * Слева от точки стоит получатель, а не цель присваивания — кроме
             * одного случая: `this.field = ...` присваивает полю текущего
             * класса, то есть ровно тому же символу, что и `field = ...`.
             * Раньше такое присваивание отбрасывалось целиком, и тип поля,
             * заданный через this, не выводился вовсе.
             */
            if (isAfterDot(tokens, index) && !isThisAccess(tokens, index)) {
                continue;
            }

            const key = this.assignmentKeyAt(module.uri, tree, target);
            const values = result.get(key) || [];
            values.push(readAssignment(module, tokens, index));
            result.set(key, values);
        }

        this.assignmentIndexInProgress.delete(module);
        this.constructorAssignmentsByModule.set(module, result);
        return result;
    }

    /**
     * Ключ, под которым запоминается присваивание.
     *
     * Если имя цели разрешается в объявление, ключом становится это объявление:
     * тогда присваивание внутри Macro корректно относится к переменной модуля,
     * а не создаёт вторую запись. Если объявления нет — ключом становится
     * область самого присваивания.
     */
    private assignmentKeyAt(
        uri: string,
        tree: RslSymbol,
        target: IRslToken
    ): string {
        const declared = this.parts.names.resolveName(
            uri,
            tree,
            target.value,
            target.start
        );

        if (
            declared?.uri === uri &&
            isAssignableObject(declared.symbol)
        ) {
            return declaredAssignmentKey(declared.symbol);
        }

        const chain = getScopeChain(tree, target.start);
        return implicitAssignmentKey(
            chain[chain.length - 1] || tree,
            target.value
        );
    }
}

const PLAIN_WORDS: ReadonlySet<string> = new Set(["null", "true", "false"]);

/** Стоит ли перед `.имя` именно this: `this.field`. */
function isThisAccess(tokens: readonly IRslToken[], index: number): boolean {
    const receiver = tokens[index - 2];
    return receiver?.kind === "identifier" &&
        normalizeIdentifier(receiver.value) === "this" &&
        !isAfterDot(tokens, index - 2);
}

/** Пустой индекс присваиваний: общий на всех, изменять его никто не должен. */
const EMPTY_ASSIGNMENTS: ReadonlyMap<string, IConstructorAssignment[]> =
    new Map<string, IConstructorAssignment[]>();

/** Что присваивает `имя = значение`; index — номер имени. */
function readAssignment(
    module: IIndexedModule, tokens: IRslToken[], index: number
): IConstructorAssignment {
    const callee = tokens[index + 2];
    const next = tokens[index + 3];
    const assignment: IConstructorAssignment = {
        offset: tokens[index].start,
        place: rslPlaceAt(module, tokens[index].start)
    };
    const isName = callee.kind === "identifier" &&
        !PLAIN_WORDS.has(normalizeIdentifier(callee.value));
    const chain = isName ? readRslAccessChain(
        tokens, rslChainEnd(tokens, index + 2)
    ) : [];

    if (!isName) {
        /* `(…)` и `@x` могут оказаться и объектом. */
        assignment.isPlain = callee.kind !== "symbol";
    } else if (chain.length > 1 || chain[0]?.from !== index + 2) {
        /*
         * Обращение к члену: `rs = cmd.Execute()`. Тип результата у
         * метода известен каталогу, но чтобы его взять, нужно сначала
         * знать класс получателя — это делается при выводе, не здесь.
         */
        assignment.chain = chain[0]?.from === index + 2 ? chain : [];
    } else if (next.kind === "symbol" && next.raw === "(") {
        /*
         * Прямой вызов: конструктор класса или процедура. Какой именно —
         * решается при выводе типа, разрешением имени callee в позиции
         * самого вызова.
         */
        assignment.callee = callee.value;
    } else if (endsStatement(next)) {
        /*
         * Голое имя: `MessageText = TStringList;`. Классом оно окажется
         * или нет — решается при выводе типа; здесь запоминается только
         * то, что справа стоит одно имя и больше ничего.
         */
        assignment.bareClass = callee.value;
    } else {
        /* `a + b`: объекты не складывают. `a = b = …` — неизвестно. */
        assignment.isPlain = next.raw !== "=";
    }

    return assignment;
}

function upperBoundAssignmentOffset(
    assignments: readonly IConstructorAssignment[],
    offset: number
): number {
    let left = 0;
    let right = assignments.length;

    while (left < right) {
        const middle = (left + right) >>> 1;

        if (assignments[middle].offset <= offset) {
            left = middle + 1;
        } else {
            right = middle;
        }
    }

    return left;
}
