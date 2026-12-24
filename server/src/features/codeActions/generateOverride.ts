import {
    CodeActionKind,
    CompletionItemKind,
    type WorkspaceEdit
} from "vscode-languageserver";

import { normalizeIdentifier } from "../../parsing/lexer";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    keyword,
    singleFileEdit,
    type IRslRefactor
} from "./refactorRegistry";

import { lineIndent } from "../../analysis/procedureScope";
import { rangeInModule } from "../../core/documentPosition";
import { tailOffset } from "./extractMacro";
import { classIn } from "../../diagnostics/overrideChecks";
/**
 * Заготовка переопределения метода базового класса.
 *
 * Пользы здесь ровно одна, и она измеренная: сигнатуру наследника нетрудно
 * разойтись с базовой, а компилятор такое не остановит — правило
 * incompatible-override нашло 15 таких расхождений в 9 файлах из 3000.
 * Действие переносит список параметров как есть, вместе с передачей по ссылке.
 *
 * Тело остаётся пустым, и это не лень. Вызвать базовый метод из наследника в
 * RSL нечем: ни `Inherited`, ни `::` в языке нет — ни одного вхождения на 6165
 * файлах проекта. Написать за автора `return ...` значило бы придумать
 * поведение, которого он не просил.
 */

const PROCEDURE_KINDS = new Set<number>([
    CompletionItemKind.Method,
    CompletionItemKind.Function
]);

/** Самый внутренний класс, в котором лежит смещение: и вложенный тоже. */
function classAt(
    module: IIndexedModule,
    offset: number
): RslSymbol | undefined {
    let found: RslSymbol | undefined;
    let scope: RslSymbol | undefined = module.symbolTree;

    while (scope) {
        const inner: RslSymbol | undefined = scope.children.find(child =>
            child.isContainer &&
            child.range.start <= offset && offset <= child.range.end);

        if (inner?.kind === CompletionItemKind.Class) {
            found = inner;
        }

        scope = inner;
    }

    return found;
}

/** Методы базового класса, которых у наследника ещё нет. */
function missingOverrides(
    module: IIndexedModule,
    index: WorkspaceIndex,
    derived: RslSymbol
): {
    base: RslSymbol;
    methods: RslSymbol[];
    baseModule: IIndexedModule;
} | undefined {
    if (!derived.baseClassName) {
        return undefined;
    }

    /*
     * Базовый класс обязан определиться однозначно: имён вроде `Base` в
     * проекте несколько, и взять чужой значит предложить чужую сигнатуру.
     */
    const baseUri = index.catalog.classDeclaringUri(
        module.uri,
        derived.baseClassName
    );

    if (!baseUri) {
        return undefined;
    }

    const baseModule = baseUri === module.uri
        ? module
        : index.getModule(baseUri);
    /* Вложенный класс ищется и среди вложенных: база может быть рядом. */
    const base = classIn(baseModule, derived.baseClassName) ||
        (baseModule && nestedClass(baseModule.symbolTree, derived.baseClassName));

    if (!base || !baseModule || base === derived) {
        return undefined;
    }

    /* Поле с тем же именем тоже занимает его: второе объявление — ошибка. */
    const own = new Set(
        derived.children.map(child => normalizeIdentifier(child.name))
    );
    const methods = base.children.filter(child =>
        PROCEDURE_KINDS.has(child.kind) &&
        !child.isPrivate &&
        !own.has(normalizeIdentifier(child.name)));

    return methods.length > 0 ? { base, methods, baseModule } : undefined;
}

/** Класс с этим именем на любой глубине; первый по тексту. */
function nestedClass(scope: RslSymbol, name: string): RslSymbol | undefined {
    const wanted = normalizeIdentifier(name);

    for (const child of scope.children) {
        if (!child.isContainer) {
            continue;
        }

        if (
            child.kind === CompletionItemKind.Class &&
            normalizeIdentifier(child.name) === wanted
        ) {
            return child;
        }

        const found = nestedClass(child, name);

        if (found) {
            return found;
        }
    }

    return undefined;
}

/** Куда встанет заготовка: за последним членом класса, перед его END. */
function insertionPoint(
    module: IIndexedModule,
    derived: RslSymbol
): { offset: number; indent: string } | undefined {
    const members = derived.children.filter(child =>
        PROCEDURE_KINDS.has(child.kind) || child.kind === CompletionItemKind.Class);
    const last = members[members.length - 1];

    if (!last) {
        return undefined;
    }

    /* `End; End;` закрывает и класс: заготовка встаёт до END класса. */
    return {
        offset: tailOffset(module, last),
        indent: lineIndent(module, last.range.start)
    };
}

export const generateOverrideRefactor: IRslRefactor = {
    id: "generate.override",
    kind: CodeActionKind.RefactorRewrite,
    applies: context => {
        const derived = classAt(context.module, context.start);

        if (!derived) {
            return [];
        }

        const missing = missingOverrides(
            context.module,
            context.index,
            derived
        );

        if (!missing || !insertionPoint(context.module, derived)) {
            return [];
        }

        return missing.methods.map(method => ({
            title: "RSL: переопределить метод " + method.name +
                " класса " + missing.base.name,
            data: { method: method.name }
        }));
    },
    resolve: (context, candidate): WorkspaceEdit | undefined => {
        const derived = classAt(context.module, context.start);

        if (!derived) {
            return undefined;
        }

        const missing = missingOverrides(
            context.module,
            context.index,
            derived
        );
        const place = insertionPoint(context.module, derived);
        const wanted = normalizeIdentifier(
            String(candidate.data?.method || "")
        );
        const method = missing?.methods.find(item =>
            normalizeIdentifier(item.name) === wanted);

        if (!method || !place) {
            return undefined;
        }

        const eol = context.module.lex.eol || "\n";
        const inner = place.indent + (context.options.indent || "    ");
        const text = [
            "",
            place.indent + keyword("Macro", context.options) + " " +
                method.name + signature(method, missing!.baseModule),
            inner,
            place.indent + keyword("End", context.options) + ";"
        ].join(eol) + eol;

        return singleFileEdit(context.module, [{
            range: rangeInModule(context.module, place.offset, place.offset),
            newText: text
        }]);
    }
};

/**
 * Список параметров базового метода как он записан.
 *
 * Переписывать его нельзя: `@` перед именем — это передача по ссылке, и
 * потерять её значит получить метод, который молча работает с копией.
 */
function signature(method: RslSymbol, module?: IIndexedModule): string {
    const text = method.parameterText.trim();
    const list = !text ? "()" : text.startsWith("(") ? text : "(" + text + ")";

    return list + (module ? resultType(module, method) : "");
}

/** `: Integer` после списка параметров — как записан у базового метода. */
function resultType(module: IIndexedModule, method: RslSymbol): string {
    const header = module.source.slice(
        method.selectionRange.end,
        module.source.indexOf("\n", method.selectionRange.end) < 0
            ? module.source.length
            : module.source.indexOf("\n", method.selectionRange.end)
    );
    let depth = 0;

    for (let at = 0; at < header.length; at++) {
        if (header[at] === "(") {
            depth++;
        } else if (header[at] === ")" && --depth === 0) {
            return /^\s*:\s*@?[\p{L}\p{N}_]+/u.exec(header.slice(at + 1))?.[0]
                .trimStart() ?? "";
        }
    }

    return "";
}
