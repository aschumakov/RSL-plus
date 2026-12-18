import {
    CompletionItemKind,
    MarkupKind,
    ParameterInformation,
    SignatureHelp,
    SignatureInformation
} from "vscode-languageserver";

import type { RslSymbol } from "../symbols/rslSymbol";
import type { RslScopeResolver } from "../scopeResolver";
import type { IIndexedModule } from "../workspaceIndex";

import { extractParameterLabels, findRslCallContext } from "../analysis/callContext";
/** Строит подсказку параметров для ближайшего незакрытого вызова. */
export function buildRslSignatureHelp(
    module: IIndexedModule,
    resolver: RslScopeResolver,
    offset: number
): SignatureHelp | null {
    const call = findRslCallContext(module.lex.tokens, offset);

    if (!call) {
        return null;
    }

    const resolved = resolver.resolveAt(
        module.uri,
        module.symbolTree,
        call.callee.start
    );

    if (
        !resolved ||
        (
            resolved.symbol.kind !== CompletionItemKind.Function &&
            resolved.symbol.kind !== CompletionItemKind.Method
        )
    ) {
        return null;
    }

    const signature = createSignatureInformation(resolved.symbol);
    const parameterCount = signature.parameters?.length || 0;

    return {
        signatures: [signature],
        activeSignature: 0,
        activeParameter: parameterCount === 0
            ? 0
            : Math.min(call.activeParameter, parameterCount - 1)
    };
}

export function createSignatureInformation(
    symbol: RslSymbol
): SignatureInformation {
    const parameters = extractParameterLabels(symbol);
    const returnType = symbol.typeName &&
        symbol.typeName.toLowerCase() !== "variant"
        ? `: ${symbol.typeName}`
        : "";
    const label = `${symbol.name}(${parameters.join(", ")})${returnType}`;
    const documentation = symbol.completionItem.documentation;

    return {
        label,
        documentation: documentation
            ? {
                kind: MarkupKind.Markdown,
                value: normalizeDocumentation(documentation)
            }
            : undefined,
        parameters: parameters.map<ParameterInformation>(parameter => ({
            label: parameter
        }))
    };
}

function normalizeDocumentation(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    if (value && typeof value === "object" && "value" in value) {
        return String((value as { value?: unknown }).value || "");
    }
    return String(value || "");
}
