import {
    CodeActionKind,
    CompletionItemKind,
    type WorkspaceEdit
} from "vscode-languageserver";

import { projectDeclaration } from "../../analysis/calledDeclaration";
import { wordOf } from "../../analysis/codeUnits";
import { lowerBoundTokenIndex, normalizeIdentifier } from "../../parsing/lexer";
import type { RslSymbol } from "../../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    keyword,
    singleFileEdit,
    type IRslRefactor,
    type IRslRefactorContext
} from "./refactorRegistry";

import { lineIndent } from "../../analysis/procedureScope";
import { rangeInModule } from "../../core/documentPosition";
import { tailOffset } from "./extractMacro";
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
     * Базу находит переход к объявлению: `Base` бывает и в другом файле, и
     * вложенным в соседний класс, а чужой класс — это чужая сигнатура.
     */
    const found = projectDeclaration(
        module, derived.baseClassName,
        /* Имя ищется снаружи класса: его собственный член базой не будет. */
        Math.max(0, derived.range.start - 1), index
    );
    const base = found?.symbol;
    const baseModule = found && index.getModule(found.uri);

    if (
        !base || !baseModule || base.kind !== CompletionItemKind.Class ||
        base === derived
    ) {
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

interface IInsertionPlace {
    offset: number;
    indent: string;
    /** Что написать перед заготовкой и после неё. */
    before: string;
    after: string;
}

/** Куда встанет заготовка: за последним методом класса либо перед его END. */
function insertionPoint(
    { module, options }: IRslRefactorContext,
    derived: RslSymbol
): IInsertionPlace | undefined {
    const members = derived.children.filter(child =>
        PROCEDURE_KINDS.has(child.kind) || child.kind === CompletionItemKind.Class);
    const last = members[members.length - 1];
    const eol = module.lex.eol || "\n";

    if (last) {
        /* `End; End;` закрывает и класс: заготовка встаёт до END класса. */
        return {
            offset: tailOffset(module, last),
            indent: lineIndent(module, last.range.start),
            before: eol,
            after: eol
        };
    }

    const { source, syntax: { tokens } } = module;
    let at = lowerBoundTokenIndex(tokens, derived.range.end);

    /* Граница класса бывает и за точкой с запятой после End. */
    while (at > 0 && (tokens[at]?.start ?? Infinity) > derived.range.start &&
        !(tokens[at] && wordOf(tokens[at]) === "end" &&
            tokens[at].end <= derived.range.end)) {
        at--;
    }

    const end = tokens[at];

    if (!end || wordOf(end) !== "end" || end.start < derived.range.start) {
        /* Класс ещё пишется. */
        return undefined;
    }

    const outer = lineIndent(module, derived.range.start);
    const line = source.lastIndexOf("\n", end.start - 1) + 1;
    const alone = source.slice(line, end.start).trim() === "";

    return {
        offset: alone ? line : end.start,
        indent: outer + (options.indent || "    "),
        /* Поля отделяет пустая строка; в пустом классе отделять нечего. */
        before: alone && derived.children.length === 0 ? "" : eol,
        after: alone ? eol : eol + outer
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

        if (!missing || !insertionPoint(context, derived)) {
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
        const place = insertionPoint(context, derived);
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
        const text = place.before + [
            place.indent + keyword("Macro", context.options) + " " +
                method.name + signature(method, missing!.baseModule),
            inner,
            place.indent + keyword("End", context.options) + ";"
        ].join(eol) + place.after;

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
    const header = module.source.slice(method.selectionRange.end);
    const { parameterText, typeName } = method;
    const at = header.indexOf(parameterText);
    const written = at < 0 ? undefined
        : RESULT_TYPE.exec(header.slice(at + parameterText.length))?.[1];

    return written ?? (method.isTypeVariant ? "" : ": " + typeName);
}

/** Между списком и типом бывают перенос строки и комментарий. */
const RESULT_TYPE =
    /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*(:\s*@?[\p{L}\p{N}_]+)/u;
