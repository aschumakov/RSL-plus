import { type IRslToken, normalizeIdentifier, tokenAtOffset } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedSymbol } from "../workspaceIndex";
import { RslResolverPart } from "./resolverPart";
import {
    getScopeChain,
    innermostClass,
    isAssignableObject
} from "./scopeLookup";
import { upperBoundByStart } from "./tokenLookup";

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
        receiverOffset: number,
        memberName: string
    ): IIndexedSymbol | undefined {
        const module = this.index.getModule(uri);
        if (!module) {
            return undefined;
        }

        const receiver = tokenAtOffset(
            this.parts.getTokens(module),
            receiverOffset,
            true
        );
        if (!receiver || receiver.kind !== "identifier") {
            return undefined;
        }

        return this.resolveMember(
            uri,
            tree,
            receiverOffset,
            receiver,
            memberName
        );
    }

    resolveMember(
        uri: string,
        tree: RslSymbol,
        offset: number,
        receiver: IRslToken,
        memberName: string
    ): IIndexedSymbol | undefined {
        const receiverClass = this.resolveReceiverClass(
            uri,
            tree,
            offset,
            receiver
        );

        if (!receiverClass) {
            return undefined;
        }

        return this.parts.hierarchy.resolveMemberInHierarchy(
            uri,
            tree,
            offset,
            receiverClass,
            memberName
        );
    }

    resolveReceiverClass(
        uri: string,
        tree: RslSymbol,
        offset: number,
        receiver: IRslToken
    ): IIndexedSymbol | undefined {
        const receiverName = normalizeIdentifier(receiver.value);

        if (receiverName === "this") {
            const currentClass = innermostClass(
                getScopeChain(tree, offset)
            );

            return currentClass
                ? { uri, symbolId: currentClass.id, symbol: currentClass }
                : undefined;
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
            receiver.value,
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
        let typeName = this.parts.variables.declaredTypeOf(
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
            typeName = this.parts.assignments.inferAssignedType(
                module,
                tree,
                receiver.value,
                offset,
                receiverObject
            );
        }

        /*
         * Получатель мог оказаться не переменной, а вызовом или членом чужого
         * модуля с объявленным типом: `Config().Value`, свойство импортированного
         * класса. Тогда годится обычное разрешение без фильтра.
         */
        if (!typeName && !receiverSymbol) {
            const anySymbol = this.parts.names.resolveName(
                uri,
                tree,
                receiver.value,
                offset
            );

            typeName = anySymbol
                ? normalizeIdentifier(this.parts.returns.resultTypeOf(anySymbol))
                : "";

            /*
             * Тип результата назван в файле процедуры, и класс бывает виден
             * только там: синглтон отдаёт объект Private-класса своего
             * модуля. Из вызывающего файла такое имя не находится, а сам
             * объект и его члены доступны.
             */
            const home = anySymbol && anySymbol.uri !== uri &&
                typeName && normalizeIdentifier(typeName) !== "variant" &&
                !this.parts.classes.findClassSymbol(uri, tree, typeName)
                ? this.index.getModule(anySymbol.uri)
                : undefined;

            if (home && anySymbol) {
                const returned = anySymbol.symbol.returnClass;

                return this.parts.classes.findClassSymbol(
                    home.uri,
                    home.symbolTree,
                    typeName
                ) || (
                    returned && normalizeIdentifier(returned.name) ===
                        normalizeIdentifier(typeName)
                        ? {
                            uri: home.uri,
                            symbolId: returned.id,
                            symbol: returned
                        }
                        : undefined
                );
            }
        }

        if (!typeName || normalizeIdentifier(typeName) === "variant") {
            return undefined;
        }

        return this.parts.classes.findClassSymbol(uri, tree, typeName);
    }

    getReceiverToken(
        tokens: IRslToken[],
        tokenIndex: number
    ): IRslToken | undefined {
        if (tokenIndex < 2) {
            return undefined;
        }

        const dot = tokens[tokenIndex - 1];
        const receiver = tokens[tokenIndex - 2];

        return dot.kind === "symbol" &&
            dot.raw === "." &&
            receiver.kind === "identifier"
                ? receiver
                : undefined;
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

    getPreviousIdentifier(
        tokens: IRslToken[],
        tokenIndex: number
    ): IRslToken | undefined {
        if (tokenIndex <= 0) {
            return undefined;
        }

        const previous = tokens[tokenIndex - 1];
        return previous.kind === "identifier"
            ? previous
            : undefined;
    }
}
