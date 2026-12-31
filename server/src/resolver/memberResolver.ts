import { CompletionItemKind } from "vscode-languageserver";

import {
    readRslAccessChain,
    type RslAccessStep
} from "../analysis/accessChain";
import { isRslType } from "../language/rslLanguageReference";
import {
    type IRslToken,
    normalizeIdentifier,
    tokenAtOffset
} from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedSymbol } from "../workspaceIndex";
import type { IRslAssignedType } from "./assignmentInference";
import { RSL_BUILTIN_URI } from "./resolvedSymbol";
import { RslResolverPart } from "./resolverPart";
import {
    getScopeChain,
    innermostClass,
    isAssignableObject,
    isCallableSymbol
} from "./scopeLookup";
import { findTokenIndex, upperBoundByStart } from "./tokenLookup";

/** Тип значения; found — его класс, если это класс и он известен. */
export interface IRslValueType {
    typeName: string;
    found?: IIndexedSymbol;
}

/**
 * Член после точки: класс получателя и сам член.
 */
export class RslMemberResolver extends RslResolverPart {
    /**
     * Разрешает имя метода, переданное строкой в R2M(object, "Method").
     * Обычный resolveAt здесь неприменим: строковый token не является NAME,
     * но тип receiver определяется тем же способом, что для object.Method().
     */
    resolveMemberReference(
        uri: string,
        tree: RslSymbol,
        /** Место в последнем слове получателя: у `box.Get()` — скобка. */
        receiverOffset: number,
        memberName: string
    ): IIndexedSymbol | undefined {
        const module = this.index.getModule(uri);
        const tokens = module && this.parts.getTokens(module);
        const receiver = tokens &&
            tokenAtOffset(tokens, receiverOffset, true);

        return receiver && this.resolveMember(
            uri, tree, tokens, findTokenIndex(tokens, receiver) + 1, memberName
        );
    }

    /** Член того, что стоит слева от точки. */
    resolveMember(
        uri: string,
        tree: RslSymbol,
        tokens: readonly IRslToken[],
        /** Номер точки: слева от неё — получатель. */
        dot: number,
        memberName: string
    ): IIndexedSymbol | undefined {
        const chain = readRslAccessChain(tokens, dot);

        if (chain.length === 0) {
            return undefined;
        }

        const receiver = this.typeOfChain(uri, tree, chain)?.found;

        return receiver && this.parts.hierarchy.resolveMemberInHierarchy(
            uri,
            tree,
            tokens[dot - 1].start,
            receiver,
            memberName
        );
    }

    /**
     * Тип цепочки обращений: `doc`, `Make()`, `box.Get().item`.
     *
     * Один на всех, кому нужен объект слева от точки: переход, F2, поиск
     * ссылок, подсказка, R2M. undefined — тип неизвестен.
     */
    typeOfChain(
        uri: string,
        tree: RslSymbol,
        chain: readonly RslAccessStep[]
    ): IRslValueType | undefined {
        const [first, ...rest] = chain;
        let current = first.call
            ? this.typeOfCall(uri, tree, first)
            : this.typeOfName(uri, tree, first.start, first.name);

        for (const segment of rest) {
            current = current?.found &&
                this.typeOfMember(uri, tree, current.found, segment);
        }

        return current;
    }

    /** Тип звена после объекта этого класса: `item` или `Get()`. */
    typeOfMember(
        uri: string,
        tree: RslSymbol,
        owner: IIndexedSymbol,
        { call, name, start }: RslAccessStep
    ): IRslValueType | undefined {
        const member = this.parts.hierarchy
            .resolveMemberInHierarchy(uri, tree, start, owner, name);

        /* `d.items(0)` — элемент массива, а не сам items. */
        return member && !(
            call && member.uri !== RSL_BUILTIN_URI &&
            isAssignableObject(member.symbol)
        ) ? this.typeOfValue(uri, tree, member, start) : undefined;
    }

    private typeOfCall(
        uri: string,
        tree: RslSymbol,
        { name, start }: RslAccessStep
    ): IRslValueType | undefined {
        const called = this.parts.names.resolveName(
            uri, tree, name, start, isCallableSymbol
        );

        if (called) {
            return this.typeOfValue(uri, tree, called, start);
        }

        /* Процедура прикладного модуля или класс, который ещё не загружен. */
        const typeName = this.parts.returns
            .getCallableResultType(uri, tree, name, start);
        const found = this.parts.classes.findClassSymbol(uri, tree, typeName);

        return found || isRslType(typeName) ? { typeName, found } : undefined;
    }

    /** Тип того, что даёт имя: класс — сам себя, процедура — результат. */
    private typeOfValue(
        uri: string,
        tree: RslSymbol,
        value: IIndexedSymbol,
        offset: number
    ): IRslValueType | undefined {
        if (value.symbol.kind === CompletionItemKind.Class) {
            return { typeName: value.symbol.name, found: value };
        }

        const { variables, returns } = this.parts;
        const home = isAssignableObject(value.symbol)
            ? this.index.getModule(value.uri) : undefined;

        if (!home) {
            const found = returns.returnedClassOf(value);

            return found ? { typeName: found.symbol.name, found }
                : this.typeNamed(uri, tree, returns.resultTypeOf(value), value);
        }

        if (value.uri !== uri) {
            return this.typeNamed(uri, tree, variables.declarationTypeName(
                home.uri, home.symbolTree, value.symbol
            ), value);
        }

        if (variables.declaredTypeOf(home, value.symbol, value.symbol)) {
            return this.typeNamed(uri, tree, variables
                .effectiveTypeName(uri, tree, value.symbol, offset), value);
        }

        /* Полю этого файла тип мог дать и `this.field = Doc();`. */
        const assigned = this.parts.assignments.inferAssignedType(
            home, tree, value.symbol.name, offset, value.symbol
        );

        return this.parts.classes
            .isResolvableTypeName(uri, tree, assigned.typeName)
            ? this.typeAssigned(uri, tree, assigned, value)
            : this.typeNamed(uri, tree, value.symbol.typeName, value);
    }

    /** То же, но тип дало присваивание: чей это класс, оно знает само. */
    private typeAssigned(
        uri: string,
        tree: RslSymbol,
        { found, isMixed, typeName }: IRslAssignedType,
        declared?: IIndexedSymbol
    ): IRslValueType | undefined {
        return isMixed
            ? { typeName }
            : found
                ? { typeName: found.symbol.name, found: this.index.live(found) }
                : this.typeNamed(uri, tree, typeName, declared);
    }

    private typeNamed(
        uri: string,
        tree: RslSymbol,
        typeName: string,
        /** Где тип написан; нет — выведен в самом файле. */
        declared?: IIndexedSymbol
    ): IRslValueType | undefined {
        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return undefined;
        }

        const found = declared
            ? this.classNamed(uri, tree, typeName, declared)
            : this.parts.classes.findClassSymbol(uri, tree, typeName);

        return { typeName: found?.symbol.name || typeName, found };
    }

    /**
     * Класс по имени типа, написанному у этого объявления.
     *
     * Имя видно оттуда, где оно написано: синглтон отдаёт объект
     * Private-класса своего модуля, а у вызывающего файла класс с тем же
     * именем бывает свой.
     */
    private classNamed(
        uri: string,
        tree: RslSymbol,
        typeName: string,
        declared: IIndexedSymbol
    ): IIndexedSymbol | undefined {
        const { classes } = this.parts;
        const home = declared.uri === uri
            ? undefined : this.index.getModule(declared.uri);

        return home && classes.findClassSymbol(
            home.uri, home.symbolTree, typeName
        ) || classes.findClassSymbol(uri, tree, typeName);
    }

    private typeOfName(
        uri: string,
        tree: RslSymbol,
        offset: number,
        name: string
    ): IRslValueType | undefined {
        if (normalizeIdentifier(name) === "this") {
            const currentClass = innermostClass(
                getScopeChain(tree, offset)
            );

            return currentClass && {
                typeName: currentClass.name,
                found: {
                    uri, symbolId: currentClass.id, symbol: currentClass
                }
            };
        }

        /*
         * Получатель разрешается обычными правилами видимости, включая
         * унаследованные члены класса: `Payment.Sum` внутри метода производного
         * класса — это свойство базового, а не неизвестное имя.
         *
         * Сначала — только то, чему присваивают значение. Слева от точки стоит
         * объект, а RSL не различает регистр: без этого фильтра `ledger.Balance`
         * при наличии класса Ledger разрешался бы в сам класс, и тип получателя
         * терялся.
         */
        const receiverSymbol = this.parts.names.resolveName(
            uri,
            tree,
            name,
            offset,
            isAssignableObject
        );
        const receiverObject = receiverSymbol?.uri === uri
            ? receiverSymbol.symbol
            : undefined;
        const module = this.index.getModule(uri);

        /*
         * Отсутствие объявления не повод сдаваться: в RSL переменная возникает
         * и просто от присваивания. Код вида
         *
         *     rs = ExecSQLselect (sql, ..., true);
         *     while (rs.movenext ())
         *
         * не содержит Var, поэтому rs нет в дереве символов — а тип у него
         * тем не менее известен из присваивания.
         */
        if (!receiverSymbol && !module) {
            return undefined;
        }

        /*
         * Кандидаты в порядке убывания доверия.
         *
         * Явно объявленный тип идёт ПЕРВЫМ: по руководству декларация типа —
         * это приведение, и присваивание её не меняет. `Var sql: String` держит
         * строку, чем бы её потом ни присваивали.
         *
         * Присваивание задаёт тип только там, где декларации нет. Руководство:
         * «Любая переменная без декларации типа эквивалентна декларации с
         * использованием ключевого слова Variant. В этом случае переменная может
         * содержать значение любого типа». Поэтому variant — что явный, что
         * подразумеваемый — уступает присваиванию, а всё остальное нет.
         *
         * Вывод из текста работает только по объявлениям ЭТОГО документа:
         * позиции символа чужого модуля к нашему token stream отношения не
         * имеют. Символ из Import или каталога уже несёт готовый тип.
         */
        const typeName = this.parts.variables.declaredTypeOf(
            module,
            receiverSymbol?.symbol,
            receiverObject
        );

        /*
         * Декларации нет — значит Variant, и тип задаёт присваивание.
         *
         * Перебора вариантов здесь быть не должно: если переменная объявлена как
         * String, членов у неё нет, и «не нашли класс String — посмотрим
         * присваивание» вернуло бы состав типа, к которому приведения не было.
         */
        if (!typeName && module && (!receiverSymbol || receiverObject)) {
            const assigned = this.parts.assignments.inferAssignedType(
                module,
                tree,
                name,
                offset,
                receiverObject
            );

            if (assigned.typeName) {
                return this.typeAssigned(uri, tree, assigned, receiverSymbol);
            }
        }

        /*
         * Получатель мог оказаться не переменной, а процедурой, которую
         * зовут без скобок: `Config.Value`. Тогда годится обычное
         * разрешение без фильтра.
         */
        if (!typeName && !receiverSymbol) {
            const called = this.parts.names
                .resolveName(uri, tree, name, offset);

            /* Класс без скобок объекта не даёт: это чьё-то `doc` без Var. */
            return called && called.symbol.kind !== CompletionItemKind.Class
                ? this.typeOfValue(uri, tree, called, offset)
                : undefined;
        }

        return this.typeNamed(uri, tree, typeName, receiverSymbol);
    }

    getDotIndexBeforeOffset(
        tokens: IRslToken[],
        offset: number
    ): number {
        let candidateIndex = upperBoundByStart(tokens, offset) - 1;

        if (candidateIndex < 0) {
            return -1;
        }

        const candidate = tokens[candidateIndex];

        if (candidate.kind === "symbol" && candidate.raw === ".") {
            return candidateIndex;
        }

        if (candidate.kind === "identifier" && candidateIndex > 0) {
            const previous = tokens[candidateIndex - 1];

            if (previous.kind === "symbol" && previous.raw === ".") {
                return candidateIndex - 1;
            }
        }

        return -1;
    }
}
