import type { CompletionItem } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";

/**
 * Дедупликация по имени.
 *
 * Порядок групп задаёт приоритет: имя из области видимости побеждает
 * одноимённое встроенное, а оно — кандидата Auto Import. Кандидаты Auto
 * Import из разных модулей остаются оба: они и различаются модулем.
 */
export function deduplicateCompletionItems(
    ...groups: readonly (readonly CompletionItem[])[]
): CompletionItem[] {
    const result: CompletionItem[] = [];
    const seen = new Set<string>();

    for (const items of groups) {
        for (const item of items) {
            const autoImportUri = (
                item.data as { rslAutoImportUri?: unknown } | undefined
            )?.rslAutoImportUri;
            const key = autoImportUri
                ? `${normalizeIdentifier(item.label)}:${autoImportUri}`
                : normalizeIdentifier(item.label);

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            result.push(item);
        }
    }

    return result;
}
