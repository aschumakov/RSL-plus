import {
    CompletionItemKind,
    InsertTextFormat,
    MarkupKind,
    type CompletionItem
} from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
import {
    createSymbolId,
    RslSymbol,
    type SymbolId
} from "../symbols/rslSymbol";
import type { IRslBuiltinDefinition } from "./standardLibraryData";

/**
 * Подпись кончается объявленным типом результата.
 *
 * Имя типа бывает и кириллическим, а перед двоеточием стоит не обязательно
 * закрывающая скобка: у процедуры без параметров там имя, у процедуры с
 * необязательными параметрами — квадратная скобка.
 */
const RETURN_TYPE_TAIL = /:\s*@?[\wА-Яа-яЁё]+\s*$/u;

/** Семантический символ стандартной библиотеки, не связанный с файлом. */
export class BuiltinSymbol {
    readonly name: string;
    readonly typeName: string;
    readonly kind: CompletionItemKind;
    readonly signature: string;
    readonly summary: string;
    readonly insertText: string;
    /** Значение константы; пусто у всего остального. */
    readonly value: string;
    /** Имя базового класса; пусто, если класс ничего не наследует. */
    readonly base: string;
    /** Все базы: описание поставки объявляет и две сразу. */
    readonly bases: readonly string[];
    readonly children: readonly BuiltinSymbol[];

    constructor(definition: IRslBuiltinDefinition) {
        this.name = definition.name;
        this.typeName = definition.typeName || "Variant";
        this.kind = definition.kind;
        this.signature = definition.signature || definition.name;
        this.summary = definition.summary || "";
        this.insertText = definition.insertText || "";
        this.value = definition.value || "";
        const bases = (definition.bases && definition.bases.length
            ? definition.bases
            : [definition.base || ""]).filter(Boolean);

        this.base = bases[0] || "";
        this.bases = Object.freeze([...bases]);
        this.children = Object.freeze(
            (definition.children || []).map(item => new BuiltinSymbol(item))
        );
        Object.freeze(this);
    }

    get completionItem(): CompletionItem {
        const callable = this.kind === CompletionItemKind.Function ||
            this.kind === CompletionItemKind.Method ||
            this.kind === CompletionItemKind.Class;
        return {
            label: this.name,
            documentation: this.summary
                ? { kind: MarkupKind.Markdown, value: this.summary }
                : undefined,
            insertTextFormat: callable
                ? InsertTextFormat.Snippet
                : InsertTextFormat.PlainText,
            kind: this.kind,
            detail: this.detail,
            insertText: this.insertText ||
                (callable && this.signature.includes("(")
                    ? `${this.name}($0)`
                    : this.name),
            data: { rslBuiltin: true }
        };
    }

    get detail(): string {
        if (
            this.kind === CompletionItemKind.Function ||
            this.kind === CompletionItemKind.Method
        ) {
            /*
             * Тип результата дописывается только если его в подписи нет.
             *
             * Прежде признаком служила закрывающая скобка перед двоеточием, и
             * подпись без неё получала тип дважды: `Date [ (day, mon, year) ]:
             * Date: Date`, `IsGUI: Bool: Bool`. Так выглядят процедуры без
             * параметров и с необязательными параметрами в квадратных
             * скобках — семь штук в справочнике.
             */
            const suffix = RETURN_TYPE_TAIL.test(this.signature)
                ? ""
                : `: ${this.typeName}`;
            return `${this.signature}${suffix}`;
        }
        if (this.kind === CompletionItemKind.Class) {
            return `Class ${this.name}`;
        }
        /* У константы значение и есть главное, что о ней надо сказать. */
        return this.kind === CompletionItemKind.Constant && this.value
            ? `${this.name} = ${this.value}: ${this.typeName}`
            : `${this.name}: ${this.typeName}`;
    }

    toRslSymbol(parentId?: SymbolId): RslSymbol {
        const id = createSymbolId(parentId, this.kind, this.name);
        return new RslSymbol({
            id,
            name: this.name,
            kind: this.kind,
            range: { start: 0, end: 0 },
            selectionRange: { start: 0, end: 0 },
            typeName: this.typeName,
            /*
             * Тип каталога взят из руководства: он объявлен. Variant среди них
             * встречается и означает ровно Variant.
             */
            typeVariant: this.typeName.toLowerCase() === "variant",
            value: this.value,
            parameterText: parameterText(this.signature, this.name),
            documentation: this.summary,
            builtin: true,
            /*
             * Имя базового класса передаётся как есть: разрешать его здесь
             * нельзя, каталог ещё строится. Цепочку обходит scopeResolver — он
             * же обрабатывает наследование классов пользователя.
             */
            baseClassName: this.base || undefined,
            baseClassNames: this.bases,
            children: this.children.map(child => child.toRslSymbol(id))
        });
    }
}

/** Неизменяемый O(1)-индекс стандартных символов. */
export class BuiltinCatalog {
    private readonly items: readonly BuiltinSymbol[];
    private readonly byName: ReadonlyMap<string, BuiltinSymbol>;
    private readonly semanticByName: ReadonlyMap<string, RslSymbol>;
    private readonly completionCache: readonly CompletionItem[];

    constructor(definitions: readonly IRslBuiltinDefinition[]) {
        this.items = Object.freeze(definitions.map(item => new BuiltinSymbol(item)));
        const byName = new Map<string, BuiltinSymbol>();
        const semantic = new Map<string, RslSymbol>();
        for (const item of this.items) {
            const key = normalizeIdentifier(item.name);
            byName.set(key, item);
            semantic.set(key, item.toRslSymbol());
        }
        this.byName = byName;
        this.semanticByName = semantic;
        this.completionCache = Object.freeze(
            this.items.map(item => Object.freeze(item.completionItem))
        );
    }

    find(name: string): BuiltinSymbol | undefined {
        return this.byName.get(normalizeIdentifier(name));
    }

    findSymbol(name: string): RslSymbol | undefined {
        return this.semanticByName.get(normalizeIdentifier(name));
    }


    findClass(name: string): RslSymbol | undefined {
        const symbol = this.findSymbol(name);
        return symbol?.kind === CompletionItemKind.Class ? symbol : undefined;
    }

    /** Все встроенные имена в порядке каталога. */
    get symbols(): readonly BuiltinSymbol[] {
        return this.items;
    }

    get completionItems(): readonly CompletionItem[] {
        return this.completionCache;
    }

    get size(): number {
        return this.items.length;
    }
}

function parameterText(signature: string, name: string): string {
    const nameIndex = signature.toLowerCase().indexOf(name.toLowerCase());
    const open = signature.indexOf("(", nameIndex + name.length);
    if (open < 0) return "()";
    let depth = 0;
    for (let index = open; index < signature.length; index++) {
        const character = signature.charAt(index);
        if (character === "(") depth++;
        else if (character === ")" && --depth === 0) {
            return signature.substring(open, index + 1);
        }
    }
    return signature.substring(open);
}
