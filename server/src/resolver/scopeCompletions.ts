import { type CompletionItem, CompletionItemKind } from "vscode-languageserver";

import { deduplicateCompletionItems } from "../core/completionItems";
import {
    displayTypeName,
    PRIMITIVE_TYPES
} from "../language/rslLanguageReference";
import { normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import { RslResolverPart } from "./resolverPart";
import {
    getScopeChain,
    isHiddenFromNestedScope,
    isVisibleAt
} from "./scopeLookup";

/**
 * Подсказки по областям видимости, после точки и в позиции типа.
 */
export class RslScopeCompletions extends RslResolverPart {
    /**
     * Имена, допустимые в позиции типа.
     *
     * Примитивы, встроенные классы, классы текущего файла, классы полного
     * Import-замыкания и классы импортированных прикладных модулей. Классы
     * неимпортированных файлов сюда НЕ попадают: подставленное имя не
     * скомпилировалось бы, а Auto Import для позиции типа не предусмотрен.
     */
    getTypeCompletions(uri: string, tree: RslSymbol): CompletionItem[] {
        const result: CompletionItem[] = PRIMITIVE_TYPES.map(name => ({
            label: displayTypeName(name),
            kind: CompletionItemKind.TypeParameter,
            detail: "Тип RSL",
            insertText: displayTypeName(name)
        }));

        for (const item of this.builtins.completionItems) {
            if (item.kind === CompletionItemKind.Class) {
                result.push(asTypeItem(item));
            }
        }

        for (const child of tree.children) {
            if (child.kind === CompletionItemKind.Class) {
                result.push(asTypeItem(child.completionItem));
            }
        }

        for (const module of this.index.getImportedModules(uri)) {
            for (const child of module.symbolTree.children) {
                if (
                    child.kind === CompletionItemKind.Class &&
                    !child.isPrivate
                ) {
                    result.push(asTypeItem(child.completionItem));
                }
            }
        }

        if (this.platformModules) {
            for (const item of this.platformModules.classCompletionItems(
                this.parts.imports.visiblePlatformModules(uri)
            )) {
                result.push(asTypeItem(item));
            }
        }

        return deduplicateCompletionItems(result);
    }

    getCompletions(
        uri: string,
        tree: RslSymbol,
        offset: number
    ): CompletionItem[] {
        const module = this.index.getModule(uri);

        if (!module) {
            return [];
        }

        const tokens = this.parts.getTokens(module);
        const dotIndex = this.parts.members.getDotIndexBeforeOffset(tokens, offset);

        if (dotIndex >= 0) {
            const receiver = this.parts.members.getPreviousIdentifier(tokens, dotIndex);

            if (receiver) {
                const classObject = this.parts.members.resolveReceiverClass(
                    uri,
                    tree,
                    offset,
                    receiver
                );

                if (classObject) {
                    return deduplicateCompletionItems(
                        this.parts.hierarchy.collectMembersInHierarchy(
                            uri,
                            tree,
                            offset,
                            classObject
                        ).map(child => withCompletionPriority(
                            child.completionItem,
                            "0"
                        ))
                    );
                }

                /*
                 * После точки предлагаются только члены — и ничего, если класс
                 * получателя неизвестен.
                 *
                 * Раньше здесь начинался общий список области видимости, и на
                 * `doc.rec.` подсказка показывала локальные переменные и
                 * процедуры файла. Членами они не являются: тип Record
                 * описывается словарём базы данных, состав его полей
                 * расширению неизвестен, и честный ответ — пустой список, а не
                 * посторонние имена.
                 */
                return [];
            }

            /*
             * Точка есть, а простого получателя перед ней нет: значит слева
             * цепочка вроде `GetRecordset().` или `cmd.Execute().`. Разобрать
             * её здесь нечем — тип результата вызова знает слой типов, а он
             * стоит выше резолвера, — но провалиться в общий список нельзя:
             * после точки общих имён не бывает. Пустой ответ отдаст
             * вызывающему право спросить состав по цепочке.
             */
            return [];
        }

        const result: CompletionItem[] = [];
        const scopes = getScopeChain(tree, offset).reverse();

        for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex++) {
            const scope = scopes[scopeIndex];
            const priority = scopeIndex === 0
                ? "0"
                : scope === tree
                    ? "2"
                    : "1";
            for (const child of scope.children) {
                if (
                    !isVisibleAt(child, offset) ||
                    (scopeIndex > 0 && isHiddenFromNestedScope(scope, child))
                ) {
                    continue;
                }

                result.push(withCompletionPriority(
                    this.parts.variables.completionItemWithInferredType(
                        uri,
                        tree,
                        child,
                        offset
                    ),
                    priority
                ));
            }
        }

        /*
         * Инициализатор базового класса — рядом с локальными именами: внутри
         * `Class (Персона)` он нужен так же часто, как собственные свойства, а
         * подсказать его больше некому — объявления с таким именем нет.
         */
        const initializer = this.parts.names.baseInitializerCompletion(uri, tree, offset);

        if (initializer) {
            result.push(withCompletionPriority(initializer, "0"));
        }

        result.push(...this.index.getImportedCompletionItems(uri));

        /*
         * Классы прикладных модулей — только тех, что импортированы. Данные к
         * этому моменту уже прочитаны (ensureLoaded вызывается по готовности
         * списка Import), поэтому здесь остаётся чтение готовых map.
         */
        if (this.platformModules) {
            result.push(...this.platformModules.completionItems(
                this.parts.imports.visiblePlatformModules(uri)
            ));
        }

        return deduplicateCompletionItems(result);
    }
}

/**
 * Элемент для позиции типа: подставляется одно имя, без скобок вызова.
 *
 * Класс в completionItem конструктора вставляется как `Name`, но метод и
 * процедура — как `Name()`; в позиции типа скобки не нужны никогда.
 */
function asTypeItem(item: CompletionItem): CompletionItem {
    return {
        ...item,
        insertText: String(item.label),
        insertTextFormat: undefined
    };
}

function withCompletionPriority(
    item: CompletionItem,
    priority: string
): CompletionItem {
    return {
        ...item,
        sortText: `${priority}_${normalizeIdentifier(String(item.label))}`
    };
}
