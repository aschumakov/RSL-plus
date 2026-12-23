import {
    type CancellationToken,
    type CodeAction,
    CodeActionKind,
    type CodeActionParams,
    CodeActionTriggerKind
} from "vscode-languageserver/node";

import type { IRslFormatSettings } from "../../interfaces";
import type { IIndexedModule } from "../../workspaceIndex";
import { buildMissingImportActions } from "../completion/autoImportProvider";
import { buildBlockNavigationActions } from "../navigation/blockNavigation";
import { buildEnhancedRslCodeActions } from "./enhancedCodeActions";
import { extractMacroRefactor } from "./extractMacro";
import {
    extractVariableRefactor,
    inlineVariableRefactor
} from "./extractRefactors";
import { generateOverrideRefactor } from "./generateOverride";
import { RSL_IMPORT_REFACTORS } from "./importSourceActions";
import type {
    IRslLanguageFeatureEnvironment
} from "../languageFeatureEnvironment";
import {
    createRslRefactorRegistry,
    type IRslRefactorOptions
} from "./refactorRegistry";
import { requestIsStale } from "../requestHelpers";
import {
    buildRslSourceCodeActions,
    RSL_FIX_ALL_KIND
} from "./sourceCodeActions";

/** Quick Fix, рефакторинги и Source Actions. */
export class RslCodeActionFeature {
    /**
     * Реестр рефакторингов и Source Actions.
     *
     * Действия отвечают без правок, а правка считается в codeAction/resolve:
     * редактор спрашивает действия на каждое движение курсора.
     */
    private readonly refactors = createRslRefactorRegistry([
        ...RSL_IMPORT_REFACTORS,
        extractVariableRefactor,
        extractMacroRefactor,
        inlineVariableRefactor,
        generateOverrideRefactor
    ]);

    constructor(private environment: IRslLanguageFeatureEnvironment) {}

    register(): void {
        const { connection, documents, index, resolver } = this.environment;

        connection.onCodeAction(async (
            params: CodeActionParams,
            cancellationToken: CancellationToken
        ) => {
            const document = documents.get(params.textDocument.uri);
            const version = document?.version;
            const module = version === undefined
                ? undefined
                : index.getCurrentModule(params.textDocument.uri, version);
            if (!document || !module) {
                return [];
            }

            this.environment.noteInteractiveActivity?.();
            /*
             * Реестр отбирает свои действия по `only` сам, поэтому его ответ
             * годится и запросу Source Actions, и обычному: в первом случае в
             * нём окажутся только source.*, во втором — ещё и refactor.*.
             */
            const sourceActions = [
                ...buildRslSourceCodeActions(module, params),
                ...this.buildRefactorActions(module, params, cancellationToken)
            ];
            if (isSourceActionRequest(params)) {
                return sourceActions;
            }
            const navigation = supportsRefactorActions(params)
                ? buildBlockNavigationActions(module, params.range)
                : [];
            const settings = this.environment.getSettings(module.uri);
            const scanWorkspace =
                params.context.triggerKind === CodeActionTriggerKind.Invoked;
            const autoImports =
                settings.autoImport.enabled &&
                this.environment.findAutoImportModules
                ? await buildMissingImportActions(
                    module,
                    index,
                    resolver,
                    params.range,
                    name => this.environment.findAutoImportModules!(name, {
                        scanWorkspace,
                        isCancelled: () =>
                            cancellationToken.isCancellationRequested
                    })
                )
                : [];
            /*
             * Подбор Import ходит по файлам проекта, и за это время документ
             * могли изменить. Quick Fix правит текст по диапазонам запроса,
             * поэтому ответ для прежней версии вставил бы Import не туда.
             */
            if (requestIsStale(document, version, cancellationToken)) {
                return [];
            }
            return [
                ...buildEnhancedRslCodeActions(module, params, {
                    keywordCase: this.environment
                        .getSettings(module.uri).format?.keywordCase,
                    index
                }),
                ...navigation,
                ...autoImports,
                ...sourceActions
            ];
        });

        /*
         * Правка считается здесь, а не при показе списка.
         *
         * Между показом и выбором документ могли изменить, поэтому reсolve
         * берёт текущую модель и сверяет версию: правка по диапазонам старого
         * текста применилась бы не туда и молча.
         */
        connection.onCodeActionResolve?.((action, cancellationToken) => {
            this.environment.noteInteractiveActivity?.();

            return this.refactors.resolve(
                action,
                uri => {
                    const document = documents.get(uri);

                    return document
                        ? index.getCurrentModule(uri, document.version)
                        : undefined;
                },
                index,
                this.refactorOptions(String(
                    (action.data as { uri?: string } | undefined)?.uri || ""
                )),
                cancellationToken
            );
        });
    }

    /** Настройки, влияющие на текст, который дописывает рефакторинг. */
    private refactorOptions(uri: string): IRslRefactorOptions {
        const format = this.environment.getSettings(uri).format;

        return { keywordCase: format?.keywordCase, indent: indentOf(format) };
    }

    /** Действия реестра — без правок: их досчитает codeAction/resolve. */
    private buildRefactorActions(
        module: IIndexedModule,
        params: CodeActionParams,
        cancellationToken: CancellationToken
    ): CodeAction[] {
        const document = this.environment.documents.get(module.uri);

        if (!document) {
            return [];
        }

        return this.refactors.build(
            {
                module,
                index: this.environment.index,
                start: document.offsetAt(params.range.start),
                end: document.offsetAt(params.range.end),
                options: this.refactorOptions(module.uri),
                isCancelled: () => cancellationToken.isCancellationRequested
            },
            params.context.only
        );
    }
}

/** Отступ одного уровня по настройкам форматирования. */
function indentOf(format: IRslFormatSettings | undefined): string {
    if (!format || format.indentStyle === "tab") {
        return format?.indentStyle === "tab" ? "\t" : "    ";
    }

    return " ".repeat(format.indentSize > 0 ? format.indentSize : 4);
}

function supportsRefactorActions(params: CodeActionParams): boolean {
    const only = params.context.only;
    return !only || only.length === 0 || only.some(kind =>
        kind === CodeActionKind.Refactor ||
        String(kind).startsWith(CodeActionKind.Refactor + ".")
    );
}

function isSourceActionRequest(params: CodeActionParams): boolean {
    const only = params.context.only;
    return !!only && only.length > 0 && only.every(kind =>
        String(kind) === CodeActionKind.Source ||
        String(kind).startsWith(CodeActionKind.Source + ".") ||
        String(kind) === RSL_FIX_ALL_KIND
    );
}
