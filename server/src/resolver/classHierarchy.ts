import { normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedSymbol } from "../workspaceIndex";
import { RSL_BUILTIN_URI } from "./resolvedSymbol";
import { RslResolverPart } from "./resolverPart";
import {
    getChildrenByName,
    getScopeChain,
    innermostClass
} from "./scopeLookup";

/**
 * Базы класса и поиск члена по ним.
 */
export class RslClassHierarchy extends RslResolverPart {
    /**
     * Предки класса: ключи всех его баз по цепочке.
     *
     * Считаются один раз на символ класса. Спрашивает их проверка
     * доступа к приватному члену, а её зовут на каждый член каждого
     * уровня иерархии — вести цепочку заново каждый раз значит
     * пройти её столько раз, сколько в классе членов.
     */
    private ancestorsByClass = new WeakMap<RslSymbol, ReadonlySet<string>>();

    /**
     * Член, унаследованный текущим классом.
     *
     * Собственные члены сюда не попадают: их уже нашла область видимости. Здесь
     * обходятся только базовые классы, поэтому обращение `Amount = 1` внутри
     * метода производного класса разрешается в свойство базового.
     */
    resolveInheritedMember(
        uri: string,
        tree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol,
        memberName: string
    ): IIndexedSymbol | undefined {
        return this.resolveMemberInHierarchy(
            uri,
            tree,
            offset,
            classSymbol,
            memberName,
            false
        );
    }

    /**
     * Первая объявленная база.
     *
     * Нужна там, где речь об одном классе: инициализатор `InitBase`
     * называет именно его.
     */
    firstBaseClass(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol
    ): IIndexedSymbol | undefined {
        return this.resolveBaseClasses(
            requestUri,
            requestTree,
            classSymbol
        )[0];
    }

    private resolveBaseClasses(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol
    ): IIndexedSymbol[] {
        /*
         * Баз бывает несколько: описания поставки объявляют класс
         * наследником двух сразу — TRsbActiveVisualComponent наследует
         * TRsbVisualComponent и TRsbEventSource.
         */
        return classSymbol.symbol.baseClassNames
            .map(name => this.resolveOneBaseClass(
                requestUri,
                requestTree,
                classSymbol,
                name
            ))
            .filter((item): item is IIndexedSymbol => item !== undefined);
    }

    /**
     * Базовый класс, разрешённый относительно модуля объявления.
     *
     * Имя базового класса ищется в том модуле, где объявлен текущий класс, а
     * не обязательно в исходном документе: Import у них разные. Для класса
     * стандартной библиотеки модуля нет, и имя разрешается от документа
     * запроса — оттуда поиск всё равно доходит до каталога встроенных классов.
     *
     * У класса прикладного модуля владелец известен, и база ищется ТОЛЬКО в нём
     * и в объявленных зависимостях этого модуля. Раньше здесь начинался общий
     * поиск от документа запроса, а он доходил до workspace: база `RsbPayment`
     * класса `RsbBBPayment` могла разрешиться в произвольный одноимённый класс
     * проекта — и подставить его состав членов.
     */
    private resolveOneBaseClass(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol,
        baseClassName: string
    ): IIndexedSymbol | undefined {
        if (!baseClassName) {
            return undefined;
        }

        if (classSymbol.platformModule) {
            const base = this.platformModules?.findBaseClass(
                classSymbol.platformModule,
                baseClassName
            );

            if (base) {
                return {
                    uri: RSL_BUILTIN_URI,
                    symbolId: base.symbol.id,
                    symbol: base.symbol,
                    platformModule: base.moduleKey
                };
            }

            /*
             * Стандартная библиотека — единственный допустимый выход за пределы
             * модуля и его зависимостей: она видна без Import. Так цепочка
             * TAcqDocument -> TPersistVarRecord -> TVarRecord доходит до
             * стандартного TVarRecord, описанного полностью.
             */
            const standard = this.builtins.findClass(baseClassName);

            return standard
                ? {
                    uri: RSL_BUILTIN_URI,
                    symbolId: standard.id,
                    symbol: standard
                }
                : undefined;
        }

        const classModule = classSymbol.uri === RSL_BUILTIN_URI
            ? undefined
            : this.index.getModule(classSymbol.uri);

        return classModule
            ? this.parts.classes.findClassSymbol(
                classSymbol.uri,
                classModule.symbolTree,
                baseClassName
            )
            : this.parts.classes.findClassSymbol(requestUri, requestTree, baseClassName);
    }

    /**
     * Члены класса вместе с унаследованными — для Ctrl+Space после точки.
     *
     * Разрешение одного члена цепочку наследования обходит (см.
     * resolveMemberInHierarchy), а список для автодополнения раньше брал
     * только собственных детей класса. Из-за этого переход по унаследованному
     * свойству работал, но в подсказке его не было — то есть найти его можно
     * было только зная, что оно существует.
     */
    collectMembersInHierarchy(
        requestUri: string,
        requestTree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol
    ): RslSymbol[] {
        const result: RslSymbol[] = [];
        const taken = new Set<string>();

        for (const current of this.classHierarchy(
            requestUri,
            requestTree,
            classSymbol
        )) {
            const allowPrivate = this.canAccessPrivateMembers(
                requestUri,
                requestTree,
                offset,
                current
            );

            for (const child of current.symbol.children) {
                if (!allowPrivate && child.isPrivate) {
                    continue;
                }

                const key = normalizeIdentifier(child.name);

                /* Член производного класса перекрывает член базового. */
                if (taken.has(key)) {
                    continue;
                }
                taken.add(key);
                result.push(child);
            }
        }

        return result;
    }

    /**
     * Класс и его предки, от ближних к дальним.
     *
     * Обход в ширину — тот же порядок, что у walkRslClassChain: сначала все
     * базы класса, потом их базы. Список членов и поиск одного члена прежде
     * обходили предков по-разному и при двух базах могли назвать разные
     * объявления. Базы следующего уровня разрешаются, только если до них
     * дошло дело: найденный член обход прекращает.
     */
    private *classHierarchy(
        requestUri: string,
        requestTree: RslSymbol,
        classSymbol: IIndexedSymbol
    ): Generator<IIndexedSymbol> {
        const visited = new Set<string>();
        const queue: IIndexedSymbol[] = [classSymbol];

        for (let at = 0; at < queue.length; at++) {
            const current = queue[at];
            const key = `${current.uri}#${current.symbol.id}`;

            /* Ошибочная цепочка по кругу: Class A(B) и Class B(A). */
            if (visited.has(key)) {
                continue;
            }

            visited.add(key);
            yield current;
            queue.push(...this.resolveBaseClasses(
                requestUri,
                requestTree,
                current
            ));
        }
    }

    /** Член класса или ближайшего предка; own = false — только предков. */
    resolveMemberInHierarchy(
        requestUri: string,
        requestTree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol,
        memberName: string,
        own = true
    ): IIndexedSymbol | undefined {
        const normalizedName = normalizeIdentifier(memberName);

        for (const current of this.classHierarchy(
            requestUri,
            requestTree,
            classSymbol
        )) {
            const candidates = own || current !== classSymbol
                ? getChildrenByName(current.symbol).get(normalizedName)
                : undefined;

            if (!candidates) {
                continue;
            }

            const allowPrivate = this.canAccessPrivateMembers(
                requestUri,
                requestTree,
                offset,
                current
            );
            const member = candidates.find(
                child => allowPrivate || !child.isPrivate
            );

            if (member) {
                return {
                    uri: current.uri,
                    symbolId: member.id,
                    symbol: member,
                    /*
                     * Владелец наследуется от класса: без этого база класса,
                     * до которого дошли по цепочке, снова искалась бы вне
                     * модуля.
                     */
                    platformModule: current.platformModule
                };
            }
        }

        return undefined;
    }

    /**
     * Доступен ли приватный член этого класса из точки запроса.
     *
     * Приватным в RSL закрывают состав от чужих, но не от наследников:
     * справка «Структура программы» называет модификатор protected —
     * «private c автоматическим объявлением всех классов наследников
     * друзьями базового класса». Поэтому `private var m_bCol`,
     * объявленный в CAddress, виден и в теле CAddressDiapazon. Пока
     * доступ разрешался одному только своему классу, строгий режим
     * сообщал о таких полях «идентификатор не определён» — на коде,
     * который компилятор принимает.
     */
    private canAccessPrivateMembers(
        uri: string,
        tree: RslSymbol,
        offset: number,
        classSymbol: IIndexedSymbol
    ): boolean {
        const inner = innermostClass(getScopeChain(tree, offset));

        if (!inner) {
            return false;
        }

        if (classSymbol.uri === uri && inner === classSymbol.symbol) {
            return true;
        }

        return this.ancestorClasses(uri, tree, inner).has(
            `${classSymbol.uri}#${classSymbol.symbol.id}`
        );
    }

    /** Ключи всех предков класса — тех, чьим другом он является. */
    private ancestorClasses(
        uri: string,
        tree: RslSymbol,
        classSymbol: RslSymbol
    ): ReadonlySet<string> {
        const cached = this.ancestorsByClass.get(classSymbol);

        if (cached) {
            return cached;
        }

        const keys = new Set<string>();
        const queue: IIndexedSymbol[] = [{
            uri,
            symbolId: classSymbol.id,
            symbol: classSymbol
        }];

        for (let at = 0; at < queue.length; at++) {
            for (const base of this.resolveBaseClasses(
                uri,
                tree,
                queue[at]
            )) {
                const key = `${base.uri}#${base.symbol.id}`;

                /* Тот же ключ — та же ветка: он и от цикла защищает. */
                if (keys.has(key)) {
                    continue;
                }

                keys.add(key);
                queue.push(base);
            }
        }

        this.ancestorsByClass.set(classSymbol, keys);

        return keys;
    }
}
