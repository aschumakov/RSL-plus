/*
 * Не поведёт ли чей-то вызов после F2 к другому объявлению.
 *
 * Правки не выполняются: проверка идёт по нынешнему тексту и каталогу, в том
 * числе для закрытых файлов. Нашлось такое место — F2 отказывает и называет
 * файл и строку.
 */

import { CompletionItemKind, type WorkspaceEdit } from "vscode-languageserver";

import {
    collectRslCallSites,
    type IRslCallSite
} from "../analysis/callSiteFacts";
import { isRslOwnCall, unseenNameOf } from "../analysis/callSiteResolution";
import { findRslClassMember } from "../analysis/fastClassChain";
import {
    RslClassTree,
    type IRslClassPlace
} from "../analysis/imports/classTree";
import {
    isRslImporterNamePlace,
    RslImporterNames
} from "../analysis/imports/importerNames";
import {
    readRslAccessChain,
    type IRslAccessSegment
} from "../analysis/accessChain";
import { RslObjectDoubts } from "../analysis/objectTypeCertainty";
import type { ReferenceIndex } from "../analysis/referenceIndex";
import { isRslNameTakenByBuiltin } from "../builtins/takenNames";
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
import type {
    IIndexedModule,
    IIndexedSymbol,
    WorkspaceIndex
} from "../workspaceIndex";

const WITH = /\bwith\b/iu;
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
    isCancelled: () => boolean = () => false,
    /** Сюда — обращения, про которые не узнать, к нашему ли они члену. */
    unknown: IRslUnknownObject[] = []
): Promise<string | undefined> {
    const owner = index.getModule(declarationUri);
    const target = owner && targetAt(owner, declaration);

    if (!target || normalizeIdentifier(target.symbol.name) ===
        normalizeIdentifier(newName)) {
        /* Сменился только регистр — конфликтовать не с чем. */
        return undefined;
    }

    if (target.scopes.length === 1 && !target.symbol.isPrivate &&
        isRslNameTakenByBuiltin(newName)) {
        return `Имя ${newName} занято встроенной процедурой: без Private ` +
            "макрос не запустится, «переопределение идентификатора»";
    }

    const check = new RenameCheck(index, resolver, target, edit, newName);
    const early = check.withoutReading();

    if (early || isCancelled()) {
        return early;
    }

    const isOpen = (uri: string): boolean =>
        index.getModule(uri)?.isOpen === true;
    const files = [...check.files()];
    const beside = check.besidesClass();

    for (const uri of [...files, ...beside].filter(isOpen)) {
        const conflict = check.conflictIn(index.getModule(uri)!);

        if (conflict) {
            return conflict;
        }
    }

    const closed = files.filter(uri => !isOpen(uri));

    const read = async (
        name: string,
        uris: readonly string[],
        /** Файл без этого можно не разбирать. */
        mark = /(?:)/u
    ): Promise<string | undefined> => {
        for (let from = 0; from < uris.length; from += BATCH) {
            for (const { uri, source } of await referenceIndex.findCandidates(
                normalizeIdentifier(name), uris.slice(from, from + BATCH),
                isCancelled
            )) {
                const conflict = isCancelled() || !mark.test(source)
                    ? undefined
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

    const unseen = beside.filter(uri => !isOpen(uri));

    const conflict = await read(newName, closed) ||
        /* Нового имени в тексте нет, но файл видит его по-другому. */
        await read(target.symbol.name, check.suspects(closed)) ||
        await read(newName, unseen, WITH) ||
        await read(target.symbol.name, unseen);

    unknown.push(...check.unknown.values());
    return conflict;
}

/** Обращение к члену у объекта, класс которого неизвестен. */
export interface IRslUnknownObject {
    uri: string;
    /** С нуля. */
    line: number;
}

/**
 * Предупреждение о таких обращениях. F2 их не меняет: метод с тем же именем
 * бывает и у чужого класса. Но и молчать нельзя — вызов со старым именем
 * сломается при запуске.
 */
export function rslUnknownObjectsMessage(
    oldName: string,
    unknown: readonly IRslUnknownObject[]
): string {
    const shown = [...unknown]
        .sort((left, right) => left.uri < right.uri ? -1
            : left.uri > right.uri ? 1 : left.line - right.line)
        .slice(0, SHOWN_UNKNOWN)
        .map(({ uri, line }) => `${uriFileName(uri)}, строка ${line + 1}`)
        .join("; ");
    const rest = unknown.length - SHOWN_UNKNOWN;

    return `F2 не изменит обращения к ${oldName}, где класс объекта ` +
        `неизвестен (${unknown.length}). Проверьте их сами: ${shown}` +
        (rest > 0 ? ` и ещё ${rest}` : "");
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

/** Сколько мест называет предупреждение. */
const SHOWN_UNKNOWN = 5;

class RenameCheck {
    /** Файл читается и дважды, поэтому по месту. */
    readonly unknown = new Map<string, IRslUnknownObject>();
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
    /** Вызовы проверяемого файла: собираются раз на файл, а не на правку. */
    private sites?: {
        module: IIndexedModule;
        byStart: ReadonlyMap<number, IRslCallSite>;
    };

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

        const owner = own && this.inheritsOutside(own) &&
            this.index.getModule(own.uri);

        return owner
            ? this.captured(owner.uri, owner.lex.lineStarts
                .filter(start => start <= this.target.start).length - 1)
            : undefined;
    }

    /** Достанется ли переименованное имя в этом файле другому объявлению. */
    private isTakenIn(uri: string): boolean {
        const declared = this.target.uri;
        const owners = this.after.leadsFrom(uri, this.newName);

        return owners.some(owner => !sameUri(owner, declared)) ||
            this.seesLibrary(uri) ||
            /* Имя от подключившего файла уступает встроенному. */
            !this.after.sees(uri, declared) &&
                getDefaults().findSymbol(this.newName) !== undefined;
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

    /**
     * Правимые файлы, где новое имя уже занято или неоднозначно, хотя в
     * тексте его может и не быть: его даёт Import или базовый класс. Для члена
     * важно и то, чей объект лежит слева от точки.
     */
    suspects(uris: readonly string[]): string[] {
        return this.isTopLevel
            ? uris.filter(uri => this.edited.has(uriKey(uri)) && (
                this.isTakenIn(uri) || this.after.seesSeveral(uri, this.newName) ||
                this.classes.classesOf(uri).some(place => this.inherits(place))
            ))
            : uris.filter(uri => this.edited.has(uriKey(uri)));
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

        return this.ofMembers(module, renamed) ||
            this.ofExisting(module, renamed) || this.ofWith(module, renamed);
    }

    /**
     * Файлы, которые видят класс, но правке не нужны. С новым именем там
     * бывает `With (doc) Amount`, со старым — обращение, которое досталось
     * другому классу: см. ofMembers.
     */
    besidesClass(): string[] {
        return this.heirs.length === 0 ? [] : [...new Set(
            this.heirs.flatMap(({ uri }) => this.before.allImportersOf(uri))
        )].filter(uri => !this.edited.has(uriKey(uri)));
    }

    /**
     * Внутри With имя без точки — и член объекта, и внешнее имя. Что важнее,
     * неизвестно, поэтому новому имени там не должно мешать ни то ни другое.
     */
    private ofWith(
        module: IIndexedModule,
        renamed: ReadonlySet<number>
    ): string | undefined {
        if (!this.resolver.hasWith(module)) {
            return undefined;
        }

        const { tokens } = module.syntax;
        const place = tokens.find((token, at) =>
            token.kind === "identifier" && !isAfterDot(tokens, at) && (
                renamed.has(token.start)
                    ? this.isTakenInWith(module, token.start)
                    : normalizeIdentifier(token.value) === this.wanted &&
                        this.isCapturedInWith(module, token.start)));

        return place && this.captured(module.uri, place.line);
    }

    /** Есть ли у переименованного обращения сосед с новым именем. */
    private isTakenInWith(module: IIndexedModule, offset: number): boolean {
        const around = this.resolver
            .withMembersAt(module, offset, this.newName);

        return around !== undefined && (
            around.isUnknown || around.members.length > 0 ||
            this.heirs.length > 0 && this.isVisibleAt(module, offset)
        );
    }

    /** Достанется ли прежнее обращение ещё и переименованному. */
    private isCapturedInWith(module: IIndexedModule, offset: number): boolean {
        const isMember = this.heirs.length > 0;
        const around = this.resolver.withMembersAt(
            module, offset, isMember ? this.target.symbol.name : this.newName
        );

        if (!around || isMember) {
            return around !== undefined && (around.isUnknown ||
                around.members.some(member => this.isEdited(member)));
        }

        const { scopes, uri } = this.target;
        const isSeen = sameUri(module.uri, uri)
            ? getScopeChain(module.symbolTree, offset)[scopes.length - 1]?.id ===
                scopes[scopes.length - 1].id
            : this.isTopLevel && this.after.sees(module.uri, uri);

        return isSeen && (around.isUnknown || around.members.length > 0) &&
            !this.isVisibleAt(module, offset);
    }

    private isVisibleAt(module: IIndexedModule, offset: number): boolean {
        return this.resolver.resolveName(
            module.uri, module.symbolTree, this.wanted, offset
        ) !== undefined;
    }

    private isEdited({ uri, symbol }: IIndexedSymbol): boolean {
        const start = this.index.getDefinitionRange(uri, symbol)?.start;

        return start !== undefined && this.edited.get(uriKey(uri))?.some(item =>
            item.line === start.line && item.character === start.character
        ) === true;
    }

    /** Не стоит ли к переименованному обращению что-то ближе. */
    private ofRenamed(
        module: IIndexedModule,
        offset: number
    ): string | undefined {
        const { tokens } = module.syntax;
        const at = lowerBoundTokenIndex(tokens, offset);
        const isOwn = sameUri(module.uri, this.target.uri);

        if (tokens[at]?.start !== offset) {
            return this.ofRenamedString(module, offset);
        }

        if (
            tokens[at].kind !== "identifier" ||
            isOwn && offset === this.target.start
        ) {
            return undefined;
        }

        if (isAfterDot(tokens, at)) {
            /* Чей объект слева, проверяет ofMembers. */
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

        return this.isTopLevel && (
            this.isInherited(module, chain) ||
            !isOwn && this.isTakenIn(module.uri)
        )
            ? this.captured(module.uri, tokens[at].line)
            : undefined;
    }

    /**
     * `S.Save()`, а в S кладут объекты двух классов, и у обоих есть Save.
     * Правка относит обращение к одному из них, и на объекте другого класса
     * оно сломается — получило оно новое имя или осталось со старым.
     */
    private ofMembers(
        module: IIndexedModule, renamed: ReadonlySet<number>
    ): string | undefined {
        if (this.heirs.length === 0) {
            return undefined;
        }

        const doubts = new RslObjectDoubts(module, this.resolver);

        for (const { isInWith, line, objects, start } of
            this.memberPlaces(module)) {
            for (const chain of objects) {
                const isRenamed = renamed.has(start);

                if (!isRenamed && !isInWith &&
                    !this.isKnownMember(module, chain, start)) {
                    this.unknown.set(uriKey(module.uri) + ":" + String(start),
                        { uri: module.uri, line });
                }

                if (isRenamed && this.hasNewMember(module, chain, start)) {
                    return this.captured(module.uri, line);
                }

                const other = doubts.of(chain).classes.find(item =>
                    this.isHeir(item) ? !isRenamed
                        : isRenamed && this.hasOldMember(item));

                if (other) {
                    const { call, name } = chain[chain.length - 1];

                    return `В ${name}${call ? "()" : ""} бывает и объект ` +
                        `класса ${other.symbol.name}, а его ` +
                        `${this.target.symbol.name} ` + (isRenamed
                        ? "не переименуется" : "здесь останется со старым " +
                            "именем") +
                        `: ${uriFileName(module.uri)}, строка ${line + 1}`;
                }
            }
        }

        return undefined;
    }

    /** Обращения к члену со старым именем: через точку, внутри With и в R2M. */
    private memberPlaces(module: IIndexedModule): Array<{
        start: number;
        line: number;
        /** Имя без точки: чьё оно, решает ofWith. */
        isInWith: boolean;
        objects: ReadonlyArray<readonly IRslAccessSegment[]>;
    }> {
        const { tokens } = module.syntax;
        const old = normalizeIdentifier(this.target.symbol.name);
        const hasWith = this.resolver.hasWith(module);
        const lineAt = (offset: number): number =>
            tokens[lowerBoundTokenIndex(tokens, offset + 1) - 1].line;

        return [
            ...tokens.flatMap(({ kind, line, start, value }, at) =>
                kind !== "identifier" || normalizeIdentifier(value) !== old
                    ? []
                    : isAfterDot(tokens, at)
                        ? [{
                            start, line, isInWith: false,
                            objects: [readRslAccessChain(tokens, at - 1)]
                        }]
                        : hasWith ? [{
                            start, line, isInWith: true,
                            objects: this.resolver.withObjectsAt(module, start)
                        }] : []),
            ...[...this.sitesOf(module).values()].flatMap(site =>
                site.kind !== "r2m" || site.receiverOffset === undefined ||
                normalizeIdentifier(site.targetName) !== old ? [] : [{
                    start: site.start, line: lineAt(site.start),
                    isInWith: false,
                    objects: [readRslAccessChain(tokens, lowerBoundTokenIndex(
                        tokens, site.receiverOffset) + 1)]
                }])
        ];
    }

    private isHeir({ uri, symbol: { name } }: IIndexedSymbol): boolean {
        return this.heirs.some(heir => sameUri(heir.uri, uri) &&
            normalizeIdentifier(heir.path) === normalizeIdentifier(name));
    }

    /**
     * Известно ли, к чему ведёт обращение со старым именем: у класса такой
     * член есть, и он не наш. У библиотечного класса состав бывает неполным,
     * но нашего члена в нём нет точно.
     */
    private isKnownMember(
        module: IIndexedModule,
        chain: readonly IRslAccessSegment[],
        offset: number
    ): boolean {
        const owner = chain.length > 0 ? this.resolver.typeOfChain(
            module.uri, module.symbolTree, chain
        )?.found : undefined;

        return owner !== undefined && (owner.uri === RSL_BUILTIN_URI ||
            this.resolver.memberOf(
                module, owner, this.target.symbol.name, offset
            ) !== undefined);
    }

    /**
     * Есть ли у объекта член с новым именем. Наследников верхнего уровня уже
     * проверил withoutReading, а класс внутри Macro каталог не знает.
     */
    private hasNewMember(
        module: IIndexedModule,
        chain: readonly IRslAccessSegment[],
        offset: number
    ): boolean {
        const owner = chain.length > 0 ? this.resolver.typeOfChain(
            module.uri, module.symbolTree, chain
        )?.found : undefined;

        return owner !== undefined && this.resolver
            .memberOf(module, owner, this.newName, offset) !== undefined;
    }

    /** Есть ли у класса член с тем же старым именем — свой или от предка. */
    private hasOldMember({ uri, symbol }: IIndexedSymbol): boolean {
        const place = { uri, path: symbol.name };

        return [place, ...this.classes.ancestors(place)].some(item =>
            this.classes.member(item, this.target.symbol.name));
    }

    private sitesOf(module: IIndexedModule): ReadonlyMap<number, IRslCallSite> {
        if (this.sites?.module !== module) {
            this.sites = {
                module,
                byStart: new Map(collectRslCallSites(module.syntax.tokens)
                    .map(site => [site.start, site]))
            };
        }

        return this.sites.byStart;
    }

    /** Имя в строке: `ExecMacro("Calc")`; областей у него нет. */
    private ofRenamedString(
        module: IIndexedModule,
        offset: number
    ): string | undefined {
        const { tokens } = module.syntax;
        const site = this.sitesOf(module).get(offset);

        /* `ExecMacroFile("main.mac", "Old")` называет и файл. */
        return this.isTopLevel && !sameUri(module.uri, this.target.uri) &&
            site && unseenNameOf(site) !== undefined &&
            (this.isTakenIn(module.uri) ||
                this.after.seesSeveral(module.uri, this.newName))
            ? this.captured(
                module.uri, tokens[lowerBoundTokenIndex(tokens, offset) - 1].line
            )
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

        const isAmbiguous = this.isTopLevel &&
            this.after.seesSeveral(module.uri, this.newName) &&
            this.after.sees(module.uri, this.target.uri);

        if (change === "none" && !isAmbiguous) {
            return undefined;
        }

        const { tokens, root } = module.syntax;
        const imports = root.children
            .filter(({ kind }) => kind === "ImportDeclaration");

        for (let at = 0; at < tokens.length && change !== "none"; at++) {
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
        const site = [...this.sitesOf(module).values()].find(item =>
            item.kind !== "call" && item.kind !== "method" &&
            unseenNameOf(item) !== undefined &&
            normalizeIdentifier(item.targetName) === this.wanted &&
            !renamed.has(item.start) &&
            !isRslOwnCall(module, this.resolver, item.calleeOffset));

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
                : !this.isInherited(module, chain);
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
        { uri }: IIndexedModule,
        chain: readonly RslSymbol[]
    ): boolean {
        const path = classPathOf(chain);

        return path !== undefined && this.inherits({ uri, path });
    }

    /** По каталогу: он знает предков и в незагруженных файлах. */
    private inherits(place: IRslClassPlace): boolean {
        return this.classes.ancestors(place)
            .some(item => this.classes.member(item, this.newName)) ||
            this.inheritsOutside(place);
    }

    /** `Class (TBFile) Doc`: `Rewind` внутри него — метод TBFile. */
    private inheritsOutside(place: IRslClassPlace): boolean {
        return this.classes.outsideBases(place).some(({ uri, name }) =>
            findRslClassMember(name, this.newName, {
                resolver: this.resolver,
                uri,
                imports: this.index.catalog.importsOf(uri)
            }) !== undefined);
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
