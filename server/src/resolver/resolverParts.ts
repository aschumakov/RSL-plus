import { RslSemanticState } from "../analysis/semanticState";
import type { BuiltinCatalog } from "../builtins/builtinSymbol";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import type { IRslToken } from "../parsing/lexer";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import { RslAssignmentInference } from "./assignmentInference";
import { RslClassHierarchy } from "./classHierarchy";
import { RslClassResolver } from "./classResolver";
import { RslImportContexts } from "./importContexts";
import { RslMemberResolver } from "./memberResolver";
import { RslNameResolver } from "./nameResolver";
import { RslReturnTypeInference } from "./returnTypeInference";
import { RslScopeCompletions } from "./scopeCompletions";
import { RslTokenResolver } from "./tokenResolver";
import { RslVariableTypes } from "./variableTypes";
import { RslWithResolver } from "./withResolver";

/**
 * Части одного резолвера и то, что у них общее.
 */
export class RslResolverParts {
    /**
     * Общая модель актуальности семантических ответов.
     *
     * Живёт здесь, потому что резолвер и есть общий семантический узел:
     * у него на руках и индекс проекта, и каталог платформы, и его
     * держат все прочие потребители.
     */
    readonly state: RslSemanticState;
    readonly tokens: RslTokenResolver;
    readonly imports: RslImportContexts;
    readonly names: RslNameResolver;
    readonly classes: RslClassResolver;
    readonly hierarchy: RslClassHierarchy;
    readonly members: RslMemberResolver;
    readonly assignments: RslAssignmentInference;
    readonly returns: RslReturnTypeInference;
    readonly variables: RslVariableTypes;
    readonly completions: RslScopeCompletions;
    readonly withs: RslWithResolver;

    private tokensByModule = new WeakMap<IIndexedModule, IRslToken[]>();

    /** Сколько раз расчёт типа оборвала защита от цикла. */
    guardHits = 0;

    constructor(
        readonly index: WorkspaceIndex,
        readonly builtins: BuiltinCatalog,
        readonly platformModules: PlatformModuleCatalog | undefined
    ) {
        this.state = new RslSemanticState({
            textVersion: uri => index.getModule(uri)?.version ?? -1,
            importsKey: uri => index.getDeclaredImportsKey(uri),
            closureKey: uri => index.getImportedClosureKey(uri),
            catalogRevision: () => index.catalog?.revision ?? 0,
            importersKey: uri => index.getImportersKey(uri),
            workspaceRevision: () =>
                index.workspaceFilesRevision,
            platformRevision: () => platformModules?.revision ?? 0,
            semanticRevision: uri => index.getSemanticRevision(uri)
        });
        this.tokens = new RslTokenResolver(this);
        this.imports = new RslImportContexts(this);
        this.names = new RslNameResolver(this);
        this.classes = new RslClassResolver(this);
        this.hierarchy = new RslClassHierarchy(this);
        this.members = new RslMemberResolver(this);
        this.assignments = new RslAssignmentInference(this);
        this.returns = new RslReturnTypeInference(this);
        this.variables = new RslVariableTypes(this);
        this.completions = new RslScopeCompletions(this);
        this.withs = new RslWithResolver(this);
    }

    getTokens(module: IIndexedModule): IRslToken[] {
        let result = this.tokensByModule.get(module);

        if (!result) {
            /* syntax.tokens уже не содержит trivia/comments. */
            result = module.syntax.tokens.filter(token =>
                token.kind !== "square"
            );
            this.tokensByModule.set(module, result);
        }

        return result;
    }
}
