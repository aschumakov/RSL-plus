import { Diagnostic } from "vscode-languageserver";

import { IRslDiagnosticSettings } from "../interfaces";
import { IRslToken } from "../parsing/lexer";
import { RslScopeResolver } from "../scopeResolver";
import { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    collectDeclarations,
    type IDeclarationInfo,
    type ILocalDiagnosticFacts
} from "./declarationChecks";
import { offsetRangeKey } from "./diagnosticFactory";
import {
    type RslUnitDiagnosticsCache,
    runRslUnitDiagnosticsWithoutCache
} from "./unitDiagnosticsCache";
import {
    importedContextKeyOf,
    moduleWideNamesFingerprint,
    RslUnitLaneRun,
    unitDiagnosticsFingerprint
} from "./unitLanes";

/** Общее у проверок локальной фазы: файл, настройки, куда писать находки. */
export interface IRslLocalPlanContext {
    module: IIndexedModule;
    index: WorkspaceIndex;
    options: Required<IRslDiagnosticSettings>;
    result: Diagnostic[];
    /** Сведения, которые уходят в результат последними. */
    information: Diagnostic[];
    /** Проверки, чей ответ зависит только от своей единицы. */
    units: RslUnitLaneRun;
    /**
     * Проверки, читающие импорты, живут в своей ленте.
     *
     * Дочитанный или правленый Import обнуляет её, а лента текста
     * остаётся: раньше любое изменение графа модулей пересчитывало всю
     * локальную фазу, включая проверки, которые импортов не читают.
     */
    imports: RslUnitLaneRun;
    getResolver(): RslScopeResolver;
    getLocalFacts(): ILocalDiagnosticFacts;
    identifierIndex: Map<string, IRslToken[]>;
    /** Объявления, собранные этапом declarationFacts. */
    setDeclarations(items: IDeclarationInfo[]): void;
}

export function createRslLocalPlanContext(
    module: IIndexedModule,
    index: WorkspaceIndex,
    options: Required<IRslDiagnosticSettings>,
    sharedResolver?: RslScopeResolver,
    unitCache?: RslUnitDiagnosticsCache
): IRslLocalPlanContext {
    let resolver: RslScopeResolver | undefined = sharedResolver;
    const getResolver = (): RslScopeResolver => {
        if (!resolver) {
            resolver = new RslScopeResolver(index);
        }

        return resolver;
    };
    /*
     * Справочник объявлений собирается двумя этапами, а не одним ленивым
     * вызовом.
     *
     * Обход дерева и обход всех идентификаторов файла — это две разные работы по
     * несколько миллисекунд каждая, и вместе они складывались в самую долгую
     * порцию расчёта. Индекс идентификаторов вдобавок наполняется порциями:
     * Map живёт здесь и переживает паузы.
     */
    let localFacts: ILocalDiagnosticFacts | undefined;
    const identifierIndex = new Map<string, IRslToken[]>();
    /* Заполняется этапом declarationFacts; иначе считается на месте. */
    let collectedDeclarations: IDeclarationInfo[] | undefined;
    const getLocalFacts = (): ILocalDiagnosticFacts => {
        if (!localFacts) {
            const declarations = collectedDeclarations || collectDeclarations(
                module,
                module.syntax.tokens
            );
            localFacts = {
                declarations,
                identifierIndex,
                declarationRangeKeys: new Set(
                    declarations.map(item => offsetRangeKey(
                        item.symbol.range.start,
                        item.symbol.range.end
                    ))
                )
            };
        }

        return localFacts;
    };

    const units = new RslUnitLaneRun("text", () => unitCache
        ? unitCache.begin(
            module,
            "text",
            unitDiagnosticsFingerprint("text", options)
        )
        : runRslUnitDiagnosticsWithoutCache(module)
    );
    const imports = new RslUnitLaneRun("imports", () => unitCache
        ? unitCache.begin(
            module,
            "imports",
            unitDiagnosticsFingerprint("imports", options) + "@" +
                importedContextKeyOf(index, sharedResolver, module.uri) +
                "@" + moduleWideNamesFingerprint(module)
        )
        : runRslUnitDiagnosticsWithoutCache(module)
    );

    units.start();

    return {
        module,
        index,
        options,
        result: [],
        information: [],
        units,
        imports,
        getResolver,
        getLocalFacts,
        identifierIndex,
        setDeclarations: items => {
            collectedDeclarations = items;
            getLocalFacts();
        }
    };
}
