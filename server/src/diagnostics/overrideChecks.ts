import {
    CompletionItemKind,
    DiagnosticSeverity,
    type Diagnostic
} from "vscode-languageserver";

import { sameUri } from "../core/identity/uriKey";
import { uriModuleName } from "../core/uriFileName";
import {
    countRslParameters,
    referenceParameterIndexes
} from "../language/argumentList";
import { normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";
import {
    createOffsetDiagnostic,
    findObjectNameRange
} from "./diagnosticFactory";

/**
 * Метод класса-наследника не совпадает по сигнатуре с методом базового класса.
 *
 * Наследник, объявивший метод с другим числом параметров, компилятор не
 * остановит: вызов через базовый тип просто передаст не то. Найти это глазами
 * трудно — базовый класс обычно в другом файле, — а обнаруживается оно на
 * рабочем месте.
 *
 * Правило молчит везде, где вывод недоказуем: базовый класс не разрешился
 * однозначно, его подробная модель не загружена, у метода нет списка
 * параметров. Одноимённых классов в проверенном проекте хватает, и увести
 * сравнение к чужому классу хуже, чем ничего не сказать.
 */

/** Методы символа класса по нормализованному имени. */
function methodsOf(owner: RslSymbol): Map<string, RslSymbol> {
    const result = new Map<string, RslSymbol>();

    for (const child of owner.children) {
        if (
            child.kind === CompletionItemKind.Method ||
            child.kind === CompletionItemKind.Function
        ) {
            result.set(normalizeIdentifier(child.name), child);
        }
    }

    return result;
}

/** Класс с этим именем в подробной модели файла. */
function classIn(
    module: IIndexedModule | undefined,
    className: string
): RslSymbol | undefined {
    if (!module) {
        return undefined;
    }

    const wanted = normalizeIdentifier(className);

    return module.symbolTree.children.find(child =>
        child.kind === CompletionItemKind.Class &&
        normalizeIdentifier(child.name) === wanted);
}

/** Класс, названный предком: свой или единственный видимый через Import. */
function baseClass(
    module: IIndexedModule,
    index: WorkspaceIndex,
    name: string
): RslSymbol | undefined {
    const own = classIn(module, name);

    if (own) {
        return own;
    }

    const imported = new Set(
        index.findImportedSymbols(module.uri, name).map(item => item.uri)
    );
    const classes = [...imported].flatMap(uri => {
        const found = classIn(index.getModule(uri), name);

        return found && !found.isPrivate ? [{ uri, found }] : [];
    });

    return classes.length === 1 && !hasTwin(index, name, classes[0].uri)
        ? classes[0].found : undefined;
}

/** Есть ли такой же класс в файле с тем же именем: Import ведёт в оба. */
function hasTwin(index: WorkspaceIndex, name: string, uri: string): boolean {
    const wanted = normalizeIdentifier(uriModuleName(uri));

    return index.catalog.findByName(name).some(item =>
        item.kind === CompletionItemKind.Class && !sameUri(item.uri, uri) &&
        normalizeIdentifier(uriModuleName(item.uri)) === wanted);
}

/** Одинаковы ли множества параметров, передаваемых по ссылке. */
function sameReferenceParameters(left: string, right: string): boolean {
    const first = referenceParameterIndexes(left);
    const second = referenceParameterIndexes(right);

    if (first.size !== second.size) {
        return false;
    }

    for (const index of first) {
        if (!second.has(index)) {
            return false;
        }
    }

    return true;
}

export function addOverrideDiagnostics(
    module: IIndexedModule,
    index: WorkspaceIndex,
    result: Diagnostic[]
): void {
    for (const derived of module.symbolTree.children) {
        if (
            derived.kind !== CompletionItemKind.Class ||
            !derived.baseClassName
        ) {
            continue;
        }

        /*
         * Базовый класс обязан определиться однозначно. Имя `Base` в проекте
         * встречается в нескольких файлах, и сравнение с чужим классом дало бы
         * уверенную неправду.
         */
        const base = baseClass(module, index, derived.baseClassName);

        if (!base) {
            /* Не определился или без подробной модели: сравнивать не с чем. */
            continue;
        }

        const inherited = methodsOf(base);

        for (const method of derived.children) {
            if (
                method.kind !== CompletionItemKind.Method &&
                method.kind !== CompletionItemKind.Function
            ) {
                continue;
            }

            const parent = inherited.get(normalizeIdentifier(method.name));

            /*
             * Приватный метод базы — её внутреннее дело: через базовый тип
             * его никто снаружи не зовёт, и сверять подпись не с чем.
             */
            if (!parent || parent.isPrivate) {
                continue;
            }

            const own = method.parameterText || "";
            const theirs = parent.parameterText || "";

            if (!own.trim() && !theirs.trim()) {
                continue;
            }

            const ownCount = countRslParameters(own);
            const parentCount = countRslParameters(theirs);

            if (ownCount !== parentCount) {
                result.push(methodDiagnostic(
                    module,
                    method,
                    "Метод " + method.name + " переопределяет метод класса " +
                        base.name + " с другим числом параметров: " +
                        ownCount + " против " + parentCount
                ));

                continue;
            }

            if (!sameReferenceParameters(own, theirs)) {
                result.push(methodDiagnostic(
                    module,
                    method,
                    "Метод " + method.name + " переопределяет метод класса " +
                        base.name + " с другой передачей параметров по ссылке"
                ));
            }
        }
    }
}

/** Сообщение на имени метода: подчёркивается объявление, а не всё тело. */
function methodDiagnostic(
    module: IIndexedModule,
    method: RslSymbol,
    message: string
): Diagnostic {
    const range = findObjectNameRange(module, method);

    return createOffsetDiagnostic(
        module,
        range.start,
        range.end,
        DiagnosticSeverity.Warning,
        message,
        "incompatible-override"
    );
}
