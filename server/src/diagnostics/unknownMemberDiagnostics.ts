import { CompletionItemKind } from "vscode-languageserver";

import {
    countRslOwnClasses,
    rslEnclosingClassKey
} from "../analysis/ownClasses";
import { splitRslDottedName } from "../analysis/declarationPath";
import { readRslAccessChain } from "../analysis/accessChain";
import type { IRslClassMember } from "../analysis/fastClassChain";
import { RslClassTree } from "../analysis/imports/classTree";
import { RslImporterNames } from "../analysis/imports/importerNames";
import { RslObjectDoubts } from "../analysis/objectTypeCertainty";
import { sameUri } from "../core/identity/uriKey";
import {
    type IRslToken,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import { isRslVariableSymbol } from "./nameCheckScopes";
import { RSL_BUILTIN_URI, type RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule, IIndexedSymbol } from "../workspaceIndex";
import {
    findRslMemberSetMember,
    getRslMemberSet,
    isProvenRslMemberSet,
    type IRslMemberSet,
    type IRslMemberSetOptions
} from "../analysis/memberSet";

/**
 * Проверка состава класса: поля и метода, которого у него нет.
 *
 * Утверждать «такого члена нет» можно далеко не всегда. У прикладных классов
 * состав известен из документации, а она неполна; у переменной типа Variant
 * состав вообще определяется во время исполнения. Поэтому проверка требует
 * доказательств и отказывается работать без них:
 *
 * 1. Тип получателя известен — объявлен или выведен моделью.
 * 2. Состав класса доказуем: см. isProvenRslMemberSet. Это значит, что вся
 *    цепочка наследования разрешена и у каждого её уровня состав известен
 *    целиком — у класса файла и встроенного он таков по построению, у
 *    прикладного только там, где полнота заявлена в каталоге.
 *
 * Ни того, ни другого проверка не выясняет сама: и тип, и состав она
 * спрашивает у того же слоя, что отвечает подсказке, переходу и Hover.
 * Иначе получается худшее из возможного — подсказка показывает член,
 * которого, по мнению проверки, не существует.
 *
 * Если хоть одно условие не выполнено, проверка молчит — «не нашли» и «нет» это
 * разные утверждения, и вторым пугать пользователя нельзя.
 */
export interface IRslMemberFinding {
    name: string;
    className: string;
    /** Член есть, но это метод, а ему присваивают значение. */
    assignsMethod: boolean;
    /** Видны ли все наследники: у класса из поставки они могут быть там же. */
    isCertain: boolean;
    start: number;
    end: number;
    line: number;
    character: number;
}

export interface IRslMemberCheckerOptions {
    module: IIndexedModule;
    resolver: RslScopeResolver;
    /** Позиция запроса нужна для правил видимости приватных членов. */
    imports: readonly string[];
    /**
     * Заявлена ли полнота состава у класса прикладного модуля.
     *
     * Без этого отсутствие члена у класса из справки ничего не доказывает:
     * часть модулей описана прозой, и состав там заведомо неполон.
     */
    platformMembersComplete?(moduleKey: string): boolean;
    /** Файл библиотеки, а не проекта: нужен для источника класса. */
    isLibraryUri?(uri: string): boolean;
    /**
     * Тип получателя цепочки — общим разбором.
     *
     * Простой получатель проверка типизирует сама, а вот
     * `command.Execute()` перед точкой ей не по силам: там нужен
     * разбор звеньев. Спрашивается он у того же слоя, что отвечает
     * подсказке и Hover, — своего разбора цепочек здесь нет.
     */
    receiverTypeAt?(memberOffset: number): string;
}

export interface IRslMemberChecker {
    /** Проверяет имя, стоящее сразу за точкой. */
    check(
        tokens: readonly IRslToken[],
        index: number,
        receiver: IRslToken
    ): IRslMemberFinding | undefined;
}

export function createRslMemberChecker(
    options: IRslMemberCheckerOptions
): IRslMemberChecker {
    const { module, resolver } = options;
    /*
     * Состав класса считается один раз на файл: имён после точки много.
     *
     * Но один раз на класс И место обращения, а не просто на класс.
     * Приватный член базы виден внутри наследника и не виден снаружи,
     * поэтому состав у одного и того же имени в двух местах файла разный.
     * Пока ключом было одно имя, первое встреченное обращение отвечало за
     * оба, и `a.Secret` внутри наследника разрешал такое же `b.Secret`
     * снаружи — или наоборот, смотря что в файле выше.
     *
     * Местом служит объемлющий класс, а не само смещение: все обращения
     * внутри одного класса делят набор, и лишнего расчёта на каждое
     * `obj.member` не появляется.
     */
    const setByClass = new Map<string, IRslMemberSet>();
    /*
     * Тип имени, уже разобранного этим проходом.
     *
     * Ключ — начало имени, и следующему звену цепочки этого довольно:
     * его получатель — ровно это имя. Пустая строка значит «тип
     * неизвестен» и запоминается тоже: это ответ, а не его отсутствие.
     */
    const typeByStart = new Map<number, string>();
    /*
     * Глобальный каталог наследников нужен только для ОТРИЦАТЕЛЬНОГО вывода.
     *
     * Не включаем его в обычный MemberSet: implementationsOf() — глобальный
     * вопрос, и задавать его на каждое obj.member означало бы вернуть
     * дорогой cold path. Здесь он вызывается только когда проверка уже
     * собирается сказать «члена нет».
     */
    const projectDerivedByClass = new Map<string, boolean>();
    /* Нужны только перед сообщением: в обычном файле не создаются вовсе. */
    let doubts: RslObjectDoubts | undefined;

    let tree: RslClassTree | undefined;
    const classTree = (): RslClassTree => tree ??= new RslClassTree(
        resolver.workspaceIndex,
        new RslImporterNames(
            resolver.workspaceIndex, resolver.platformModuleCatalog
        )
    );

    const hasProjectDerived = (set: IRslMemberSet): boolean => {
        const level = set.levels[0];

        if (!level) {
            return false;
        }

        /*
         * Для своего класса URI — текущий файл. Для внешнего — файл
         * объявления. У builtin/platform URI нет; если в проекте вообще есть
         * наследник класса с таким именем, отрицательный вывод безопаснее
         * подавить.
         */
        const targetUri = level.kind === "own"
            ? module.uri
            : level.value.moduleUri;
        const key = normalizeIdentifier(set.className) + "\u0000" +
            (targetUri || "");

        if (projectDerivedByClass.has(key)) {
            return projectDerivedByClass.get(key) === true;
        }

        const catalog = resolver.workspaceIndex.catalog;
        const derived = catalog.implementationsOf(set.className).some(symbol => {
            if (!targetUri) {
                return true;
            }

            /*
             * Если база разрешилась, она должна вести именно в проверяемый
             * класс. undefined трактуем консервативно: каталог ещё не доказал,
             * что это ДРУГОЙ одноимённый класс.
             */
            const { found } = classTree().baseOf(symbol);

            return found === undefined || sameUri(found.uri, targetUri);
        });

        /*
         * Каталог знает файлы проекта, а наследник бывает и в библиотеке:
         * SPFirst и его SPFirstDoc лежат в одном модуле поставки. Такие
         * модули видны через Import — смотрим и в них.
         */
        const known = derived || resolver.workspaceIndex
            .getImportedModules(module.uri)
            .some(imported => imported.symbolTree.children.some(symbol =>
                symbol.kind === CompletionItemKind.Class &&
                symbol.baseClassNames.some(base =>
                    normalizeIdentifier(base) ===
                        normalizeIdentifier(set.className))));

        projectDerivedByClass.set(key, known);

        return known;
    };

    const derivedDeclares = (
        className: string,
        memberName: string
    ): boolean => {
        const catalog = resolver.workspaceIndex.catalog;
        const owners = new Set(catalog.findByName(memberName)
            .filter(symbol => symbol.container)
            .map(symbol => splitRslDottedName(symbol.container).name));
        const seen = new Set<string>();
        const queue = owners.size > 0 ? [className] : [];

        while (queue.length > 0) {
            for (const { name } of catalog.implementationsOf(queue.pop()!)) {
                const derived = normalizeIdentifier(name);

                if (owners.has(derived)) {
                    return true;
                }

                if (!seen.has(derived)) {
                    seen.add(derived);
                    queue.push(derived);
                }
            }
        }

        return false;
    };

    const chainOptions = (offset: number): IRslMemberSetOptions => ({
        resolver,
        uri: module.uri,
        imports: options.imports,
        offset,
        platformMembersComplete: options.platformMembersComplete,
        isLibraryUri: options.isLibraryUri,
        /*
         * Класс своего файла — по модели: индекса версии у диагностик нет,
         * а findFastClass отвечает только про внешние классы.
         */
        /*
         * Одноимённые классы в одном файле: о каком из них речь, неизвестно.
         * Состав такого имени недоказуем, и проверка обязана молчать.
         */
        classAmbiguous: className =>
            countRslOwnClasses(module, className) > 1,

        ownClass: className => {
            const found = resolver.resolveTypeName(
                module.uri,
                module.symbolTree,
                className
            );

            return found && found.uri === module.uri
                ? { symbol: found.symbol, moduleUri: module.uri }
                : undefined;
        }
    });

    const setOf = (className: string, offset: number): IRslMemberSet => {
        const key = normalizeIdentifier(className) + "\u0000" +
            rslEnclosingClassKey(module, offset);
        const known = setByClass.get(key);

        if (known) {
            return known;
        }

        const built = getRslMemberSet(className, chainOptions(offset));

        setByClass.set(key, built);

        return built;
    };

    /**
     * Тип получателя: из памяти прохода, из имени или из цепочки.
     *
     * Порядок именно такой. Память сильнее всего: там лежит тип,
     * посчитанный на предыдущем звене этой же цепочки. Дальше
     * различаются два случая, и путать их нельзя: обычное имя
     * типизируется разрешением имени, а звено после точки — только
     * общим разбором цепочки. Разрешение имени ответило бы про
     * постороннее объявление: `b` в `a.b.c` — член, а не имя области.
     */
    const receiverType = (
        tokens: readonly IRslToken[],
        index: number,
        receiver: IRslToken
    ): string => {
        const known = typeByStart.get(receiver.start);

        if (known !== undefined) {
            return known;
        }

        /*
         * Общий слой спрашивается только у НАСТОЯЩЕЙ цепочки: конец
         * вызова или звено после точки. Спрашивать его у каждого
         * нетипизированного имени значило бы платить разбором цепочки
         * за каждое обращение через точку — а их на большом файле
         * тысячи, и почти все с получателем типа Variant.
         */
        if (isChainReceiver(tokens, index, receiver)) {
            return options.receiverTypeAt?.(tokens[index].start) || "";
        }

        return receiver.kind === "identifier"
            ? receiverTypeName(module, resolver, receiver)
            : "";
    };

    return {
        check(tokens, index, before) {
            const token = tokens[index];
            const receiver = withoutBrackets(tokens, index, before);
            /* Цепочка продолжается: за именем сразу ещё одна точка. */
            const continues = isSymbolToken(tokens[index + 1], ".");
            const typeName = receiverType(tokens, index, receiver);

            if (!typeName || normalizeIdentifier(typeName) === "variant") {
                if (continues) {
                    /* Дальше по цепочке тип не появится: помним и это. */
                    typeByStart.set(token.start, "");
                }

                return undefined;
            }

            const set = setOf(typeName, receiver.start);
            const proven = isProvenRslMemberSet(set);

            /*
             * Ни жаловаться, ни запоминать: состав недоказуем, и
             * следующего звена нет. Это самый частый случай на большом
             * файле, и поиск члена здесь был бы работой впустую.
             *
             * Недоказуемость — это не «член есть», а «сказать нечего»:
             * цепочка наследования известна не до конца, класс пришёл из
             * неполной документации или разрешается неоднозначно.
             */
            if (!proven && !continues) {
                return undefined;
            }

            const member = findRslMemberSetMember(
                set,
                token.value,
                chainOptions(receiver.start)
            );

            if (continues) {
                /*
                 * Тип найденного члена — это тип следующего получателя.
                 * Запоминается он независимо от полноты состава: полнота
                 * решает, можно ли ЖАЛОВАТЬСЯ, а тип члена известен и у
                 * неполного класса.
                 */
                typeByStart.set(token.start, member?.typeName || "");
            }

            /* `o.M = 5` проверено запуском: «присвоение методу объекта». */
            const assignsMethod = !!member &&
                isSymbolToken(tokens[index + 1], "=") &&
                isDeclaredMethod(member);

            if (!proven || member && !assignsMethod) {
                return undefined;
            }

            /*
             * Наследник делает отсутствие члена недоказуемым только там,
             * где тип ПРЯМО объявлен у переменной/параметра. Такой параметр
             * базового типа действительно может получить любой производный
             * объект, и его дополнительный член будет допустим во время
             * исполнения.
             *
             * Но если тип получателя выведен из присваивания результата
             * вызова (`value = Factory(): SomeClass`), именно возвращаемый тип
             * является контрактом, по которому работают Completion/Hover.
             * Подавлять для него любой unknown-member только из-за наличия
             * наследников означало бы снова расходиться с подсказкой и не
             * ловить обычные опечатки.
             */
            if (hasExplicitReceiverType(module, resolver, receiver) &&
                hasProjectDerived(set)) {
                return undefined;
            }

            /*
             * Член есть у наследника, или файл сам выясняет настоящий класс:
             * `if (genClassName(r) == "CADD")` и дальше `r.owner`. На
             * опечатку это не похоже.
             */
            if (derivedDeclares(set.className, token.value) ||
                asksRealClass(tokens, receiver)) {
                return undefined;
            }

            /*
             * Другой метод кладёт в то же поле другой объект: `Sums` из
             * inc_orders.mac наследник заполняет своим классом.
             */
            doubts ||= new RslObjectDoubts(module, resolver);

            const chain = readRslAccessChain(tokens, index - 1);

            if (
                !doubts.of(chain).isCertain ||
                !isSetOf(set, resolver.typeOfChain(
                    module.uri, module.symbolTree, chain
                )?.found, module)
            ) {
                return undefined;
            }

            /*
             * Тип, выведенный по return процедуры, пока служит подсказке,
             * переходу и описанию, но не предупреждению: ошибка вывода
             * дала бы здесь ложную жалобу. Если без вывода тип получателя
             * другой или неизвестен — молчим. Жалоб мало, поэтому второй
             * расчёт делается только перед ней, а не на каждом звене.
             */
            if (resolver.returnInferenceEnabled) {
                const plain = resolver.withoutReturnInference(() =>
                    isChainReceiver(tokens, index, receiver) ||
                        typeByStart.has(receiver.start)
                        ? options.receiverTypeAt?.(token.start) ?? typeName
                        : receiver.kind === "identifier"
                            ? receiverTypeName(module, resolver, receiver)
                            : ""
                );

                if (normalizeIdentifier(plain) !== normalizeIdentifier(typeName)) {
                    return undefined;
                }
            }

            return {
                name: token.value,
                className: typeName,
                assignsMethod,
                isCertain: !set.levels.some(level =>
                    level.kind !== "own" && !!level.value.moduleUri &&
                    resolver.workspaceIndex.isLibraryFile(level.value.moduleUri)),
                start: token.start,
                end: token.end,
                line: token.line,
                character: token.character
            };
        }
    };
}

/**
 * Тот ли это класс. Состав найден по имени, а процедура другого файла отдаёт
 * и объект закрытого класса, у которого через Import виден открытый тёзка.
 */
function isSetOf(
    { levels: [level] }: IRslMemberSet,
    found: IIndexedSymbol | undefined,
    module: IIndexedModule
): boolean {
    return !found || !level || sameUri(found.uri, level.kind === "own"
        ? module.uri : level.value.moduleUri || RSL_BUILTIN_URI);
}

/** Метод класса из .mac: у платформенных справка путает метод и свойство. */
function isDeclaredMethod(member: IRslClassMember): boolean {
    return !!member.moduleUri && (
        member.symbol?.kind === CompletionItemKind.Method ||
        member.symbol?.kind === CompletionItemKind.Function
    );
}

/** `(S).Go()` — то же, что `S.Go()`: получатель — само имя. */
function withoutBrackets(
    tokens: readonly IRslToken[], index: number, receiver: IRslToken
): IRslToken {
    const [only, ...rest] = isSymbolToken(receiver, ")")
        ? readRslAccessChain(tokens, index - 1) : [];

    return only && !only.call && rest.length === 0
        ? tokens[lowerBoundTokenIndex(tokens, only.start)] : receiver;
}

/** Есть ли в файле `genClassName(получатель)`. */
function asksRealClass(
    tokens: readonly IRslToken[],
    receiver: IRslToken
): boolean {
    const name = normalizeIdentifier(receiver.value);

    return tokens.some((token, at) =>
        token.kind === "identifier" &&
        normalizeIdentifier(token.value) === "genclassname" &&
        isSymbolToken(tokens[at + 1], "(") &&
        normalizeIdentifier(tokens[at + 2]?.value || "") === name);
}

/** Тип получателя: объявленный или выведенный моделью. */
function receiverTypeName(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    receiver: IRslToken
): string {
    /*
     * Используем тот же действующий тип, что и семантический слой.
     *
     * В RSL переменная может появиться без Var:
     *
     *     rs = GetRecordset();
     *     rs.MoveNext();
     *
     * resolveAt() для такого rs ничего не возвращает — отдельного символа
     * объявления нет. Но effectiveTypeNameAt() умеет взять тип результата
     * вызова из ближайшего достижимого присваивания. Поэтому проверка состава
     * не должна требовать явного объявления переменной.
     *
     * Это общее правило для любой видимой функции или макропроцедуры
     * с известным возвращаемым типом.
     */
    const typeName = resolver.effectiveTypeNameAt(
        module.uri,
        module.symbolTree,
        receiver.start
    );

    /*
     * Variant — это «тип неизвестен», а не тип: состав такого объекта
     * определяется во время исполнения.
     */
    return !typeName || normalizeIdentifier(typeName) === "variant"
        ? ""
        : typeName;
}


/**
 * Есть ли у получателя явно объявленный конкретный тип.
 *
 * Variant (в том числе неявный) сюда не относится: его текущий тип выводится
 * из присваивания и потому должен проверяться как фактически известный тип.
 */
function hasExplicitReceiverType(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    receiver: IRslToken
): boolean {
    if (receiver.kind !== "identifier") {
        return false;
    }

    const resolved = resolver.resolveAt(
        module.uri,
        module.symbolTree,
        receiver.start
    );

    /* Переменная бывает объявлена и в подключённом модуле. */
    return !!resolved &&
        isRslVariableSymbol(resolved.symbol) &&
        !resolved.symbol.isTypeVariant &&
        !!resolved.symbol.typeName &&
        normalizeIdentifier(resolved.symbol.typeName) !== "variant";
}

/**
 * Похож ли получатель на цепочку, а не на простое имя.
 *
 * Два вида: конец вызова — `cmd.Execute().` — и звено после точки —
 * `obj.Child.`. Признак чисто синтаксический и стоит два сравнения:
 * решать это разбором цепочки было бы дороже самого вопроса.
 */
function isChainReceiver(
    tokens: readonly IRslToken[],
    memberIndex: number,
    receiver: IRslToken
): boolean {
    if (receiver.kind === "symbol" && receiver.raw === ")") {
        return true;
    }

    /* Ищем точку перед самим получателем: значит он тоже член. */
    for (let at = memberIndex - 1; at >= 0; at--) {
        const token = tokens[at];

        if (token === receiver) {
            const before = tokens[at - 1];

            return before !== undefined &&
                before.kind === "symbol" &&
                before.raw === ".";
        }
    }

    return false;
}
