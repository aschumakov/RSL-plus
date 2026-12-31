/*
 * Что означает имя: вход к резолверу и его кэш.
 *
 * Работу делают части из resolver: области, Import, классы, члены, типы.
 * Спрашивают его на каждом имени файла, поэтому обходить здесь весь файл
 * заново нельзя.
 */

import type { CompletionItem } from "vscode-languageserver";

import type { IRslAccessSegment } from "./analysis/accessChain";
import type { IRslImportContextState } from "./analysis/importContextState";
import type {
    IRslResolvedImportContext
} from "./analysis/resolvedImportContext";
import type {
    IRslSemanticDependencies,
    IRslSemanticStamp,
    RslSemanticState
} from "./analysis/semanticState";
import type { BuiltinCatalog } from "./builtins/builtinSymbol";
import type { PlatformModuleCatalog } from "./builtins/platformModuleCatalog";
import { getDefaults } from "./defaults";
import type { IRslAssignedValues } from "./resolver/assignmentInference";
import type { IRslValueType } from "./resolver/memberResolver";
import type { IResolvedSymbol, IRslFastClass } from "./resolver/resolvedSymbol";
import { RslResolverParts } from "./resolver/resolverParts";
import { ACCEPT_ANY } from "./resolver/scopeLookup";
import type { IRslWithMembers } from "./resolver/withResolver";
import { normalizeReferenceIdentifier, type IRslToken } from "./parsing/lexer";
import type { RslSymbol } from "./symbols/rslSymbol";
import type {
    IIndexedModule,
    IIndexedSymbol,
    WorkspaceIndex
} from "./workspaceIndex";

export {
    RSL_BUILTIN_URI,
    type IResolvedSymbol,
    type IRslExternalClass,
    type IRslFastClass
} from "./resolver/resolvedSymbol";
export { isHiddenFromNestedScope, getScopeChain } from "./resolver/scopeLookup";

/**
 * Разрешает имена с учётом областей видимости RSL.
 *
 * Горячий путь используется semantic tokens для каждого идентификатора,
 * поэтому здесь нельзя заново фильтровать весь token stream или линейно
 * перебирать все объявления scope при каждом вызове.
 */
export class RslScopeResolver {
    private readonly parts: RslResolverParts;

    constructor(
        index: WorkspaceIndex,
        builtins: BuiltinCatalog = getDefaults(),
        platformModules?: PlatformModuleCatalog
    ) {
        this.parts = new RslResolverParts(index, builtins, platformModules);
    }

    /**
     * Индекс проекта, на котором работает резолвер.
     *
     * Нужен слою типов: он обязан смотреть на тот же индекс, иначе ответы
     * разойдутся. Отдаётся только для чтения — менять его снаружи нельзя.
     */
    get workspaceIndex(): WorkspaceIndex {
        return this.parts.index;
    }

    /**
     * Каталог прикладных модулей, если он есть.
     *
     * Нужен проверке «модуль не подключён»: обратный указатель имён лежит в
     * каталоге, а второй его копии заводить незачем.
     */
    get platformModuleCatalog(): PlatformModuleCatalog | undefined {
        return this.parts.platformModules;
    }

    /**
     * Модель актуализации для прочих семантических потребителей.
     *
     * Одна на всех намеренно. Пока каждый складывал свой ключ, они
     * расходились: один признавал свой кэш устаревшим, другой нет, и
     * подсветка расходилась с переходом.
     */
    get semanticState(): RslSemanticState {
        return this.parts.state;
    }

    /** Слепок условий: см. RslSemanticState.capture. */
    captureSemanticStamp(
        uri: string,
        depends: IRslSemanticDependencies,
        settings?: string
    ): IRslSemanticStamp {
        return this.parts.state.capture(uri, depends, { settings });
    }

    /** Устарели ли условия, при которых считался ответ. */
    isSemanticStampStale(
        stamp: IRslSemanticStamp,
        settings?: string
    ): boolean {
        return this.parts.state.isStale(stamp, { settings });
    }

    resolveAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): IResolvedSymbol | undefined {
        return this.parts.tokens.resolveAt(uri, tree, offset);
    }

    /** Ключ, по которому кэшируется всё, что зависит от Import-контекста. */
    getImportContextKey(uri: string): string {
        return this.parts.imports.getImportContextKey(uri);
    }

    /**
     * То же, но без самого документа: «узнал ли сервер что-то о других
     * файлах».
     */
    getImportedContextKey(uri: string): string {
        return this.parts.imports.getImportedContextKey(uri);
    }

    /** Разобранный Import-контекст документа — один на всех потребителей. */
    getResolvedImportContext(uri: string): IRslResolvedImportContext {
        return this.parts.imports.getResolvedImportContext(uri);
    }

    /** Полнота Import-контекста документа. */
    getImportContextState(uri: string): IRslImportContextState {
        return this.parts.imports.getImportContextState(uri);
    }

    getCacheStats(): { hits: number; misses: number } {
        return this.parts.names.getCacheStats();
    }

    /** Имена, допустимые в позиции типа. */
    getTypeCompletions(uri: string, tree: RslSymbol): CompletionItem[] {
        return this.parts.completions.getTypeCompletions(uri, tree);
    }

    /** Разрешает имя в позиции типа, не позволяя переменной затенить CLASS. */
    resolveTypeName(
        uri: string,
        tree: RslSymbol,
        name: string
    ): IIndexedSymbol | undefined {
        return this.parts.classes.resolveTypeName(uri, tree, name);
    }

    /** Метод, названный строкой: R2M(object, "Method"). */
    resolveMemberReference(
        uri: string,
        tree: RslSymbol,
        /** Место в последнем слове получателя. */
        receiverOffset: number,
        memberName: string
    ): IIndexedSymbol | undefined {
        return this.parts.members.resolveMemberReference(
            uri,
            tree,
            receiverOffset,
            memberName
        );
    }

    /** Есть ли в файле With: см. isDoubtfulInWith. */
    hasWith(module: IIndexedModule): boolean {
        return this.parts.withs.hasBodies(module);
    }

    /**
     * Имя без точки внутри With, о котором нельзя сказать, чьё оно: и у
     * объекта, и снаружи есть такое, или класс объекта неизвестен.
     */
    isDoubtfulInWith(module: IIndexedModule, token: IRslToken): boolean {
        const { symbolTree, uri } = module;
        const found = this.withMembersAt(module, token.start, token.value);

        if (!found || !found.isUnknown && found.members.length === 0) {
            return false;
        }

        const outer = this.parts.names.resolveName(
            uri, symbolTree, normalizeReferenceIdentifier(token.value),
            token.start
        );

        return outer
            /* `Var total;` внутри With — само объявление, а не обращение. */
            ? outer.uri !== uri ||
                outer.symbol.selectionRange.start !== token.start
            /* Член есть у обоих объектов: чей он, документация не говорит. */
            : found.isUnknown || found.members.length > 1;
    }

    /** Члены объектов всех With вокруг места; undefined — With вокруг нет. */
    withMembersAt(
        module: IIndexedModule, offset: number, name: string
    ): IRslWithMembers | undefined {
        return this.parts.withs
            .membersAt(module, module.symbolTree, offset, name);
    }

    /** Объекты всех With вокруг места, ближний первым. */
    withObjectsAt(
        module: IIndexedModule, offset: number
    ): ReadonlyArray<readonly IRslAccessSegment[]> {
        return this.parts.withs.objectsAt(module, offset);
    }

    /** Тип того, что стоит слева от точки: см. readRslAccessChain. */
    typeOfChain(
        uri: string,
        tree: RslSymbol,
        chain: readonly IRslAccessSegment[]
    ): IRslValueType | undefined {
        return this.parts.members.typeOfChain(uri, tree, chain);
    }

    /** Тип `item`, если слева от точки объект этого класса. */
    typeOfMember(
        { symbolTree, uri }: IIndexedModule,
        owner: IIndexedSymbol,
        segment: IRslAccessSegment
    ): IRslValueType | undefined {
        return this.parts.members.typeOfMember(uri, symbolTree, owner, segment);
    }

    /** Член с этим именем у класса или у его предка. */
    memberOf(
        { symbolTree, uri }: IIndexedModule,
        owner: IIndexedSymbol,
        name: string,
        offset: number
    ): IIndexedSymbol | undefined {
        return this.parts.hierarchy
            .resolveMemberInHierarchy(uri, symbolTree, offset, owner, name);
    }

    /**
     * Обычное разрешение имени: только то, что видно компилятору в этой точке.
     */
    resolveName(
        uri: string,
        tree: RslSymbol,
        name: string,
        offset: number,
        accept: (symbol: RslSymbol) => boolean = ACCEPT_ANY
    ): IIndexedSymbol | undefined {
        return this.parts.names.resolveName(uri, tree, name, offset, accept);
    }

    /** Базовый класс, который инициализирует `Init<База>` в этой позиции. */
    resolveBaseInitializerClass(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): IIndexedSymbol | undefined {
        return this.parts.names.resolveBaseInitializerClass(uri, tree, offset);
    }

    getCompletions(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): CompletionItem[] {
        return this.parts.completions.getCompletions(uri, tree, offset);
    }

    resolveInScopeChain(
        tree: RslSymbol,
        name: string,
        offset: number
    ): RslSymbol | undefined {
        return this.parts.names.resolveInScopeChain(tree, name, offset);
    }

    /** Прикладные модули, чьи классы видны в этом документе. */
    visiblePlatformModules(
        uri: string,
        seedImports?: readonly string[]
    ): readonly string[] {
        return this.parts.imports.visiblePlatformModules(uri, seedImports);
    }

    /**
     * Класс по имени для быстрого пути: модуль workspace, встроенный или
     * прикладной.
     */
    findFastClass(
        uri: string,
        className: string,
        imports: readonly string[]
    ): IRslFastClass | undefined {
        return this.parts.classes.findFastClass(uri, className, imports);
    }

    /** База класса, разрешённая относительно ЕГО источника. */
    findFastBaseClass(
        from: IRslFastClass,
        baseClassName: string,
        imports: readonly string[]
    ): IRslFastClass | undefined {
        return this.parts.classes.findFastBaseClass(
            from,
            baseClassName,
            imports
        );
    }

    /** Действующий тип имени в этой точке, даже если объявления нет. */
    effectiveTypeNameAt(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): string {
        return this.parts.variables.effectiveTypeNameAt(uri, tree, offset);
    }

    /**
     * Действующий тип символа: объявленный, а если его нет — из присваивания.
     */
    effectiveTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol,
        offset: number
    ): string {
        return this.parts.variables.effectiveTypeName(
            uri,
            tree,
            symbol,
            offset
        );
    }

    /**
     * Тип из самого объявления: написанный либо выведенный из инициализатора.
     */
    declarationTypeName(
        uri: string,
        tree: RslSymbol,
        symbol: RslSymbol
    ): string {
        return this.parts.variables.declarationTypeName(uri, tree, symbol);
    }

    /** Включён ли вывод типа результата по return. */
    get returnInferenceEnabled(): boolean {
        return this.parts.returns.returnInferenceEnabled;
    }

    /** Что ещё присваивают переменной: см. analysis/objectTypeCertainty. */
    assignedValuesAt(
        module: IIndexedModule, receiver: IRslToken
    ): IRslAssignedValues | undefined {
        return this.parts.variables.assignedValuesAt(module, receiver);
    }

    /** Выполнить без вывода типа результата по return. */
    withoutReturnInference<T>(action: () => T): T {
        return this.parts.returns.withoutReturnInference(action);
    }

    /** Тип результата процедуры: объявленный, а без объявления — по return. */
    callableResultTypeOf(resolved: IIndexedSymbol): string {
        return this.parts.returns.callableResultTypeOf(resolved);
    }
}
