import { normalizeIdentifier, type IRslLexResult } from "./lexer";
import {
    type IRslParseResult,
    parseRslSyntax
} from "./syntaxParser";
import {
    buildRslSymbolTree,
    extractCompactDeclarations,
    extractDeclarationsFromSyntax,
    type IRslDeclarationSnapshot,
    type IExternalLocationRange,
    type IRslDefinitionRanges
} from "./analysis/declarationExtractor";
import { CompletionItemKind } from "vscode-languageserver";
import { RslSymbol } from "./symbols/rslSymbol";

export type RslModuleModelKind = "open" | "external";

/** Полная модель только открытого документа либо компактный external summary. */
export interface IRslModuleModel {
    kind: RslModuleModelKind;
    source: string;
    sourceLength: number;
    symbolTree: RslSymbol;
    syntax: IRslParseResult;
    lex: IRslLexResult;
    imports: string[];
    definitionRanges?: IRslDefinitionRanges;
}

const EMPTY_LEX_RESULT = Object.freeze({
    tokens: Object.freeze([]),
    eol: "\n",
    hasFinalEol: false,
    hasBom: false,
    lineStarts: Object.freeze([0])
}) as unknown as IRslLexResult;

const EMPTY_PARSE_RESULT = Object.freeze({
    root: Object.freeze({
        kind: "Program",
        start: 0,
        end: 0,
        children: Object.freeze([]),
        tokens: Object.freeze([])
    }),
    diagnostics: Object.freeze([]),
    tokens: Object.freeze([]),
    lex: EMPTY_LEX_RESULT
}) as unknown as IRslParseResult;

export function createRslModuleModel(
    source: string,
    isOpen: boolean,
    parsedSyntax?: IRslParseResult
): IRslModuleModel {
    return isOpen
        ? createOpenModuleModel(source, parsedSyntax)
        : createExternalModuleSummary(source);
}

export function createOpenModuleModel(
    source: string,
    parsedSyntax?: IRslParseResult
): IRslModuleModel {
    const syntax = parsedSyntax || parseRslSyntax(
        source,
        undefined,
        { buildExpressionTree: false }
    );
    const declarations = extractDeclarationsFromSyntax(source, syntax);
    const built = buildRslSymbolTree(source.length, declarations.declarations);

    return {
        kind: "open",
        source,
        sourceLength: source.length,
        symbolTree: built.root,
        syntax,
        lex: syntax.lex,
        imports: declarations.imports,
        definitionRanges: built.definitionRanges
    };
}

/**
 * Закрытый файл не удерживает исходник, AST и token stream.
 *
 * Не удерживает и параметры импортируемых Macro: их некому читать из другого
 * файла (см. includeCallableParameters), а в дескрипторах они составляют
 * основной объём — на файле 300КБ это 5155 дескрипторов против 1290.
 */
export function createExternalModuleSummary(source: string): IRslModuleModel {
    return createExternalModuleSummaryFromDeclarations(
        source.length,
        extractCompactDeclarations(source, {
            includeCallableParameters: false
        })
    );
}

export function createExternalModuleSummaryFromDeclarations(
    sourceLength: number,
    declarations: IRslDeclarationSnapshot
): IRslModuleModel {
    const built = buildRslSymbolTree(
        sourceLength,
        declarations.declarations
    );
    return {
        kind: "external",
        source: "",
        sourceLength,
        symbolTree: built.root,
        syntax: EMPTY_PARSE_RESULT,
        lex: EMPTY_LEX_RESULT,
        imports: declarations.imports,
        definitionRanges: built.definitionRanges
    };
}

/**
 * Внешняя сводка из уже разобранной открытой модели.
 *
 * Закрытие файла не повод сканировать его заново. Полная модель уже содержит
 * дерево символов, импорты и диапазоны объявлений — всё, что нужно внешней
 * сводке. Прежде здесь звался extractCompactDeclarations по исходному тексту,
 * то есть только что разобранный файл разбирался ещё раз.
 *
 * Тяжёлое состояние не удерживается: исходник, AST и поток токенов остаются в
 * закрытой модели пустыми, а параметры Macro отбрасываются — читать их из
 * другого файла некому, а в дескрипторах они и составляют основной объём.
 */
export function createExternalModuleSummaryFromOpenModel(
    model: IRslModuleModel
): IRslModuleModel {
    /*
     * Диапазоны объявлений ключуются самим объектом символа.
     *
     * Обрезка дерева создаёт новые экземпляры RslSymbol там, где состав детей
     * изменился, — и прежняя карта на них не отвечала. Переход к Macro или
     * Class закрытого файла возвращал undefined, и Definition читал файл с
     * диска запасным путём; заодно карта держала выброшенные объекты старого
     * дерева и мешала их освободить.
     *
     * Карта строится заново тем же обходом, что и дерево: повторного разбора
     * или сканирования текста здесь нет.
     */
    const definitionRanges = model.definitionRanges
        ? new Map<RslSymbol, IExternalLocationRange>()
        : undefined;
    /*
     * Приватные классы файла — кандидаты в returnClass: внешняя сводка их
     * не содержит, а Macro, отдающий такой объект, должен везти класс с
     * собой. См. IRslDeclarationDescriptor.returnClass.
     */
    const privateClasses = new Map<string, RslSymbol>();

    for (const child of model.symbolTree.children) {
        if (child.kind === CompletionItemKind.Class && child.isPrivate) {
            privateClasses.set(normalizeIdentifier(child.name), child);
        }
    }

    return {
        kind: "external",
        source: "",
        sourceLength: model.sourceLength,
        symbolTree: withoutCallableParameters(
            model.symbolTree,
            model.definitionRanges,
            definitionRanges,
            privateClasses
        ),
        syntax: EMPTY_PARSE_RESULT,
        lex: EMPTY_LEX_RESULT,
        imports: model.imports,
        definitionRanges
    };
}

/**
 * Дерево без параметров вызываемых объявлений.
 *
 * Идентификаторы символов при этом сохраняются: их назначает построение
 * дерева по имени и месту в родителе, а не сквозным счётчиком, поэтому
 * отбрасывание детей у Macro не сдвигает идентификаторы соседей.
 */
function withoutCallableParameters(
    symbol: RslSymbol,
    /* Диапазоны прежнего дерева и карта, которую заполняет обход. */
    source: IRslDefinitionRanges | undefined,
    target: Map<RslSymbol, IExternalLocationRange> | undefined,
    privateClasses?: ReadonlyMap<string, RslSymbol>
): RslSymbol {
    const children = isCallableKind(symbol.kind)
        ? []
        : symbol.children
            /*
             * Непубличное во внешнюю сводку не входит.
             *
             * Из другого файла такие имена не видны, и компактное сканирование
             * их не собирает: см. includePrivate. Оставить их значило бы
             * показать соседнему файлу то, чего он видеть не должен, — и
             * заодно держать в памяти лишнее.
             */
            .filter(child => !child.isPrivate)
            .map(child => withoutCallableParameters(
                child,
                source,
                target,
                privateClasses
            ));
    const sameChildren = children.length === symbol.children.length &&
        children.every((child, at) => child === symbol.children[at]);
    const returned = symbol.returnClass || returnedPrivateClass(
        symbol,
        privateClasses
    );
    const returnClass = returned
        ? withoutCallableParameters(returned, source, target)
        : undefined;

    const compacted = sameChildren && returnClass === symbol.returnClass
        ? symbol
        : new RslSymbol({
        id: symbol.id,
        name: symbol.name,
        kind: symbol.kind,
        visibility: symbol.visibility,
        range: symbol.range,
        selectionRange: symbol.selectionRange,
        typeName: symbol.typeName,
        typeVariant: symbol.isTypeVariant,
        value: symbol.value,
        documentation: symbol.documentation,
        builtin: symbol.isBuiltin,
        parameterText: symbol.parameterText,
        readsArguments: symbol.readsArguments,
        parameter: symbol.isParameter,
        baseClassName: symbol.baseClassName,
        returnHints: symbol.returnHints,
        returnClass,
        children
    });
    const range = source?.get(symbol);

    /*
     * Отброшенные дети сюда не попадают: обход их не посещает, и ключами
     * новой карты они не становятся.
     */
    if (range && target) {
        target.set(compacted, range);
    }

    return compacted;
}

/** Приватный класс, который называет сводка return этого Macro. */
function returnedPrivateClass(
    symbol: RslSymbol,
    privateClasses: ReadonlyMap<string, RslSymbol> | undefined
): RslSymbol | undefined {
    if (!privateClasses || privateClasses.size === 0 || symbol.isPrivate) {
        return undefined;
    }

    for (const hint of symbol.returnHints) {
        const found = privateClasses.get(
            normalizeIdentifier(hint.slice(hint.indexOf(":") + 1))
        );

        if (found) {
            return found;
        }
    }

    return undefined;
}

function isCallableKind(kind: CompletionItemKind): boolean {
    return kind === CompletionItemKind.Function ||
        kind === CompletionItemKind.Method ||
        kind === CompletionItemKind.Constructor;
}

export function compactOpenModuleModel(
    model: IRslModuleModel
): IRslModuleModel {
    return model.kind === "external"
        ? model
        : createExternalModuleSummaryFromOpenModel(model);
}

export function isOpenModuleModel(model: IRslModuleModel): boolean {
    return model.kind === "open";
}
