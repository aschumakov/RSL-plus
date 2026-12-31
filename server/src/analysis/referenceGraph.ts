import * as fs from "fs";
import * as path from "path";

import { isRslIndexWritable } from "../core/indexDirectory";
import { pathListKey, uriKey, type UriKey } from "../core/identity/uriKey";
import { hashReferenceIdentifier } from "./referenceSourceFacts";
import {
    diffRslSurface,
    type IRslSurfaceChange
} from "./referenceSurface";

/**
 * Граф ссылок проекта: кто из файлов на какое объявление ссылается.
 *
 * Поиск использований без него разбирает все файлы, где встретилось имя.
 * Граф посчитан заранее в отдельном потоке (referenceGraphWorker), хранит
 * только ссылки МЕЖДУ файлами и отвечает без чтения и разбора.
 *
 * Правило одно: граф отвечает лишь за те файлы, в которых он уверен
 * (`answersFor`), остальные поиск разбирает как раньше. Поэтому неполный или
 * отставший граф делает ответ медленнее, но не меняет его.
 *
 * Ссылки файла F зависят от двух вещей: от его собственного текста и от того,
 * что видно через его Import. Первое — `changed`, второе — `surface`:
 * поменялся состав имён модуля — у файлов, которые его видят и где эти имена
 * встречаются, ссылки забываются.
 */

/** Одна ссылка из файла в чужое объявление. */
export interface IRslGraphLink {
    /** Где стоит ссылка. */
    uri: string;
    line: number;
    character: number;
    length: number;
    /** Процедура или класс, внутри которых она стоит: номер объявления. */
    from: string;
    /** Сколько аргументов передано; -1 — это не вызов. */
    args: number;
}

/** Ссылка со стороны того, кто ссылается. */
export interface IRslGraphTarget {
    uri: string;
    symbolId: string;
    line: number;
    character: number;
    from: string;
    args: number;
}

/** Ссылки одного файла в переносимом виде. */
export interface IRslGraphLinks {
    /** Файлы, куда ведут ссылки. */
    uris: string[];
    /** Номера объявлений: целей и объемлющих процедур. */
    ids: string[];
    /** По LINK_FIELDS чисел на ссылку: см. packRslGraphPlace. */
    data: number[];
}

/** Всё, что граф знает о файле. */
export interface IRslGraphFile {
    uri: string;
    mtimeMs: number;
    size: number;
    /** Хэш git, если файл был неизменённым: см. catalogStore. */
    blob?: string;
    /** Отпечаток содержимого: см. contentFingerprint. */
    fingerprint: string;
    /** Базовые имена модулей из Import, без .mac. */
    imports: string[];
    /** Базовые имена модулей, названных строкой. */
    mentions: string[];
    /** Что видно снаружи: см. referenceSurface. */
    surface: number[];
    /** Нет — ссылки устарели и ждут пересчёта. */
    links?: IRslGraphLinks;
}

/**
 * Модуль библиотеки, по которому разрешались имена проекта.
 *
 * Своих ссылок у него нет, а чужие от него зависят: поставку обновили — и
 * `Target()` ведёт в другой файл, хотя в проекте не изменилось ничего.
 */
export interface IRslGraphLibraryFile {
    uri: string;
    mtimeMs: number;
    size: number;
    imports: string[];
    surface: number[];
}

/** Модуль библиотеки сейчас; состав считают, только если он изменился. */
export interface IRslCurrentLibraryFile {
    uri: string;
    stamp: { mtimeMs: number; size: number };
    describe(): Pick<IRslGraphLibraryFile, "imports" | "surface">;
}

interface IGraphNode extends Omit<IRslGraphFile, "links"> {
    key: UriKey;
    links?: Int32Array;
}

interface IGraphManifest {
    version: number;
    files: number;
    /** Каталоги библиотек, с которыми разрешались имена. */
    libraries?: readonly string[];
}

export interface IRslReferenceGraphOptions {
    log?(message: string): void;
    buckets?: number;
    /**
     * Может ли файл содержать хоть одно из имён (хэши referenceSourceFacts).
     *
     * Без ответа любое изменение модуля забывало бы ссылки всех, кто его
     * видит, а у общих модулей это тысячи файлов.
     */
    mayContain?(
        uri: string,
        fingerprint: string,
        nameHashes: readonly number[]
    ): boolean;
    /** То, что видит файл, изменилось: чужие записи о нём тоже устарели. */
    onAffected?(uri: string): void;
}

export interface IRslReferenceGraphStats {
    files: number;
    /** Файлы, чьи ссылки посчитаны. */
    linked: number;
    links: number;
    /** Файлы, которые ещё не сверены с диском. */
    pending: number;
}

/** Цель: файл, объявление; откуда: процедура, строка, место, аргументы. */
const LINK_FIELDS = 6;
/*
 * 3: обращения к приватным членам базы из другого файла.
 * 4: private строкой выше объявления.
 * 5: имена, которых файл сам не видит: см. RSL_UNSEEN.
 * 7: члены после вызова и скобок, методы в R2M.
 * 9: ссылки на функции библиотек.
 * 10: сами модули библиотек — чтобы заметить обновление поставки.
 * 11: имена внутри With; ExecMacroFile с неизвестным файлом.
 * 15: предок открытого класса — закрытый класс того же файла.
 * 16: объект отдаёт закрытая процедура другого файла.
 */
const GRAPH_VERSION = 16;
/**
 * Цель имени, которого нет ни в файле, ни в его Import.
 *
 * Его даёт тот, кто подключил файл (см. RslImporterNames). Граф помнит только
 * само имя: чьё оно, зависит от чужих Import, и решается при вопросе.
 */
export const RSL_UNSEEN = "unseen:";
/** Процедура из ExecMacroFile, чей файл станет известен только при запуске. */
export const RSL_ANY_FILE = "any-file:";
/** Имя внутри With, о котором не сказать, член ли это объекта. */
export const RSL_IN_WITH = "in-with:";
const DEFAULT_BUCKETS = 64;
const MANIFEST = "graph.json";
const LIBRARY = "library.json";
const LENGTH_LIMIT = 255;
/** Сколько файлов принимается за раз: дольше занимать поток нельзя. */
const ACCEPT_SLICE = 32;

/** Модуля не было или больше нет: что он заслонял, по именам не сказать. */
const EVERYTHING: IRslSurfaceChange = { everything: true, names: [] };

/** Столбец и длина имени одним числом: ссылок сотни тысяч. */
export function packRslGraphPlace(character: number, length: number): number {
    return character * (LENGTH_LIMIT + 1) + Math.min(length, LENGTH_LIMIT);
}

const characterOf = (place: number): number =>
    Math.floor(place / (LENGTH_LIMIT + 1));

/** Ссылки файла, ещё не положенные в граф. */
export function unpackRslGraphLinks(
    { uris, ids, data }: IRslGraphLinks
): IRslGraphTarget[] {
    const result: IRslGraphTarget[] = [];

    for (let at = 0; at < data.length; at += LINK_FIELDS) {
        result.push({
            uri: uris[data[at]],
            symbolId: ids[data[at + 1]],
            from: ids[data[at + 2]],
            line: data[at + 3],
            character: characterOf(data[at + 4]),
            args: data[at + 5]
        });
    }

    return result;
}

/** Базовое имя модуля: по нему связываются Import, строки и файлы. */
export function rslGraphModuleName(value: string): string {
    const slashed = value.replace(/\\/gu, "/");

    return slashed.slice(slashed.lastIndexOf("/") + 1)
        .toLowerCase()
        .replace(/\.mac$/u, "");
}

export class RslReferenceGraph {
    private readonly buckets: number;
    private directory: string | undefined;
    private readonly nodes = new Map<UriKey, IGraphNode>();
    /** Файлы, чьё содержимое на диске сейчас неизвестно. */
    private readonly pending = new Map<UriKey, string>();
    /**
     * Не прочитались при подсчёте: исчезли или закрыты для чтения. Их не
     * ждут, иначе граф до перезапуска не отвечал бы за проект. Изменение
     * файла снимает отметку — тогда его попробуют снова.
     */
    private readonly unreadable = new Set<UriKey>();
    /** Каталоги библиотек: часть имён ведёт в них. */
    libraries: readonly string[] = [];
    /** Модули из них: см. IRslGraphLibraryFile. */
    private readonly library = new Map<UriKey, IRslGraphLibraryFile>();
    private libraryDirty = false;
    /** Каталоги библиотек у прочитанного с диска. */
    savedLibraries: readonly string[] = [];
    /** Идёт замена ссылок многих файлов: ответить пока нечем. */
    busy = false;
    private readonly importers = new Map<string, Set<UriKey>>();
    private readonly mentioners = new Map<string, Set<UriKey>>();
    /** Цель -> файлы, где на неё ссылались. Может помнить лишнее. */
    private readonly referrers = new Map<number, Set<UriKey>>();
    private readonly uris = new Interner();
    private readonly ids = new Interner();
    private readonly dirty = new Set<number>();
    private saving: Promise<void> = Promise.resolve();

    constructor(private readonly options: IRslReferenceGraphOptions = {}) {
        this.buckets = Math.max(1, options.buckets ?? DEFAULT_BUCKETS);
    }

    configurePersistence(directory: string | undefined): void {
        this.directory = directory ? path.resolve(directory) : undefined;
    }

    get size(): number {
        return this.nodes.size;
    }

    get stats(): IRslReferenceGraphStats {
        let linked = 0;
        let links = 0;

        for (const node of this.nodes.values()) {
            if (node.links) {
                linked++;
                links += node.links.length / LINK_FIELDS;
            }
        }

        return {
            files: this.nodes.size, linked, links, pending: this.pending.size
        };
    }

    /* ───────────────────────────── что изменилось ─────────────────────── */

    /** Посчитанное по текущему содержимому диска. */
    put(file: IRslGraphFile): void {
        const key = uriKey(file.uri);

        this.detach(key);
        this.nodes.set(key, {
            ...file, key, links: file.links && this.intern(key, file.links)
        });
        this.attach(this.nodes.get(key)!);
        this.pending.delete(key);
        this.unreadable.delete(key);
        this.touch(key);
    }

    /** Файл изменился, новое содержимое ещё не прочитано. */
    changed(uri: string): void {
        this.pending.set(uriKey(uri), uri);
        this.unreadable.delete(uriKey(uri));
    }

    /** Подсчёт не смог прочитать файл: см. unreadable. */
    unreadableFile(uri: string): void {
        this.remove(uri);
        this.unreadable.add(uriKey(uri));
    }

    /** Содержимое то же, что при подсчёте: git или дата с размером. */
    confirm(
        uri: string,
        same: { blob?: string; mtimeMs?: number; size?: number }
    ): boolean {
        const key = uriKey(uri);
        const node = this.nodes.get(key);

        if (
            !node ||
            !(same.blob !== undefined && same.blob === node.blob) &&
            !(same.mtimeMs !== undefined && same.mtimeMs === node.mtimeMs &&
                same.size === node.size)
        ) {
            return false;
        }

        this.pending.delete(key);

        return true;
    }

    /** Дата, размер и хэш git прочитанного файла: их узнают не сразу. */
    identify(
        uri: string,
        identity: { blob?: string; mtimeMs: number; size: number }
    ): void {
        const node = this.nodes.get(uriKey(uri));

        if (node) {
            Object.assign(node, identity);
            this.touch(node.key);
        }
    }

    /**
     * Файл прочитан: вот что он представляет собой сейчас.
     *
     * Возвращает, сколько файлов потеряли ссылки.
     */
    read(file: Omit<IRslGraphFile, "links">): number {
        const key = uriKey(file.uri);
        const node = this.nodes.get(key);

        if (node && node.fingerprint === file.fingerprint) {
            this.pending.delete(key);

            return 0;
        }

        const forgotten = this.shown(file.uri, file.surface);

        this.put(file);

        return forgotten;
    }

    /**
     * Модуль показывает теперь другое: забыть ссылки тех, кого это касается.
     *
     * Без surface модуля больше нет или он только что появился: что он
     * заслонил или открыл, по именам не сказать.
     */
    shown(uri: string, surface: readonly number[] = []): number {
        const affected = this.affectedBy(uri, surface);

        this.forget(affected);

        return affected.size;
    }

    /**
     * Принять посчитанное заново: сначала забывается всё, на что повлияли
     * изменившиеся модули, потом ложатся новые ссылки. В другом порядке
     * изменившийся модуль стёр бы только что посчитанное у соседа.
     */
    async accept(
        files: readonly IRslGraphFile[],
        pause: () => Promise<void> = () => Promise.resolve()
    ): Promise<void> {
        this.busy = true;

        try {
            for (let at = 0; at < files.length; at++) {
                this.shown(files[at].uri, files[at].surface);

                if (at % ACCEPT_SLICE === ACCEPT_SLICE - 1) {
                    await pause();
                }
            }

            for (let at = 0; at < files.length; at++) {
                this.put(files[at]);

                if (at % ACCEPT_SLICE === ACCEPT_SLICE - 1) {
                    await pause();
                }
            }
        } finally {
            this.busy = false;
        }
    }

    /** Файла больше нет: имя модуля теперь ведёт в другое место или в никуда. */
    remove(uri: string): void {
        const key = uriKey(uri);

        this.shown(uri);
        this.detach(key);
        this.nodes.delete(key);
        this.pending.delete(key);
        this.touch(key);
    }

    /**
     * Чьи ссылки меняет новый состав имён модуля.
     *
     * Видят модуль все, кто импортирует его прямо или через других, и все,
     * кто назвал его строкой. Модуль, которого граф не знал, мог заслонить
     * чужие имена, поэтому меняет ссылки у всех своих видящих.
     */
    affectedBy(uri: string, surface: readonly number[]): Set<UriKey> {
        const known = this.nodes.get(uriKey(uri));

        return this.dependentsOn(uri, known
            ? diffRslSurface(known.surface, surface)
            : EVERYTHING);
    }

    /**
     * Модули библиотек сейчас такие: забыть ссылки тех, кого это касается.
     *
     * Видящих ищут и по прежним связям, и по новым: модуль, который поставка
     * подключала раньше, и модуль, который подключает теперь, — разные.
     * Возвращает, сколько файлов потеряли ссылки.
     */
    useLibraryFiles(current: readonly IRslCurrentLibraryFile[]): number {
        const affected = new Set<UriKey>();
        const changes = new Map<string, IRslSurfaceChange>();
        const next = new Map<UriKey, IRslGraphLibraryFile>();

        for (const { uri, stamp, describe } of current) {
            const key = uriKey(uri);
            const known = this.library.get(key);

            if (known && known.mtimeMs === stamp.mtimeMs &&
                known.size === stamp.size) {
                next.set(key, known);
                continue;
            }

            const file = { uri, ...stamp, ...describe() };

            next.set(key, file);
            /* Import входит в surface: другой список меняет всё. */
            changes.set(uri, known
                ? diffRslSurface(known.surface, file.surface)
                : EVERYTHING);
        }

        for (const [key, { uri }] of this.library) {
            if (!next.has(key)) {
                changes.set(uri, EVERYTHING);
            }
        }

        /* Файлы те же, но списком каталогов граф подписан другим. */
        this.libraryDirty ||= pathListKey(this.libraries) !==
            pathListKey(this.savedLibraries);

        const collect = (): void => changes.forEach((change, uri) =>
            this.dependentsOn(uri, change).forEach(key => affected.add(key)));

        if (changes.size === 0) {
            return 0;
        }

        collect();
        this.setLibrary([...next.values()]);
        collect();
        this.libraryDirty = true;
        this.forget(affected);

        return affected.size;
    }

    private setLibrary(files: readonly IRslGraphLibraryFile[]): void {
        for (const [key, { imports }] of this.library) {
            imports.forEach(name => this.importers.get(name)?.delete(key));
        }

        this.library.clear();

        for (const file of files) {
            const key = uriKey(file.uri);

            this.library.set(key, file);
            file.imports.forEach(name => addTo(this.importers, name, key));
        }
    }

    private forget(files: ReadonlySet<UriKey>): void {
        for (const key of files) {
            this.forgetLinks(key);
            this.options.onAffected?.(this.nodes.get(key)!.uri);
        }
    }

    /** Чьи ссылки задевает такая перемена в модуле. */
    private dependentsOn(uri: string, change: IRslSurfaceChange): Set<UriKey> {
        if (!change.everything && change.names.length === 0) {
            return new Set();
        }

        const result = this.dependentsOf(uri);

        if (change.everything || !this.options.mayContain) {
            return result;
        }

        for (const key of result) {
            const node = this.nodes.get(key)!;

            if (!this.options.mayContain(
                node.uri, node.fingerprint, change.names
            )) {
                result.delete(key);
            }
        }

        return result;
    }

    /**
     * Какие файлы проекта видят модуль: через Import, в том числе чужой и
     * библиотечный, или назвав строкой.
     */
    dependentsOf(uri: string): Set<UriKey> {
        const start = uriKey(uri);
        const result = new Set<UriKey>(
            this.mentioners.get(rslGraphModuleName(start))
        );
        const queue: UriKey[] = [start];
        const seen = new Set<UriKey>(queue);

        for (let at = 0; at < queue.length; at++) {
            for (const key of this.importers.get(
                rslGraphModuleName(queue[at])
            ) || []) {
                if (!seen.has(key)) {
                    seen.add(key);
                    queue.push(key);

                    if (this.nodes.has(key)) {
                        result.add(key);
                    }
                }
            }
        }

        result.delete(start);

        return result;
    }

    /* ─────────────────────────────── вопросы ──────────────────────────── */

    /**
     * Весь ли состав проекта сверен; открытые файлы отвечают за себя сами.
     *
     * Один непрочитанный модуль мог поменять имена, которые видят другие,
     * поэтому до сверки граф не отвечает ни за кого.
     */
    isSettled(isOpen: (key: UriKey) => boolean = () => false): boolean {
        if (this.busy || this.nodes.size === 0) {
            return false;
        }

        for (const key of this.pending.keys()) {
            if (!isOpen(key)) {
                return false;
            }
        }

        return true;
    }

    /** Знает ли граф все ссылки из этого файла. */
    answersFor(uri: string): boolean {
        return this.nodes.get(uriKey(uri))?.links !== undefined;
    }

    /** Файлы, где этот назван строкой: `ExecMacroFile("lib.mac", …)`. */
    filesNaming(uri: string): string[] {
        return [...this.mentioners.get(rslGraphModuleName(uriKey(uri))) || []]
            .map(key => this.nodes.get(key)!.uri).sort();
    }

    /** Другие файлы, где встречается имя: в вызове, строке или комментарии. */
    filesMentioning(uri: string, name: string): string[] {
        const own = uriKey(uri);
        const hashes = [hashReferenceIdentifier(name)];
        const { mayContain } = this.options;

        return [...this.nodes].filter(([key, node]) => key !== own &&
            mayContain?.(node.uri, node.fingerprint, hashes))
            .map(([, node]) => node.uri).sort();
    }

    /** Файлы, имена которых неизвестны: о них mentionsElsewhere не ответит. */
    withoutNames(): string[] {
        const { mayContain } = this.options;

        return [...this.nodes.values()]
            .filter(node => mayContain?.(node.uri, node.fingerprint, []))
            .map(node => node.uri);
    }

    /**
     * В скольких других файлах встречается каждое имя.
     *
     * Все имена за один проход: сначала файл спрашивают сразу обо всех, и
     * почти всегда ответ «нет» на этом кончается. undefined — имена
     * какого-то файла неизвестны, и «нигде» сказать нельзя.
     */
    mentionsElsewhere(
        uri: string,
        names: readonly string[]
    ): number[] | undefined {
        const own = uriKey(uri);
        const hashes = names.map(name => hashReferenceIdentifier(name));
        const counts = names.map(() => 0);
        const { mayContain } = this.options;

        if (!mayContain) {
            return undefined;
        }

        for (const [key, node] of this.nodes) {
            if (
                key === own || !mayContain(node.uri, node.fingerprint, hashes)
            ) {
                continue;
            }

            if (mayContain(node.uri, node.fingerprint, [])) {
                return undefined;
            }

            hashes.forEach((hash, at) => {
                if (mayContain(node.uri, node.fingerprint, [hash])) {
                    counts[at]++;
                }
            });
        }

        return counts;
    }

    /**
     * Забыть ссылки файлов, чьих имён индекс не знает: их пересчёт отдаст и
     * имена. Без имён любая правка соседа заставляла бы считать их заново.
     */
    forgetUnnamed(): void {
        for (const [key, node] of this.nodes) {
            if (this.options.mayContain?.(node.uri, node.fingerprint, [])) {
                this.forgetLinks(key);
            }
        }
    }

    /** Есть ли о файле запись, хотя бы и без ссылок. */
    knows(uri: string): boolean {
        return this.nodes.has(uriKey(uri));
    }

    knownUris(): string[] {
        return [...this.nodes.values()].map(node => node.uri);
    }

    /** Файлы, чьи ссылки надо посчитать. */
    missing(uris: readonly string[]): string[] {
        return uris.filter(uri =>
            !this.answersFor(uri) && !this.unreadable.has(uriKey(uri)));
    }

    /** Не сверенные с диском: см. changed. */
    pendingUris(): string[] {
        return [...this.pending.values()];
    }

    /** Ссылки на объявление; из своего файла — только на процедуры и классы. */
    linksTo(targetUri: string, symbolId: string): IRslGraphLink[] {
        return this.linksBetween(uriKey(targetUri), symbolId);
    }

    /** Где встречается имя, которого сам файл не видит: см. RSL_UNSEEN. */
    unseenLinks(name: string): IRslGraphLink[] {
        return this.linksBetween(RSL_UNSEEN, name);
    }

    /** Где имя, может быть, ведёт к нужному объявлению, а может, и нет. */
    doubtfulLinks(
        name: string, kind: typeof RSL_ANY_FILE | typeof RSL_IN_WITH
    ): IRslGraphLink[] {
        return this.linksBetween(kind, name);
    }

    private linksBetween(uri: string, symbolId: string): IRslGraphLink[] {
        const target = this.uris.find(uri);
        const id = this.ids.find(symbolId);
        const result: IRslGraphLink[] = [];

        if (target === undefined || id === undefined) {
            return result;
        }

        for (const key of this.referrers.get(pair(target, id)) || []) {
            const node = this.nodes.get(key);
            const data = node?.links;

            if (!node || !data) {
                continue;
            }

            for (let at = 0; at < data.length; at += LINK_FIELDS) {
                if (data[at] === target && data[at + 1] === id) {
                    result.push({
                        uri: node.uri,
                        from: this.ids.value(data[at + 2]),
                        line: data[at + 3],
                        character: characterOf(data[at + 4]),
                        length: data[at + 4] % (LENGTH_LIMIT + 1),
                        args: data[at + 5]
                    });
                }
            }
        }

        return result;
    }

    /**
     * Куда ссылается файл; у невидимого ему имени uri — RSL_UNSEEN.
     *
     * Объявления библиотек — только по просьбе: файлов их в графе нет.
     */
    linksFrom(uri: string, withLibraries = false): IRslGraphTarget[] {
        const data = this.nodes.get(uriKey(uri))?.links;
        const result: IRslGraphTarget[] = [];

        for (let at = 0; data && at < data.length; at += LINK_FIELDS) {
            const key = this.uris.value(data[at]);
            const target = key === RSL_UNSEEN
                ? key
                : this.nodes.get(key as UriKey)?.uri ??
                    (withLibraries
                        ? this.library.get(key as UriKey)?.uri : undefined);

            if (target) {
                result.push({
                    uri: target,
                    symbolId: this.ids.value(data[at + 1]),
                    from: this.ids.value(data[at + 2]),
                    line: data[at + 3],
                    character: characterOf(data[at + 4]),
                    args: data[at + 5]
                });
            }
        }

        return result;
    }

    /* ─────────────────────────────── хранение ─────────────────────────── */

    /** Сколько файлов сохранено: для отчёта, без чтения самих ссылок. */
    async savedFiles(): Promise<number> {
        try {
            return (JSON.parse(await fs.promises.readFile(
                path.join(this.directory || "", MANIFEST), "utf8"
            )) as IGraphManifest).files;
        } catch (_error) {
            return 0;
        }
    }

    /**
     * Прочитать сохранённое. Все файлы после этого ждут сверки.
     *
     * Без manifest корзины записаны не до конца: состав одного модуля мог
     * сохраниться новым, а ссылки на него — старыми. Такой граф не годится.
     */
    async load(
        known: ReadonlySet<UriKey>,
        /** Не годится граф, посчитанный с другими библиотеками. */
        sameLibraries = false
    ): Promise<boolean> {
        if (!this.directory) {
            return false;
        }

        let manifest: IGraphManifest;

        try {
            manifest = JSON.parse(await fs.promises.readFile(
                path.join(this.directory, MANIFEST), "utf8"
            )) as IGraphManifest;
        } catch (_error) {
            return false;
        }

        if (
            manifest.version !== GRAPH_VERSION ||
            sameLibraries && pathListKey(manifest.libraries || []) !==
                pathListKey(this.libraries)
        ) {
            return false;
        }

        const removed: string[] = [];

        for (let bucket = 0; bucket < this.buckets; bucket++) {
            let files: IRslGraphFile[];

            try {
                files = JSON.parse(await fs.promises.readFile(
                    this.bucketPath(bucket), "utf8"
                )) as IRslGraphFile[];
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    continue;
                }

                this.options.log?.("Граф ссылок повреждён: " + error);
                this.clear();

                return false;
            }

            for (const file of files) {
                this.put(file);
                this.pending.set(uriKey(file.uri), file.uri);

                if (!known.has(uriKey(file.uri))) {
                    removed.push(file.uri);
                }
            }
        }

        try {
            this.setLibrary(JSON.parse(await fs.promises.readFile(
                path.join(this.directory, LIBRARY), "utf8"
            )) as IRslGraphLibraryFile[]);
        } catch (_error) {
            /* Библиотек не было: появившиеся сочтутся новыми. */
        }

        this.savedLibraries = manifest.libraries || [];
        this.dirty.clear();
        this.libraryDirty = false;
        /* Файл исчез между запусками: его имена больше никуда не ведут. */
        removed.forEach(uri => this.remove(uri));

        return this.nodes.size > 0;
    }

    clear(): void {
        this.nodes.clear();
        this.pending.clear();
        this.unreadable.clear();
        this.importers.clear();
        this.mentioners.clear();
        this.referrers.clear();
        this.library.clear();
        this.dirty.clear();
        this.libraryDirty = false;
    }

    flush(): Promise<void> {
        this.saving = this.saving.then(() => this.save()).catch(error => {
            this.options.log?.("Граф ссылок не сохранён: " + error);
        });

        return this.saving;
    }

    private async save(): Promise<void> {
        if (
            !this.directory || !isRslIndexWritable() ||
            this.dirty.size === 0 &&
                !(this.libraryDirty && this.nodes.size > 0)
        ) {
            return;
        }

        const buckets = new Map<number, IGraphNode[]>();

        for (const bucket of this.dirty) {
            buckets.set(bucket, []);
        }

        /*
         * Снимок — до первого ожидания: записи остаются согласованными между
         * собой, что бы ни менялось, пока корзины пишутся. Копии мелкие:
         * массив ссылок узла не меняется на месте, его только заменяют.
         */
        for (const node of this.nodes.values()) {
            buckets.get(this.bucketOf(node.key))?.push({ ...node });
        }

        const manifestPath = path.join(this.directory, MANIFEST);
        const files = this.nodes.size;
        const { libraries } = this;
        const library = this.libraryDirty ? [...this.library.values()] : undefined;

        this.dirty.clear();
        this.libraryDirty = false;

        try {
            await fs.promises.mkdir(this.directory, { recursive: true });
            await fs.promises.rm(manifestPath, { force: true });

            for (const [bucket, nodes] of buckets) {
                await fs.promises.writeFile(
                    this.bucketPath(bucket),
                    JSON.stringify(nodes.map(node => this.export(node))),
                    "utf8"
                );
            }

            if (library) {
                await fs.promises.writeFile(
                    path.join(this.directory, LIBRARY),
                    JSON.stringify(library), "utf8"
                );
            }

            await fs.promises.writeFile(
                manifestPath,
                JSON.stringify({
                    version: GRAPH_VERSION, files, libraries
                }),
                "utf8"
            );
        } catch (error) {
            for (const bucket of buckets.keys()) {
                this.dirty.add(bucket);
            }

            this.libraryDirty ||= library !== undefined;

            throw error;
        }

        this.savedLibraries = libraries;
    }

    private export(node: IGraphNode): IRslGraphFile {
        const { key: _key, links, ...file } = node;

        if (!links) {
            return file;
        }

        const uris = new Interner();
        const ids = new Interner();
        const data: number[] = [];

        for (let at = 0; at < links.length; at += LINK_FIELDS) {
            data.push(
                uris.add(this.uris.value(links[at])),
                ids.add(this.ids.value(links[at + 1])),
                ids.add(this.ids.value(links[at + 2])),
                links[at + 3], links[at + 4], links[at + 5]
            );
        }

        return { ...file, links: { uris: uris.all(), ids: ids.all(), data } };
    }

    /* ────────────────────────────── внутреннее ────────────────────────── */

    private intern(key: UriKey, links: IRslGraphLinks): Int32Array {
        const uris = links.uris.map(uri =>
            this.uris.add(uri.includes("://") ? uriKey(uri) : uri)
        );
        const ids = links.ids.map(id => this.ids.add(id));
        const result = new Int32Array(links.data.length);

        for (let at = 0; at < links.data.length; at += LINK_FIELDS) {
            const target = uris[links.data[at]];
            const id = ids[links.data[at + 1]];

            result[at] = target;
            result[at + 1] = id;
            result[at + 2] = ids[links.data[at + 2]];
            result[at + 3] = links.data[at + 3];
            result[at + 4] = links.data[at + 4];
            result[at + 5] = links.data[at + 5];
            addTo(this.referrers, pair(target, id), key);
        }

        return result;
    }

    private attach(node: IGraphNode): void {
        node.imports.forEach(name => addTo(this.importers, name, node.key));
        node.mentions.forEach(name => addTo(this.mentioners, name, node.key));
    }

    private detach(key: UriKey): void {
        const node = this.nodes.get(key);

        if (!node) {
            return;
        }

        this.dropLinks(node);
        node.imports.forEach(name => this.importers.get(name)?.delete(key));
        node.mentions.forEach(name => this.mentioners.get(name)?.delete(key));
    }

    private forgetLinks(key: UriKey): void {
        const node = this.nodes.get(key);

        if (node?.links) {
            this.dropLinks(node);
            this.touch(key);
        }
    }

    private dropLinks(node: IGraphNode): void {
        const data = node.links;

        for (let at = 0; data && at < data.length; at += LINK_FIELDS) {
            this.referrers.get(pair(data[at], data[at + 1]))?.delete(node.key);
        }

        node.links = undefined;
    }

    private touch(key: UriKey): void {
        this.dirty.add(this.bucketOf(key));
    }

    private bucketOf(key: UriKey): number {
        let hash = 2166136261;

        for (let at = 0; at < key.length; at++) {
            hash = Math.imul(hash ^ key.charCodeAt(at), 16777619);
        }

        return (hash >>> 0) % this.buckets;
    }

    private bucketPath(bucket: number): string {
        return path.join(
            this.directory!,
            "links-" + String(bucket).padStart(3, "0") + ".json"
        );
    }
}

/** Строка -> номер и обратно. */
class Interner {
    private readonly numbers = new Map<string, number>();
    private readonly values: string[] = [];

    add(value: string): number {
        let number = this.numbers.get(value);

        if (number === undefined) {
            number = this.values.length;
            this.numbers.set(value, number);
            this.values.push(value);
        }

        return number;
    }

    find(value: string): number | undefined {
        return this.numbers.get(value);
    }

    value(number: number): string {
        return this.values[number];
    }

    all(): string[] {
        return this.values;
    }
}

/** Два номера одним ключом: до двух миллионов объявлений. */
function pair(uri: number, id: number): number {
    return uri * 0x200000 + id;
}

function addTo<K>(map: Map<K, Set<UriKey>>, key: K, value: UriKey): void {
    const known = map.get(key);

    if (known) {
        known.add(value);
    } else {
        map.set(key, new Set([value]));
    }
}
