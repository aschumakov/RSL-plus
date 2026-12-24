import { CompletionItemKind, type WorkspaceEdit } from "vscode-languageserver";

import { collectRslCallSites } from "../analysis/callSiteFacts";
import { unseenNameOf } from "../analysis/callSiteResolution";
import {
    RslClassTree,
    type IRslClassPlace
} from "../analysis/imports/classTree";
import {
    isRslImporterNamePlace,
    RslImporterNames
} from "../analysis/imports/importerNames";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import { sameUri, uriKey } from "../core/identity/uriKey";
import { uriFileName } from "../core/uriFileName";
import { getDefaults } from "../defaults";
import {
    isAfterDot,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../parsing/lexer";
import {
    getScopeChain,
    isHiddenFromNestedScope,
    RSL_BUILTIN_URI,
    type RslScopeResolver
} from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

/** Сколько файлов смотреть за раз: после каждой порции виден первый отказ. */
const BATCH = 200;

/**
 * Место, где после переименования имя повело бы к другому объявлению.
 *
 * Переименованному обращению может помешать то, что стоит к нему ближе:
 * местная переменная, член класса, процедура модуля, подключённого раньше.
 * И наоборот, прежние обращения с новым именем может перехватить само
 * переименованное объявление: `Before` стала `Calc`, а рядом зовут `Calc` из
 * другого модуля.
 *
 * Правка для этого не выполняется: порядок поиска имён известен, и новое
 * объявление просто добавляется в него. Поэтому открыт файл или закрыт,
 * загружены ли его Import — ответ один.
 */
export async function findRslUsageConflict(
    index: WorkspaceIndex,
    referenceIndex: ReferenceIndex,
    resolver: RslScopeResolver,
    declarationUri: string,
    /** Начало имени в объявлении. */
    declaration: number,
    edit: WorkspaceEdit,
    newName: string,
    isCancelled: () => boolean = () => false
): Promise<string | undefined> {
    const owner = index.getModule(declarationUri);
    const target = owner && targetAt(owner, declaration);

    if (!target || normalizeIdentifier(target.symbol.name) ===
        normalizeIdentifier(newName)) {
        /* Сменился только регистр — конфликтовать не с чем. */
        return undefined;
    }

    const check = new RenameCheck(index, resolver, target, edit, newName);
    const early = check.withoutReading();

    if (early || isCancelled()) {
        return early;
    }

    const closed: string[] = [];

    for (const uri of check.files()) {
        const module = index.getModule(uri);

        if (!module?.isOpen) {
            closed.push(uri);
            continue;
        }

        const conflict = check.conflictIn(module);

        if (conflict) {
            return conflict;
        }
    }

    const read = async (
        name: string,
        uris: readonly string[]
    ): Promise<string | undefined> => {
        for (let from = 0; from < uris.length; from += BATCH) {
            for (const { uri, source } of await referenceIndex.findCandidates(
                normalizeIdentifier(name), uris.slice(from, from + BATCH),
                isCancelled
            )) {
                const conflict = isCancelled() ? undefined
                    : index.withTransientOpenModule(
                        uri, source, module => check.conflictIn(module)
                    );

                if (conflict) {
                    return conflict;
                }
            }
        }

        return undefined;
    };

    return await read(newName, closed) ||
        /* Нового имени в файле нет, но его класс наследует такой член. */
        await read(target.symbol.name, check.inheritingNewName(closed));
}

interface IRenameTarget {
    uri: string;
    symbol: RslSymbol;
    /** Начало имени в объявлении. */
    start: number;
    /** Области от модуля до той, где имя объявлено. */
    scopes: readonly RslSymbol[];
}

function targetAt(
    module: IIndexedModule,
    start: number
): IRenameTarget | undefined {
    const chain = getScopeChain(module.symbolTree, start);

    for (let at = chain.length - 1; at >= 0; at--) {
        const symbol = chain[at].children
            .find(child => child.selectionRange.start === start);

        if (symbol) {
            return {
                uri: module.uri, symbol, start, scopes: chain.slice(0, at + 1)
            };
        }
    }

    return undefined;
}

class RenameCheck {
    private readonly wanted: string;
    private readonly before: RslImporterNames;
    /** То же, но новое имя уже объявлено. */
    private readonly after: RslImporterNames;
    private readonly classes: RslClassTree;
    private readonly edited: ReadonlyMap<string, readonly {
        line: number; character: number;
    }[]>;
    private readonly isTopLevel: boolean;
    /** Класс, член которого переименовывают, и все его наследники. */
    private readonly heirs: readonly IRslClassPlace[];
    private readonly uris: readonly string[];

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly resolver: RslScopeResolver,
        private readonly target: IRenameTarget,
        edit: WorkspaceEdit,
        private readonly newName: string
    ) {
        const { symbol, scopes, uri } = target;
        const platform = resolver.platformModuleCatalog;

        this.wanted = normalizeIdentifier(newName);
        this.isTopLevel = scopes.length === 1;
        this.before = new RslImporterNames(index, platform);
        this.after = this.isTopLevel && !symbol.isPrivate
            ? new RslImporterNames(index, platform, { uri, name: newName })
            : this.before;
        this.classes = new RslClassTree(index, this.before);
        this.edited = new Map(Object.entries(edit.changes || {})
            .map(([file, edits]) =>
                [uriKey(file), edits.map(({ range }) => range.start)]));

        const path = classPathOf(scopes);

        this.heirs = path !== undefined && isClass(scopes[scopes.length - 1])
            ? this.classes.withDescendants([{ uri, path }]) : [];
        this.uris = Object.keys(edit.changes || {});
    }

    /** Что видно по каталогу, без чтения файлов. */
    withoutReading(): string | undefined {
        const [own] = this.heirs;

        /* Одноимённый член предка или наследника подменил бы этот. */
        for (const place of own
            ? [...this.classes.ancestors(own), ...this.heirs.slice(1)] : []) {
            const taken = this.classes.member(place, this.newName);

            if (taken) {
                return this.captured(taken.uri, taken.line);
            }
        }

        const owner = own && this.index.getModule(own.uri);

        if (owner && this.isBuiltinMember(owner, this.target.start)) {
            return this.captured(owner.uri, owner.lex.lineStarts
                .filter(start => start <= this.target.start).length - 1);
        }

        if (!this.isTopLevel) {
            return undefined;
        }

        for (const uri of this.uris) {
            if (sameUri(uri, this.target.uri)) {
                continue;
            }

            if (this.isTakenIn(uri)) {
                const [first] = this.edited.get(uriKey(uri)) || [];

                return this.captured(uri, first?.line ?? 0);
            }
        }

        return undefined;
    }

    /** Достанется ли переименованное имя в этом файле другому объявлению. */
    private isTakenIn(uri: string): boolean {
        const { uri: declared, symbol } = this.target;
        const owners = this.after.leadsFrom(uri, this.newName);
        const isGiven = !this.after.sees(uri, declared);

        if (
            /* Имя названо вместе с файлом: `ExecMacroFile`. */
            isGiven && !this.before.leadsTo(uri, symbol.name, declared) ||
            /* О своём объявлении файла скажут точнее, прочитав его. */
            owners.length === 1 && sameUri(owners[0], uri)
        ) {
            return false;
        }

        return owners.some(owner => !sameUri(owner, declared)) ||
            this.seesLibrary(uri) ||
            /* Имя от подключившего файла уступает встроенному. */
            isGiven && getDefaults().findSymbol(this.newName) !== undefined;
    }

    /** Файлы, где новое имя что-то меняет: правимые первыми. */
    files(): Iterable<string> {
        const result = new Map(this.uris.map(uri => [uriKey(uri), uri]));
        const others = this.after !== this.before
            ? this.after.besides(this.target.uri)
            : this.heirs.map(({ uri }) => uri);

        for (const uri of others) {
            if (!result.has(uriKey(uri))) {
                result.set(uriKey(uri), uri);
            }
        }

        return result.values();
    }

    /** Правимые файлы, где класс унаследовал член с новым именем. */
    inheritingNewName(uris: readonly string[]): string[] {
        const edited = uris.filter(uri => this.edited.has(uriKey(uri)));

        if (!this.isTopLevel || edited.length === 0) {
            return [];
        }

        const files = new Set(this.classes
            .withDescendants(this.classes.declaring(this.newName))
            .map(({ uri }) => uriKey(uri)));

        return edited.filter(uri => files.has(uriKey(uri)));
    }

    conflictIn(module: IIndexedModule): string | undefined {
        const { uri, start, scopes } = this.target;

        /* Модель закрытого файла короче: приватных объявлений в ней нет. */
        const twin = sameUri(module.uri, uri) &&
            getScopeChain(module.symbolTree, start)[scopes.length - 1]?.children
                .find(({ name, selectionRange }) =>
                    normalizeIdentifier(name) === this.wanted &&
                    selectionRange.start !== start);

        if (twin) {
            return `Имя ${twin.name} уже объявлено в ${uriFileName(uri)}`;
        }

        const renamed = new Set((this.edited.get(uriKey(module.uri)) || [])
            .map(({ line, character }) =>
                module.lex.lineStarts[line] + character));

        for (const offset of renamed) {
            const conflict = this.ofRenamed(module, offset);

            if (conflict) {
                return conflict;
            }
        }

        return this.ofExisting(module, renamed);
    }

    /** Не стоит ли к переименованному обращению что-то ближе. */
    private ofRenamed(
        module: IIndexedModule,
        offset: number
    ): string | undefined {
        const { tokens } = module.syntax;
        const at = lowerBoundTokenIndex(tokens, offset);
        const isOwn = sameUri(module.uri, this.target.uri);

        if (
            tokens[at]?.kind !== "identifier" || isAfterDot(tokens, at) ||
            isOwn && offset === this.target.start
        ) {
            return undefined;
        }

        const chain = getScopeChain(module.symbolTree, offset);
        const inside = this.isTopLevel
            ? isOwn ? 1 : 0
            : this.heirs.length > 0
                ? classDepth(chain) + 1
                : this.target.scopes.length;

        for (let depth = chain.length - 1; depth >= inside; depth--) {
            const taken = chain[depth].children.find(child =>
                normalizeIdentifier(child.name) === this.wanted && (
                    depth === chain.length - 1 || depth === 0 ||
                    !isHiddenFromNestedScope(chain[depth], child)
                ));

            if (taken) {
                return `Имя ${taken.name} уже объявлено там, где символ ` +
                    `используется: ${uriFileName(module.uri)}, строка ` +
                    String(tokens[at].line + 1);
            }
        }

        return this.isTopLevel && this.isInherited(module, chain, offset)
            ? this.captured(module.uri, tokens[at].line)
            : undefined;
    }

    /** Не достанется ли прежнее обращение переименованному объявлению. */
    private ofExisting(
        module: IIndexedModule,
        renamed: ReadonlySet<number>
    ): string | undefined {
        const isOwn = sameUri(module.uri, this.target.uri);

        if (!this.isTopLevel && this.heirs.length === 0) {
            /* Местное имя: проверено вместе с его областью. */
            return undefined;
        }

        const change = this.isTopLevel && !isOwn
            ? this.changeOf(module.uri) : "all";

        if (change === "none") {
            return undefined;
        }

        const { tokens, root } = module.syntax;
        const imports = root.children
            .filter(({ kind }) => kind === "ImportDeclaration");

        for (let at = 0; at < tokens.length; at++) {
            const token = tokens[at];

            if (
                token.kind !== "identifier" || renamed.has(token.start) ||
                normalizeIdentifier(token.value) !== this.wanted ||
                isAfterDot(tokens, at) ||
                change === "importers" && !isRslImporterNamePlace(tokens, at) ||
                imports.some(({ start, end }) =>
                    start <= token.start && token.start < end)
            ) {
                continue;
            }

            if (this.isCaptured(module, token.start)) {
                return this.captured(module.uri, token.line);
            }
        }

        if (!this.isTopLevel) {
            return undefined;
        }

        /* `ExecMacro("Calc")`: имя строкой ищется так же, но без областей. */
        const site = collectRslCallSites(tokens).find(item =>
            item.kind !== "call" && item.kind !== "method" &&
            unseenNameOf(item) !== undefined &&
            normalizeIdentifier(item.targetName) === this.wanted &&
            !renamed.has(item.start));

        return site && this.captured(
            module.uri,
            tokens[lowerBoundTokenIndex(tokens, site.start)]?.line ?? 0
        );
    }

    private isCaptured(module: IIndexedModule, offset: number): boolean {
        const chain = getScopeChain(module.symbolTree, offset);
        const found = this.resolver
            .resolveAt(module.uri, module.symbolTree, offset);
        const isOwn = found !== undefined && sameUri(found.uri, module.uri);

        if (this.isTopLevel) {
            return found
                ? !isOwn && !this.isMember(found)
                : !this.isInherited(module, chain, offset);
        }

        const depth = classDepth(chain);
        const path = classPathOf(chain);

        return path !== undefined && this.heirs.some(heir =>
            sameUri(heir.uri, module.uri) &&
            normalizeIdentifier(heir.path) === normalizeIdentifier(path)) &&
            !(isOwn && chain.slice(depth).some(scope =>
                scope.children.includes(found.symbol)));
    }

    private isMember({ uri, symbol }: {
        uri: string; symbol: RslSymbol;
    }): boolean {
        if (uri === RSL_BUILTIN_URI) {
            return getDefaults().findSymbol(symbol.name)?.id !== symbol.id;
        }

        const tree = this.index.getModule(uri)?.symbolTree;

        return tree !== undefined &&
            !tree.children.some(({ id }) => id === symbol.id);
    }

    /** Наследует ли класс вокруг член с новым именем. */
    private isInherited(
        module: IIndexedModule,
        chain: readonly RslSymbol[],
        offset: number
    ): boolean {
        const path = classPathOf(chain);

        if (path === undefined) {
            return false;
        }

        /* Предки из проекта: каталог знает их и незагруженными. */
        return this.classes.ancestors({ uri: module.uri, path })
            .some(place => this.classes.member(place, this.newName)) ||
            this.isBuiltinMember(module, offset);
    }

    /** `Class (TBFile) Doc`: `Rewind` внутри него — метод TBFile. */
    private isBuiltinMember(module: IIndexedModule, offset: number): boolean {
        const found = this.resolver.resolveName(
            module.uri, module.symbolTree, this.newName, offset
        );

        return found?.uri === RSL_BUILTIN_URI && this.isMember(found);
    }

    /** Кому достаются обращения файла, где нового имени нет. */
    private changeOf(uri: string): "none" | "all" | "importers" {
        const before = this.before.leadsFrom(uri, this.newName);
        const after = this.after.leadsFrom(uri, this.newName);

        if (sameSet(before, after)) {
            return "none";
        }

        return this.after.sees(uri, this.target.uri) ? "all" : "importers";
    }

    /**
     * Видно ли файлу такое имя из каталога базовых макросов: в составе
     * проекта этих файлов нет, и кто ближе, по нему не сказать.
     */
    private seesLibrary(uri: string): boolean {
        return this.index.findImportedSymbols(uri, this.newName)
            .some(found => !this.index.catalog.has(found.uri));
    }

    private captured(uri: string, line: number): string {
        return `Имя ${this.newName} здесь уже занято: ${uriFileName(uri)}, ` +
            `строка ${line + 1} — после переименования обращение поведёт к ` +
            "другому объявлению";
    }
}

function isClass({ kind }: RslSymbol): boolean {
    return kind === CompletionItemKind.Class;
}

/** Место ближайшего класса в цепочке областей; нет — −1. */
function classDepth(chain: readonly RslSymbol[]): number {
    return chain.map(isClass).lastIndexOf(true);
}

/** Путь ближайшего класса: «Внешний.Вложенный». */
function classPathOf(chain: readonly RslSymbol[]): string | undefined {
    const names = chain.filter(isClass).map(({ name }) => name);

    return names.length > 0 ? names.join(".") : undefined;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length &&
        left.every(item => right.some(other => sameUri(item, other)));
}
