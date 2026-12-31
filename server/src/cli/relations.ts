import * as fs from "fs";

import { pathToUri, uriToPath } from "../core/identity/filePath";
import { rslOwnedDeclarations } from "../analysis/declarationPath";
import type { RslImporterNames } from "../analysis/imports/importerNames";
import type { RslProjectLinks } from "../analysis/projectLinks";
import type {
    IRslDeclarationDescriptor
} from "../analysis/declarationExtractor";
import type { RslProjectAnalysis } from "../application/projectAnalysis";
import type { RslReferenceGraph } from "../analysis/referenceGraph";
import type { IChangedFile } from "./changedFiles";
import { splitRslParameters } from "../language/argumentList";
import { signature } from "./declarations";
import {
    FILES_READ,
    lostMacroFileCalls,
    lostMemberCalls,
    type ICallPlace,
    type ILostCalls,
    type ILostName
} from "./lostCalls";
import { memberMentions, orphanCalls } from "./orphanCalls";
import type { IRslFolderScope } from "./queryArguments";
import { newProblems } from "./changeProblems";
import { uriKey, type UriKey } from "../core/identity/uriKey";
import { decodeRslSourceText } from "../core/textDecoding";
import { normalizeIdentifier } from "../parsing/lexer";

import type { IRslCatalogSymbol } from "../indexing/workspaceCatalog";
import type { RslSymbol } from "../symbols/rslSymbol";
import {
    readDeclarationsOf,
    readFullDeclarations,
    type RslCliCatalog
} from "../indexing/projectCatalog";
import { addToGroup } from "../core/groups";

/**
 * Связи процедур: кого зовёт, кто зовёт, что заденет правка.
 *
 * Отвечает граф ссылок, полный: см. ReferenceSession.completeGraph.
 */
export interface IRslRelationContext {
    catalog: RslCliCatalog;
    project: RslProjectAnalysis;
    graph: RslReferenceGraph;
}

/** Процедура, класс или код модуля вне процедур. */
interface IPlace {
    uri: string;
    id: string;
    parameters?: number;
}

/** Процедура, которой другие файлы больше не видят: удалена или закрыта. */
interface ILost {
    file: string;
    name: string;
    was: string;
    /** Класс, если это метод. */
    container: string;
    /** Базовые классы его класса: прежний и нынешний. */
    bases: string[];
    /** И раньше была видна только своему файлу. */
    isPrivate: boolean;
    /** Осталась в файле, но закрыта от других. */
    isHidden: boolean;
}

/** Чьё объявление досталось вызовам вместо прежнего. */
interface IRedirected {
    owner: string;
    calls: ICallPlace[];
}

interface ICall extends ICallPlace {
    from: string;
    args: number;
}

/** Дальше цепочка вызовов не раскручивается: правка заденет «почти всё». */
const IMPACT_LIMIT = 3000;
const CALLEES_SHOWN = 12;
/** Строк дерева вызовов: больше — уже не обзор, а выписка проекта. */
const TREE_SHOWN = 80;
const CALLERS_SHOWN = 8;
const CHANGED_CALLERS_SHOWN = 4;
const NOT_VISIBLE =
    "вызовы из ядра RS-Bank и по имени, собранному на ходу, не видны";

export class RslRelations {
    private readonly declarations = new Map<
        string, ReturnType<typeof readFullDeclarations>
    >();

    private readonly names: RslImporterNames;
    private readonly links: RslProjectLinks;
    /** Ответы reachOf: у процедур одного файла они общие. */
    private readonly reaches = new Map<string, (from: string) => boolean>();

    constructor(private readonly context: IRslRelationContext) {
        this.names = context.project.importerNames();
        this.links = context.project.links(context.graph);
    }

    /** Кого зовёт и кто зовёт: добавка к тексту процедуры. */
    around(file: string, offset: number): string[] {
        const place = this.placeAt(file, offset);

        if (!place) {
            return [];
        }

        const called = new Map<string, string>();
        let known = 0;

        for (const link of this.links.from(place.uri)) {
            const target = { uri: link.uri, id: link.symbolId };
            const key = keyOf(target);

            if (
                !isInside(link.from, place.id) || !isCallable(link.symbolId) ||
                key === keyOf(place) || called.has(key)
            ) {
                continue;
            }

            known++;

            if (called.size < CALLEES_SHOWN) {
                called.set(key, this.describe(target));
            }
        }

        const calls = this.callsOf([place]);
        const result: string[] = [];

        if (called.size > 0) {
            result.push(
                "зовёт процедуры проекта: " + known,
                ...[...called.values()].map(line => "  " + line)
            );

            if (known > called.size) {
                result.push("  … ещё " + (known - called.size));
            }
        }

        result.push(...this.callers(calls), ...this.orphans(place, calls));

        return result;
    }

    /**
     * Дерево вызовов вниз на depth уровней: «что делает макрос X».
     *
     * Агент иначе читает процедуру, потом по одной каждую вызванную, и так
     * на каждом уровне. Здесь — подписи всех вызываемых процедур проекта
     * одним ответом; повтор не раскрывается второй раз.
     */
    tree(file: string, offset: number, depth: number): string[] {
        const root = this.placeAt(file, offset);

        if (!root) {
            return [];
        }

        const seen = new Set<string>([keyOf(root)]);
        const lines: string[] = [];
        let shown = 0;
        let cut = 0;
        const walk = (place: IPlace, level: number): void => {
            const called = new Map<string, IPlace>();

            for (const link of this.links.from(place.uri)) {
                const target = { uri: link.uri, id: link.symbolId };
                const key = keyOf(target);

                if (
                    isInside(link.from, place.id) && isCallable(link.symbolId) &&
                    key !== keyOf(place)
                ) {
                    called.set(key, target);
                }
            }

            for (const [key, target] of called) {
                if (shown >= TREE_SHOWN) {
                    cut++;
                    continue;
                }

                const again = seen.has(key);

                shown++;
                seen.add(key);
                lines.push("  ".repeat(level) + this.describe(target) +
                    (again ? "  // см. выше" : ""));

                if (!again && level < depth) {
                    walk(target, level + 1);
                }
            }
        };

        walk(root, 1);

        return [
            "дерево вызовов, уровней " + depth + ": процедур проекта " +
                (seen.size - 1) + (cut > 0 ? ", не показано " + cut : ""),
            ...lines,
            ...(cut > 0 ? ["  … уменьшите tree или спросите ветку отдельно"] : [])
        ];
    }

    /** Кто зовёт: счёт, папки и первые места. */
    private callers(calls: readonly ICall[], limit = CALLERS_SHOWN): string[] {
        if (calls.length === 0) {
            return ["из проекта не зовут; " + NOT_VISIBLE];
        }

        const files = new Set(calls.map(call => uriKey(call.uri)));
        const shown = calls.slice(0, limit);

        return [
            "зовут: мест " + calls.length + " в файлах " + files.size +
                " (" + this.folders(calls) + ")",
            ...shown.map(call => "  " + this.placeText(call)),
            ...(calls.length > shown.length
                ? ["  … ещё " + (calls.length - shown.length) +
                    " — refs или rsl_usages"]
                : [])
        ];
    }

    /** Вызовы этого имени, которые нельзя приписать никому. */
    private orphans(
        place: IPlace,
        calls: readonly ICall[],
        inside?: IRslFolderScope
    ): string[] {
        const names = namesOf(place.id);
        const { catalog } = this.context;

        if (!isCallable(place.id)) {
            return [];
        }

        return names.length === 1
            ? orphanCalls(catalog, this.links, names[0], inside)
            : memberMentions(
                catalog, this.links, place.uri, names[names.length - 1],
                calls.map(call => call.uri), inside
            );
    }

    /** Что заденет правка: вызовы напрямую и через другие процедуры. */
    impact(
        file: string,
        declaration: IRslDeclarationDescriptor,
        limit: number,
        inside?: IRslFolderScope
    ): { summary: string[]; lines: string[] } {
        const place = this.placeAt(file, declaration.selectionStart);

        if (!place) {
            return { summary: ["объявление не найдено в файле"], lines: [] };
        }

        const seen = new Set([keyOf(place)]);
        const levels: Array<Array<{ call: ICall; via: IPlace }>> = [];
        let front: IPlace[] = [place];
        let capped = false;

        while (front.length > 0 && !capped) {
            const next: IPlace[] = [];
            const level: Array<{ call: ICall; via: IPlace }> = [];

            for (const target of front) {
                for (const call of this.callsOf([target])) {
                    const caller = { uri: call.uri, id: call.from };
                    const known = seen.has(keyOf(caller));

                    if (levels.length === 0 || !known) {
                        level.push({ call, via: target });
                    }

                    if (known) {
                        continue;
                    }

                    seen.add(keyOf(caller));

                    /* Код модуля сам никто по имени не зовёт. */
                    if (isCallable(caller.id)) {
                        next.push(caller);
                    }
                }
            }

            if (level.length > 0) {
                levels.push(level);
            }

            front = next;
            capped = seen.size > IMPACT_LIMIT;
        }

        const direct = (levels[0] || []).map(item => item.call);
        const indirect = levels.slice(1).flat().map(item => item.call);
        const all = [...direct, ...indirect];
        const declared = place.parameters || 0;
        const summary = [
            "напрямую: мест " + direct.length + ", процедур " +
                countPlaces(direct) + ", файлов " + countFiles(direct) +
                "; через них ещё процедур " + countPlaces(indirect) +
                ", файлов " + countFiles(indirect) +
                (levels.length > 1 ? " (цепочка до " + levels.length + ")" : "") +
                (capped ? "; цепочка прервана: задето почти всё" : "")
        ];

        if (all.length > 0) {
            summary.push("по папкам: " + this.folders(all));
        }

        if (isMacro(place.id) && direct.length > 0) {
            summary.push(
                "параметров объявлено " + declared + ", передают: " +
                countArguments(direct)
            );
        }

        summary.push(...this.orphans(place, direct, inside), NOT_VISIBLE);

        const lines: string[] = [];
        let hidden = 0;

        levels.forEach((level, depth) => {
            const byFile = new Map<string, Array<{ call: ICall; via: IPlace }>>();

            for (const item of level) {
                const name = this.relative(item.call.uri);

                if (inside && !inside.includes(name)) {
                    continue;
                }

                addToGroup(byFile, name, item);
            }

            for (const [name, items] of byFile) {
                if (lines.length >= limit) {
                    hidden++;
                    continue;
                }

                lines.push("[" + (depth + 1) + "] " + name + ": " +
                    items.map(({ call, via }) => (call.line + 1) + " " +
                        this.nameOf({ uri: call.uri, id: call.from }) +
                        (depth > 0 ? " → " + this.nameOf(via) : "") +
                        (depth === 0 && isMacro(place.id) &&
                            call.args >= 0 && call.args !== declared
                            ? " (аргументов " + call.args + ")"
                            : "")
                    ).join(", "));
            }
        });

        if (hidden > 0) {
            lines.push("… ещё строк " + hidden + ": сузьте folder");
        }

        return { summary, lines };
    }

    /** Процедуры, изменённые относительно ревизии, и кто их зовёт. */
    changes(
        revision: string,
        changed: readonly IChangedFile[]
    ): { summary: string[]; lines: string[] } {
        const { catalog } = this.context;
        const { count, lines } = this.changedProcedures(changed, false);
        const problems = newProblems(
            catalog.contextRoot,
            catalog.libraryPaths,
            changed,
            file => catalog.relative(file),
            catalog
        );

        return {
            summary: [
                "относительно " + revision + " изменено файлов .mac и .inc: " +
                    changed.length + ", процедур: " + count,
                ...(problems.summary
                    ? ["проверка изменённых файлов" + problems.summary]
                    : []),
                NOT_VISIBLE
            ],
            lines: [...problems.lines, ...lines]
        };
    }

    /** Другие параметры, закрытые, удалённые и новые: кого это задело. */
    changedSignatures(file: string, before: string): string[] {
        return this.changedProcedures([{ file, before }], true).lines;
    }

    /**
     * То же, но лишь оставшееся: вызовы без объявления, доставшиеся другому
     * и с прежним числом аргументов.
     */
    openSignatures(file: string, before: string): string[] {
        return this.changedProcedures([{ file, before }], true, true).lines;
    }

    private changedProcedures(
        changed: readonly IChangedFile[],
        /** Тело чужих вызовов не ломает. */
        onlySignatures: boolean,
        /** Только вызовы, которые ещё не поправили. */
        onlyOpen = false
    ): { count: number; lines: string[] } {
        const { catalog } = this.context;
        const lines: string[] = [];
        const lost: ILost[] = [];
        let count = 0;

        for (const { file, before } of changed) {
            const name = catalog.relative(file);
            const now = fs.existsSync(file)
                ? readFullDeclarations(file)
                : undefined;
            const old = procedures(before === undefined
                ? undefined
                : readDeclarationsOf(before));
            const current = procedures(now);

            const added: string[] = [];

            for (const [key, item] of current) {
                const was = old.get(key);

                if (was && was.text === item.text) {
                    continue;
                }

                count++;

                const title = signature(
                    item.declaration, item.container
                );
                const before = was && signature(
                    was.declaration, was.container
                );

                if (onlySignatures && was && before === title) {
                    continue;
                }

                if (was && isHidden(item) && !isHidden(was)) {
                    lost.push(lostOf(file, was, true, old, current));
                }

                const place = this.placeAt(file, item.declaration.selectionStart);
                const calls = place ? this.callsOf([place]) : [];
                const line = item.declaration.startLine + 1;

                if (onlyOpen) {
                    const given = splitRslParameters(
                        item.declaration.parameterText || ""
                    ).length;

                    if (was && calls.some(({ args }) =>
                        args >= 0 && args !== given)) {
                        lines.push(
                            `${name}:${line}  ${title}  // было: ${before}`,
                            "  передают параметров: " + countArguments(calls)
                        );
                    }

                    continue;
                }

                const foreign = calls.filter(call =>
                    uriKey(call.uri) !== uriKey(pathToUri(file)));

                /* Новую зовут лишь из своего же файла: задеть ей некого. */
                if (!was && foreign.length === 0) {
                    added.push(line + " " + item.declaration.name);
                    continue;
                }

                /* Открытое имя могло забрать вызовы у одноимённого. */
                const rivals = item.container || isHidden(item) ||
                    was && !isHidden(was) || foreign.length === 0
                    ? []
                    : this.rivalsOf(item.declaration.name, file);

                if (!was && onlySignatures && rivals.length === 0) {
                    continue;
                }

                lines.push(
                    name + ":" + line + "  " + title + (was
                        ? before === title ? "" : "  // было: " + before
                        : "  // новая"),
                    ...was && before !== title && calls.length > 0
                        ? ["  передают параметров: " + countArguments(calls)]
                        : [],
                    ...rivals.length > 0
                        ? ["  одноимённые есть и в " + rivals.join(", ") +
                            ": вызовы могли идти туда"]
                        : [],
                    ...this.callers(calls, CHANGED_CALLERS_SHOWN).map(text =>
                        "  " + text.replace("; " + NOT_VISIBLE, ""))
                );
            }

            if (added.length > 0 && !onlySignatures) {
                lines.push(name + "  // новые, из других файлов не зовут: " +
                    added.join(", "));
            }

            for (const [key, item] of old) {
                if (!current.has(key)) {
                    count++;
                    lost.push(lostOf(file, item, false, old, current));
                }
            }

            if (!onlySignatures && before !== undefined && now && outside(old, before) !==
                outside(current, now.source)) {
                lines.push(name + "  // изменён код вне процедур и классов");
            }
        }

        return {
            count,
            lines: [...lines, ...this.lostCalls(lost, changed, onlyOpen)]
        };
    }

    /** Что стало с вызовами удалённого и закрытого. */
    private lostCalls(
        lost: readonly ILost[],
        changed: readonly IChangedFile[],
        onlyOpen: boolean
    ): string[] {
        const lines: string[] = [];
        const clean = new Map<string, string[]>();
        const isClassLost = new Set(lost.filter(item => !item.container)
            .map(item => item.file + "\n" + normalizeIdentifier(item.name)));
        /* Нет и самого класса — о вызовах скажет он. */
        const methods = lost.filter(item => item.container && !isClassLost
            .has(item.file + "\n" + normalizeIdentifier(item.container)));
        /* ExecMacroFile запускает и закрытую. */
        const removed = lost.filter(item => !item.container && !item.isHidden);
        const names = new Map([...methods, ...removed]
            .map(item => [item, this.lostName(item)]));
        const calls = new Map([
            ...lostMacroFileCalls(
                this.context, removed.map(item => names.get(item)!)
            ),
            ...methods.length === 0 ? [] : lostMemberCalls(
                this.context, methods.map(item => names.get(item)!),
                new Map<UriKey, string | undefined>(
                    changed.map(({ file, before }) =>
                        [uriKey(pathToUri(file)), before])
                )
            )
        ]);

        for (const item of lost) {
            const name = this.context.catalog.relative(item.file);
            const known = names.get(item);
            const found = known && calls.get(known);
            const left = byPlace([
                ...item.container ? [] : this.unresolved(item),
                ...found?.missing || []
            ]);
            const details = [
                ...left.length > 0
                    ? ["остались вызовы без объявления: " + this.countOf(left)]
                    : [],
                ...item.container ? [] : this.redirected(item)
                    .map(({ owner, calls }) => "теперь зовут одноимённую из " +
                        this.relative(owner) + ": " + this.countOf(calls)),
                ...found ? this.otherCalls(item, found) : []
            ];

            if (details.length > 0) {
                lines.push(
                    name + (item.container
                        ? item.isHidden
                            ? "  // закрыт метод: " : "  // удалён метод: "
                        : item.isHidden
                            ? "  // закрыта от других файлов: "
                            : "  // удалена: ") + item.was,
                    ...details.map(line => "  " + line)
                );
            } else if (!item.isHidden && !onlyOpen) {
                /* Закрытая уже названа строкой «было». */
                clean.set(name, [
                    ...(clean.get(name) || []),
                    item.was.replace(/\(.*/u, "")
                ]);
            }
        }

        for (const [name, items] of clean) {
            lines.push(name + "  // удалены, вызовов не осталось: " +
                items.join(", "));
        }

        return lines;
    }

    /** Вызовы, которые достались другому или ведут неизвестно куда. */
    private otherCalls(
        item: ILost,
        { moved, unknown, isUnchecked }: ILostCalls
    ): string[] {
        if (isUnchecked) {
            return ["вызовы не проверены: ." + item.name +
                ` встречается больше чем в ${FILES_READ} файлах`];
        }

        const lines = moved.map(({ uri, symbolId, isGuess, calls }) => (symbolId
            ? "теперь зовут " + this.nameOf({ uri, id: symbolId }) + " из "
            : "ExecMacroFile возьмёт одноимённую из ") + this.relative(uri) +
            ": " + this.countOf(byPlace(calls)) + (isGuess
                ? " (звали ли раньше удалённое, точно не видно)" : ""));

        if (unknown.length > 0) {
            lines.push((item.container
                ? "остались обращения ." + item.name + ", чей класс по коду " +
                    "не виден или метода в нём нет: "
                : "куда теперь попадёт ExecMacroFile, по коду не видно: ") +
                this.countOf(byPlace(unknown)));
        }

        return lines;
    }

    private lostName(item: ILost): ILostName {
        const { catalog } = this.context.project.index;
        const bases = new Set(item.bases);

        for (const base of bases) {
            for (const { baseClassName } of catalog.findByName(base)) {
                if (baseClassName) {
                    bases.add(normalizeIdentifier(baseClassName));
                }
            }
        }

        return {
            uri: pathToUri(item.file),
            name: normalizeIdentifier(item.name),
            container: normalizeIdentifier(item.container),
            bases,
            isFileGone: !fs.existsSync(item.file),
            /* Закрытый метод виден и наследнику из другого файла. */
            sees: this.reachOf(item.container
                ? { ...item, isPrivate: false } : item)
        };
    }

    /** Вызовы утраченной процедуры, которые теперь никуда не ведут. */
    private unresolved(item: ILost): ICall[] {
        const name = normalizeIdentifier(item.name);
        const reached = this.reachOf(item);

        return byPlace(this.context.graph.unseenLinks(name)
            .filter(link => reached(link.uri))
            .filter(link => this.names.ownersOf(link.uri, name).length === 0));
    }

    /**
     * Вызовы утраченной процедуры, которые молча достались одноимённой.
     *
     * Прежний ответ считают те же правила Import, будто имя в файле ещё
     * объявлено: кому оно досталось бы тогда, у того вызов и отобрали.
     */
    private redirected(item: ILost): IRedirected[] {
        const { project } = this.context;
        const uri = pathToUri(item.file);
        const name = normalizeIdentifier(item.name);
        const namesakes = this.namesakesOf(name, item.file);

        if (namesakes.length === 0) {
            return [];
        }

        const reached = this.reachOf(item);
        const before = project.importerNames({ uri, name });

        return namesakes
            .map(({ uri: owner, symbolId }) => ({
                owner,
                calls: byPlace(this.links.to(owner, symbolId)
                    .filter(call => reached(call.uri))
                    .filter(call => before.leadsFrom(call.uri, name)
                        .some(target => uriKey(target) === uriKey(uri))))
            }))
            .filter(({ calls }) => calls.length > 0);
    }

    /** Из каких файлов утраченную процедуру было видно. */
    private reachOf(item: ILost): (from: string) => boolean {
        const uri = pathToUri(item.file);
        const key = [item.isPrivate, item.isHidden, uri].join(" ");
        let reach = this.reaches.get(key);

        if (!reach) {
            const visible = new Set<string>(
                item.isPrivate ? [] : this.context.graph.dependentsOf(uri)
            );

            if (!item.isHidden) {
                visible.add(uriKey(uri));
            }

            reach = from => visible.has(uriKey(from)) ||
                !item.isPrivate && uriKey(from) !== uriKey(uri) &&
                this.names.isBeside(from, visible);
            this.reaches.set(key, reach);
        }

        return reach;
    }

    /** Открытые одноимённые процедуры и классы других файлов. */
    private namesakesOf(name: string, file: string): IRslCatalogSymbol[] {
        const own = uriKey(pathToUri(file));

        return this.context.project.index.catalog.findByName(name)
            .filter(item => !item.container && !item.isPrivate &&
                isCallable(item.symbolId) && uriKey(item.uri) !== own);
    }

    private rivalsOf(name: string, file: string): string[] {
        return this.namesakesOf(name, file).slice(0, CHANGED_CALLERS_SHOWN)
            .map(({ uri }) => this.relative(uri));
    }

    private countOf(calls: readonly ICallPlace[]): string {
        return calls.length + ": " + calls.slice(0, CALLERS_SHOWN)
            .map(call => this.relative(call.uri) + ":" + (call.line + 1))
            .join(", ") + (calls.length > CALLERS_SHOWN ? ", …" : "");
    }

    private callsOf(places: readonly IPlace[]): ICall[] {
        return byPlace(places.flatMap(place =>
            this.links.to(place.uri, place.id)));
    }

    /** Символ по месту его имени: так же его видит и граф. */
    private placeAt(file: string, offset: number): IPlace | undefined {
        const uri = pathToUri(file);
        const source = decodeRslSourceText(fs.readFileSync(file));
        let place: IPlace | undefined;

        this.context.project.index.withTransientOpenModule(uri, source, module => {
            const visit = (symbol: RslSymbol): void => {
                for (const child of symbol.children) {
                    if (child.selectionRange.start === offset) {
                        place = {
                            uri,
                            id: child.id,
                            parameters: child.children
                                .filter(item => item.isParameter).length
                        };
                    }

                    visit(child);
                }
            };

            visit(module.symbolTree);
        });

        return place;
    }

    private placeText(call: ICall): string {
        return this.relative(call.uri) + ":" + (call.line + 1) + "  " +
            this.nameOf({ uri: call.uri, id: call.from }) +
            (call.args >= 0 ? " (аргументов " + call.args + ")" : "");
    }

    /** Объявление строкой с параметрами; не нашлось — хотя бы имя. */
    private describe(place: IPlace): string {
        const found = this.declarationOf(place);

        return this.relative(place.uri) + (found
            ? ":" + (found.declaration.startLine + 1) + "  " +
                signature(found.declaration, found.container)
            : "  " + this.nameOf(place));
    }

    private nameOf(place: IPlace): string {
        const names = namesOf(place.id);

        if (names.length === 0) {
            return "(код модуля)";
        }

        const found = this.declarationOf(place);

        return found
            ? (found.container ? found.container.name + "." : "") +
                found.declaration.name
            : names.join(".");
    }

    private declarationOf(place: IPlace): {
        declaration: IRslDeclarationDescriptor;
        container?: { name: string };
    } | undefined {
        const file = uriToPath(place.uri);

        if (!this.declarations.has(file)) {
            this.declarations.set(file, readFullDeclarations(file));
        }

        const record = this.declarations.get(file);
        const names = namesOf(place.id);
        let items = record?.declarations || [];
        let container: IRslDeclarationDescriptor | undefined;

        for (let at = 0; at < names.length; at++) {
            const found = items.find(item =>
                normalizeIdentifier(item.name) === names[at]);

            if (!found) {
                return undefined;
            }

            if (at === names.length - 1) {
                return { declaration: found, container };
            }

            container = found;
            items = found.children;
        }

        return undefined;
    }

    private folders(calls: readonly ICall[]): string {
        const counts = new Map<string, number>();

        for (const call of calls) {
            const name = this.relative(call.uri);
            const folder = name.includes("/") ? name.split("/")[0] : ".";

            counts.set(folder, (counts.get(folder) || 0) + 1);
        }

        return [...counts].sort((left, right) => right[1] - left[1])
            .map(([folder, count]) => folder + " " + count).join(", ");
    }

    private relative(uri: string): string {
        return this.context.catalog.relative(uriToPath(uri));
    }
}

function byPlace<T extends { uri: string; line: number }>(links: T[]): T[] {
    return links.sort((left, right) =>
        left.uri < right.uri ? -1 : left.uri > right.uri ? 1
            : left.line - right.line);
}

const keyOf = (place: IPlace): string => uriKey(place.uri) + "\n" + place.id;

/** Макрос, метод или класс: см. виды в rslSymbol (3, 2, 7). */
const isCallable = (id: string): boolean => /\/[237]:[^/]*$/u.test(id);
const isMacro = (id: string): boolean => /\/[23]:[^/]*$/u.test(id);
const isInside = (id: string, owner: string): boolean =>
    id === owner || id.startsWith(owner + "/");

/** Имена из id символа: module/7:класс/2:метод. */
function namesOf(id: string): string[] {
    return id.split("/").slice(1).map(part => part
        .slice(part.indexOf(":") + 1)
        .replace(/#\d+$/u, ""));
}

const countFiles = (calls: readonly ICall[]): number =>
    new Set(calls.map(call => uriKey(call.uri))).size;
const countPlaces = (calls: readonly ICall[]): number =>
    new Set(calls.map(call => keyOf({ uri: call.uri, id: call.from }))).size;

function countArguments(calls: readonly ICall[]): string {
    const counts = new Map<number, number>();

    for (const call of calls) {
        counts.set(call.args, (counts.get(call.args) || 0) + 1);
    }

    return [...counts].sort((left, right) => right[1] - left[1])
        .map(([args, count]) => (args < 0 ? "имя без скобок" : args) +
            " — мест " + count)
        .join(", ");
}

/**
 * Могла ли правка файла задеть чужие вызовы.
 *
 * Отвечает по одним объявлениям: граф ссылок нужен, только если могла.
 */
export function hasChangedSignatures(
    file: string,
    before: string,
    catalog: RslCliCatalog
): boolean {
    const now = procedures(readFullDeclarations(file));
    const old = procedures(readDeclarationsOf(before));

    return [...old].some(([key, was]) => {
        const item = now.get(key);

        return !item || signature(item.declaration, item.container) !==
            signature(was.declaration, was.container);
    }) || [...now].some(([key, item]) =>
        /* Новая забирает вызовы, только если такое имя уже где-то есть. */
        !old.has(key) && !item.container && !isHidden(item) &&
            isDeclaredElsewhere(catalog, item.declaration.name, file));
}

/** Есть ли у процедуры одноимённая в другом файле; модель не нужна. */
function isDeclaredElsewhere(
    catalog: RslCliCatalog,
    name: string,
    file: string
): boolean {
    const wanted = normalizeIdentifier(name);
    const own = uriKey(pathToUri(file));

    for (const found of [...catalog.allRecords(), ...catalog.libraryRecords()]) {
        if (uriKey(found.record.uri) !== own && found.record.declarations.some(item =>
            item.kind !== "variable" && item.visibility === "public" &&
            normalizeIdentifier(item.name) === wanted)) {
            return true;
        }
    }

    return false;
}

const isHidden = ({ declaration }: IProcedure): boolean =>
    ["private", "local"].includes(declaration.visibility || "");

const lostOf = (
    file: string,
    item: IProcedure,
    hidden: boolean,
    ...texts: ReadonlyArray<ReadonlyMap<string, IProcedure>>
): ILost => ({
    file,
    name: item.declaration.name,
    container: item.container?.name || "",
    bases: texts.flatMap(procedures => normalizeIdentifier(procedures.get(
        (item.container?.name || "").toLowerCase()
    )?.declaration.baseClassName || "") || []),
    /* Приватный метод зовут и наследники. */
    isPrivate: !item.container && isHidden(item),
    isHidden: hidden,
    was: signature(item.declaration, item.container)
});

interface IProcedure {
    declaration: IRslDeclarationDescriptor;
    container?: { name: string };
    text: string;
}

/** Процедуры и классы файла по имени; по тексту видно, изменились ли. */
function procedures(
    full: ReturnType<typeof readDeclarationsOf>
): Map<string, IProcedure> {
    const result = new Map<string, IProcedure>();
    const add = (
        declaration: IRslDeclarationDescriptor,
        container: string
    ): void => {
        const name = (container && container + ".") + declaration.name;
        let key = name.toLowerCase();

        while (result.has(key)) {
            key += "'";
        }

        result.set(key, {
            declaration,
            container: container ? { name: container } : undefined,
            /*
             * Private стоит до начала объявления, поэтому заголовок — тоже.
             * Методы класса сравниваются сами.
             */
            text: signature(declaration) + (declaration.kind === "class"
                ? ""
                : full!.source.slice(declaration.start, declaration.end)
                    .replace(/\r\n/gu, "\n"))
        });
    };

    for (const { declaration, container } of
        rslOwnedDeclarations(full?.declarations || [])) {
        if (declaration.kind !== "variable") {
            add(declaration, container);
        }
    }

    return result;
}

/** Текст файла без процедур и пустых мест. */
function outside(
    items: ReadonlyMap<string, IProcedure>,
    source: string
): string {
    let result = "";
    let at = 0;

    for (const { declaration } of [...items.values()].filter(item =>
        item.declaration.kind === "macro").sort((left, right) =>
        left.declaration.start - right.declaration.start)) {
        result += source.slice(at, Math.max(at, declaration.start));
        at = Math.max(at, declaration.end);
    }

    return (result + source.slice(at)).replace(/\s+/gu, "");
}
