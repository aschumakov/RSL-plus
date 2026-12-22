import { type IRslHotStamp, sameRslHotStamp } from "../analysis/semanticState";
import { type IRslToken, isAfterDot, normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import { getConditionalRanges, innermostRange } from "./conditionalRanges";
import { RslResolverPart } from "./resolverPart";
import { getScopeChain, isAssignableObject } from "./scopeLookup";
import { endsStatement, isInsideAssignedValue } from "./tokenLookup";

/**
 * Присваивание, из которого можно вывести тип переменной.
 *
 * Ни тип, ни класс получателя здесь не вычисляются: и то и другое требует
 * разрешения имён В ПОЗИЦИИ ВЫЗОВА, а индекс строится один раз на модуль.
 * Раньше тип прямого вызова считался при построении индекса — глобальным
 * поиском по всему workspace, без области видимости и без позиции, — и
 * `x = Get()` получал тип чужого класса Get из произвольного файла проекта.
 */
interface IConstructorAssignment {
    /** Позиция имени цели присваивания. */
    offset: number;
    /**
     * Условный блок, внутри которого стоит присваивание.
     *
     * Пусто — присваивание выполняется всегда. Иначе оно могло не выполниться, и
     * за пределами этого блока считать его тип действующим нельзя: у кода
     *
     *     If (c) x = A(); Else x = B(); End;
     *
     * последнее по тексту присваивание — B, но тип на выходе из IF зависит от
     * ветки. Ранее выбиралось просто последнее, и подсказка уверенно предлагала
     * члены B.
     */
    guard?: { start: number; end: number };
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
     * Вызов метода получателя: `rs = cmd.Execute()`.
     *
     * Тип здесь нельзя посчитать на этапе разбора токенов: сначала нужно
     * выяснить класс получателя, а это уже разрешение имён. Поэтому имена
     * запоминаются, а тип берётся при выводе (см. inferAssignedType).
     */
    member?: {
        receiver: string;
        method: string;
        /**
         * Остальные звенья цепочки по порядку.
         *
         * `env = This.Connection().Environment()` — это два звена, и
         * тип у переменной от второго. Раньше запоминалось только
         * первое, остаток строки отбрасывался, и env получала тип
         * Connection: обращения к членам окружения оказывались
         * несуществующими.
         */
        rest?: readonly string[];
    };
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

    /**
     * Тип присваивания: его спрашивает каждое обращение к переменной ниже.
     *
     * Запоминается, только если расчёт не упёрся в защиту от цикла: такой
     * ответ верен лишь для того, кто этот расчёт начал.
     */
    private assignedTypes = new WeakMap<IConstructorAssignment, {
        stamp: IRslHotStamp;
        returnInference: boolean;
        typeName: string;
    }>();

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
    ): string {
        const index = this.getConstructorAssignments(module);
        const keys: string[] = [];

        if (declaredSymbol) {
            keys.push(declaredAssignmentKey(declaredSymbol));
        } else {
            /*
             * От внутренней области к модулю: одноимённая переменная соседнего
             * Macro в эту цепочку не попадает никогда.
             */
            const chain = getScopeChain(tree, offset);
            for (let position = chain.length - 1; position >= 0; position--) {
                keys.push(implicitAssignmentKey(chain[position], receiverName));
            }
        }

        for (const key of keys) {
            const assignments = index.get(key);

            if (!assignments || assignments.length === 0) {
                continue;
            }

            let last = upperBoundAssignmentOffset(assignments, offset) - 1;

            /* В `FD = Doc(FD.Kind)` справа ещё прежнее значение FD. */
            if (
                last >= 0 &&
                isInsideAssignedValue(
                    module.syntax.tokens,
                    assignments[last].offset,
                    offset
                )
            ) {
                last--;
            }

            const typeName = this.reachingAssignedType(
                module,
                tree,
                assignments,
                last,
                offset
            );

            if (typeName) {
                return typeName;
            }
        }

        return "";
    }

    /**
     * Тип, к которому приводят ВСЕ пути исполнения до этой точки.
     *
     * Обход идёт назад от ближайшего присваивания. Присваивание вне условного
     * блока — или внутри того, который содержит саму точку запроса, — выполняется
     * гарантированно, и на нём поиск заканчивается. Условное добавляется в число
     * возможных, и обход продолжается: последним могло выполниться и оно, и
     * что-то до него.
     *
     * Расхождение возможных типов означает, что тип неизвестен: подставить один
     * из них — значит предложить члены класса, которого в этой ветке нет.
     * Объединение общих членов было бы точнее, но требует хранить несколько типов
     * сразу; пока честнее не отвечать.
     *
     * Единственное условное присваивание без альтернативы даёт свой тип: путь
     * либо прошёл через него, либо переменная не инициализирована вовсе, а у
     * неинициализированной членов всё равно нет.
     */
    private reachingAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignments: readonly IConstructorAssignment[],
        from: number,
        offset: number
    ): string {
        let result = "";

        for (let index = from; index >= 0; index--) {
            const assignment = assignments[index];
            const typeName = this.assignedTypeOf(module, tree, assignment);

            /*
             * Тип этой ветки неизвестен — значит неизвестен и общий: именно она
             * могла выполниться последней.
             */
            if (!typeName) {
                return "";
            }

            if (
                result &&
                normalizeIdentifier(result) !== normalizeIdentifier(typeName)
            ) {
                return "";
            }
            result = typeName;

            const definite = !assignment.guard ||
                (assignment.guard.start <= offset &&
                    offset <= assignment.guard.end);

            if (definite) {
                return result;
            }
        }

        return result;
    }

    private assignedTypeOf(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): string {
        /* Дерево набираемого текста новее модели: ответ по нему не общий. */
        if (tree !== module.symbolTree) {
            return this.computeAssignedType(module, tree, assignment);
        }

        const stamp = this.state.hotStamp(module.uri);
        const returnInference = this.parts.returns.returnInferenceEnabled;
        const known = this.assignedTypes.get(assignment);

        if (
            known && known.returnInference === returnInference &&
            sameRslHotStamp(known.stamp, stamp)
        ) {
            return known.typeName;
        }

        const guardHits = this.parts.guardHits;
        const typeName = this.computeAssignedType(module, tree, assignment);

        if (guardHits === this.parts.guardHits) {
            this.assignedTypes.set(assignment, {
                stamp,
                returnInference,
                typeName
            });
        }

        return typeName;
    }

    private computeAssignedType(
        module: IIndexedModule,
        tree: RslSymbol,
        assignment: IConstructorAssignment
    ): string {
        if (assignment.member) {
            return this.memberResultType(module, tree, assignment);
        }

        if (assignment.bareClass) {
            return this.parts.variables.bareClassName(
                module.uri,
                tree,
                assignment.bareClass,
                assignment.offset
            );
        }

        return assignment.callee
            ? this.parts.returns.getCallableResultType(
                module.uri,
                tree,
                assignment.callee,
                assignment.offset
            )
            : "";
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
    ): string {
        const member = assignment.member;

        if (!member) {
            return "";
        }

        if (this.memberTypeGuard.has(assignment)) {
            this.parts.guardHits++;
            return "";
        }

        this.memberTypeGuard.add(assignment);
        try {
            const receiverClass = this.parts.members.resolveReceiverClass(
                module.uri,
                tree,
                assignment.offset,
                { value: member.receiver } as IRslToken
            );

            if (!receiverClass) {
                return "";
            }

            let current = receiverClass;
            let typeName = "";

            for (const name of [member.method, ...(member.rest || [])]) {
                const resolved: IIndexedSymbol | undefined =
                    this.parts.hierarchy.resolveMemberInHierarchy(
                        module.uri,
                        tree,
                        assignment.offset,
                        current,
                        name
                    );

                typeName = resolved ? this.parts.returns.resultTypeOf(resolved) : "";

                if (!typeName || normalizeIdentifier(typeName) === "variant") {
                    return "";
                }

                /* Следующее звено ищется в классе этого типа. */
                const next = this.parts.classes.findClassSymbol(module.uri, tree, typeName);

                if (!next) {
                    /* Класса нет — но сам тип известен и годится итогом. */
                    return typeName;
                }

                current = next;
            }

            return typeName;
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
        const conditionals = getConditionalRanges(module);

        for (let index = 0; index + 3 < tokens.length; index++) {
            const target = tokens[index];
            const equals = tokens[index + 1];
            const callee = tokens[index + 2];
            const next = tokens[index + 3];

            if (
                target.kind !== "identifier" ||
                equals.kind !== "symbol" || equals.raw !== "=" ||
                callee.kind !== "identifier"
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

            let assignment: IConstructorAssignment | undefined;

            if (next.kind === "symbol" && next.raw === "(") {
                /*
                 * Прямой вызов: конструктор класса или процедура. Какой именно —
                 * решается при выводе типа, разрешением имени callee в позиции
                 * самого вызова.
                 */
                assignment = {
                    offset: target.start,
                    callee: callee.value
                };
            } else if (
                next.kind === "symbol" && next.raw === "." &&
                tokens[index + 4]?.kind === "identifier"
            ) {
                /*
                 * Вызов метода: `rs = cmd.Execute()`. Тип результата у метода
                 * известен каталогу, но чтобы его взять, нужно сначала знать
                 * класс получателя — это делается при выводе, не здесь.
                 */
                assignment = {
                    offset: target.start,
                    member: {
                        receiver: callee.value,
                        method: tokens[index + 4].value,
                        rest: chainRest(tokens, index + 5)
                    }
                };
            } else if (endsStatement(next)) {
                /*
                 * Голое имя: `MessageText = TStringList;`. Классом оно окажется
                 * или нет — решается при выводе типа; здесь запоминается только
                 * то, что справа стоит одно имя и больше ничего.
                 */
                assignment = {
                    offset: target.start,
                    bareClass: callee.value
                };
            }

            if (!assignment) {
                continue;
            }

            assignment.guard = innermostRange(conditionals, target.start);

            const key = this.assignmentKeyAt(module.uri, tree, target);
            const values = result.get(key) || [];
            values.push(assignment);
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

/**
 * Звенья цепочки после первого вызова: `.Environment()`, `.Command`.
 *
 * Просмотр начинается со скобки первого вызова и идёт до конца
 * инструкции. Скобки пропускаются вместе с содержимым: аргумент вызова
 * сам бывает цепочкой, и его звенья к нашей не относятся.
 */
function chainRest(
    tokens: readonly IRslToken[],
    openIndex: number
): string[] {
    const rest: string[] = [];
    let depth = 0;

    for (let at = openIndex; at < tokens.length; at++) {
        const token = tokens[at];

        if (token.kind !== "symbol") {
            continue;
        }

        if (token.raw === "(") {
            depth++;
            continue;
        }

        if (token.raw === ")") {
            depth--;

            if (depth < 0) {
                /* Закрылась чужая скобка: цепочка кончилась. */
                break;
            }

            continue;
        }

        if (depth > 0) {
            continue;
        }

        if (token.raw === ".") {
            const name = tokens[at + 1];

            if (!name || name.kind !== "identifier") {
                break;
            }

            rest.push(name.value);
            at++;
            continue;
        }

        /* Что угодно ещё на нулевой глубине заканчивает цепочку. */
        break;
    }

    return rest;
}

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
