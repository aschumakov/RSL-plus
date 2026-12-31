import * as fs from "fs";
import * as path from "path";

import { absolutePath, pathToUri, uriToPath } from "../core/identity/filePath";
import {
    extractCompactDeclarations,
    type IRslDeclarationDescriptor
} from "../analysis/declarationExtractor";
import { collectRslMacFiles } from "../config/projectFiles";
import { filePathKey } from "../core/identity/uriKey";
import { isInsideRslRoot, relativeRslPath } from "../core/rslFiles";
import {
    readRslIndexManifest,
    RSL_INDEX_FILES,
    type IRslIndexManifest
} from "../core/indexDirectory";
import { type IRslFileStamp, isSameFileStamp } from "../core/fileStamp";
import { decodeRslSourceText } from "../core/textDecoding";
import { GetMacroFileReferenceNamesFromTokens } from "../execMacroDefinition";
import {
    RSL_CATALOG_STORE_VERSION,
    type IRslCatalogRecord
} from "./catalogStore";
import { lexRsl, normalizeIdentifier } from "../parsing/lexer";
import { RslLibraryModuleIndex } from "./libraryModuleIndex";
import {
    type ILibraryNameAnswer,
    readLibraryRecords,
    RslLibraryNames,
    saveLibraryRecords
} from "./libraryStore";
import type { IRslDottedName } from "../analysis/declarationPath";

/**
 * Состав проекта для команд запросов: из индекса сервера, со сверкой.
 *
 * Индекс пишет сервер (редактор или Claude Code) в каталог из
 * core/indexDirectory. Командная строка его читает: ответ на `def` по
 * готовому индексу — доля секунды, а не обход всех файлов проекта.
 *
 * Индекс может отставать от диска: файл правили, пока сервер не работал.
 * Поэтому каждый файл, попавший в ответ, сверяется по дате и размеру, и
 * при несовпадении его состав считается заново. Отдавать устаревшее нельзя:
 * агент пойдёт по ответу править код.
 *
 * Файлы, которых в индексе нет (новые или индекса нет вовсе), читаются
 * здесь же; сколько их — видно в `missing`.
 */
export interface IRslCatalogOpenOptions {
    contextRoot: string;
    indexDirectory: string;
    libraryPaths?: readonly string[];
    /** Файлы проекта; без списка — все .mac под корнем. */
    files?: readonly string[];
}

/** Столько файлов без записи дочитываются молча: это доли секунды. */
export const SILENT_UNINDEXED = 50;
/** Устаревших больше — проще построить индекс заново: см. verifyAll. */
const MAX_REREAD = 500;

export class RslCliCatalog {
    /** Файлы проекта: абсолютные пути. */
    files: string[] = [];
    /** uri -> запись о составе. */
    private readonly records = new Map<string, IRslCatalogRecord>();
    /** Записи, уже сверенные с диском в этом запуске. */
    private readonly verified = new Set<string>();
    /** Ответ libraryRecords до следующей сверки. */
    private reachable: ReturnType<RslCliCatalog["libraryRecords"]> | undefined;
    /** Имя модуля (без .mac, нижний регистр) -> файлы проекта. */
    private readonly byModule = new Map<string, string[]>();
    /** Прочитан ли индекс: см. ensureIndex. */
    private indexLoaded = false;
    private loadedCount = 0;
    /** Сколько файлов прочитано, потому что в индексе их не было. */
    missing = 0;
    /** Сколько записей индекса оказались устаревшими и пересчитаны. */
    refreshed = 0;
    readonly manifest: IRslIndexManifest | undefined;
    /**
     * Библиотеки — тем же указателем, что и в редакторе: по всем подкаталогам.
     * Модуль поставки лежит не в корне (`Mac\Cb\likepy.mac`), и поиск
     * одного `<библиотека>\<имя>.mac` его не находил.
     */
    readonly libraries: RslLibraryModuleIndex;
    private readonly libraryNames: RslLibraryNames;
    /** Записи о библиотеках с диска: их uri; undefined — ещё не читали. */
    private savedLibraries: Set<string> | undefined;

    constructor(private readonly options: IRslCatalogOpenOptions) {
        this.collectFiles();
        this.manifest = readRslIndexManifest(options.indexDirectory);
        this.libraries = new RslLibraryModuleIndex({
            paths: () => options.libraryPaths || [],
            /* Библиотека, совпавшая с проектом, второй раз не обходится. */
            workspaceRoots: () => [options.contextRoot]
        });
        this.libraryNames = new RslLibraryNames(
            options.indexDirectory, catalogRecordOf
        );
    }

    get libraryPaths(): readonly string[] {
        return this.options.libraryPaths || [];
    }

    private collectFiles(): void {
        this.files = (this.options.files
            ? this.options.files.map(file => absolutePath(file))
            : collectRslMacFiles(absolutePath(this.options.contextRoot))
        ).sort((left, right) => left.localeCompare(right));
        this.byModule.clear();

        for (const file of this.files) {
            const key = moduleKey(file);
            const list = this.byModule.get(key) || [];

            list.push(file);
            this.byModule.set(key, list);
        }
    }

    /**
     * Привести каталог к текущему состоянию диска: для процесса, который
     * отвечает на много запросов.
     *
     * Возвращает файлы, чьё содержимое могло измениться, — по ним
     * сбрасываются записи о ссылках.
     */
    async refresh(): Promise<string[]> {
        const before = new Set(this.files);

        this.collectFiles();
        this.libraries.refresh();
        this.verified.clear();
        this.reachable = undefined;

        const after = new Set(this.files);
        const changed = [
            ...this.files.filter(file => !before.has(file)),
            ...[...before].filter(file => !after.has(file))
        ];

        for (const file of changed) {
            this.records.delete(pathToUri(file));
        }

        await this.verifyAll(Number.POSITIVE_INFINITY, changed);

        return changed;
    }

    /** Сколько записей взято из индекса. */
    get fromIndex(): number {
        this.ensureIndex();

        return this.loadedCount;
    }

    /**
     * Индекс читается, только когда нужен весь проект.
     *
     * Его разбор — около 0,3 с на 28 МБ. Outline, прямые Import и def по
     * Import одного файла обходятся без него: им нужны несколько файлов, и
     * прочитать их дешевле, чем весь индекс.
     */
    private ensureIndex(): void {
        if (!this.indexLoaded) {
            this.indexLoaded = true;
            this.loadedCount = this.loadIndex();
        }
    }

    get contextRoot(): string {
        return this.options.contextRoot;
    }

    /** Есть ли сохранённый индекс вообще. */
    get indexed(): boolean {
        return this.fromIndex > 0;
    }

    /** Сколько файлов в индексе нет: столько придётся прочитать. */
    get unindexedCount(): number {
        this.ensureIndex();

        return this.files.filter(file =>
            !this.records.has(pathToUri(file))
        ).length;
    }

    relative(file: string): string {
        return relativeRslPath(this.options.contextRoot, file);
    }

    /**
     * Состав файла: из индекса, а если его там нет — прочитанный сейчас.
     *
     * verify — сверить запись с диском (для файлов, попадающих в ответ).
     */
    record(name: string, verify = false): IRslCatalogRecord | undefined {
        const file = absolutePath(name);
        const uri = pathToUri(file);

        /* Свежий файл без индекса: см. ensureIndex. */
        if (!this.indexLoaded && verify && !this.records.has(uri)) {
            const fresh = readCatalogRecord(file);

            if (fresh) {
                this.records.set(uri, fresh);
                this.verified.add(uri);
            }

            return fresh;
        }

        if (!this.records.has(uri)) {
            this.ensureIndex();
        }

        let record = this.records.get(uri);

        if (!record) {
            record = readCatalogRecord(file);

            if (record) {
                if (this.indexLoaded) {
                    this.missing++;
                }

                this.records.set(uri, record);
                this.verified.add(uri);
            }

            return record;
        }

        if (verify && !this.verified.has(uri)) {
            this.verified.add(uri);

            if (!isSameStamp(file, record)) {
                const fresh = readCatalogRecord(file);

                this.refreshed++;

                if (!fresh) {
                    this.records.delete(uri);

                    return undefined;
                }

                this.records.set(uri, fresh);
                record = fresh;
            }
        }

        return record;
    }

    /**
     * Состав, если он уже в памяти, — сверенный с диском.
     *
     * Для зависимостей проверяемого файла: ради них индекс не открывают, а
     * прочитать их самих без индекса дешевле, чем со строками и private.
     */
    loadedRecord(file: string): IRslCatalogRecord | undefined {
        return this.records.has(pathToUri(absolutePath(file)))
            ? this.record(file, true)
            : undefined;
    }

    /**
     * Сверить с диском дату и размер всех файлов, устаревшие перечитать.
     *
     * Без этого ответ «не найдено» и число найденного недоказуемы: имя могло
     * появиться в файле, правленном после построения индекса, и агент шёл
     * перепроверять через grep. Сверка — доли секунды на 5800 файлов.
     *
     * Возвращает, сколько устаревших осталось непрочитанными: после смены
     * ветки их тысячи, и читать их в каждом запросе дороже, чем один раз
     * построить индекс.
     */
    async verifyAll(limit = MAX_REREAD, changed?: string[]): Promise<number> {
        this.ensureIndex();

        const stale: string[] = [];
        const pending = this.files.filter(file => {
            const uri = pathToUri(file);

            return this.records.has(uri) && !this.verified.has(uri);
        });

        for (let at = 0; at < pending.length; at += 256) {
            await Promise.all(pending.slice(at, at + 256).map(async file => {
                const uri = pathToUri(file);
                const stamp = this.records.get(uri)?.stamp;
                const stat = await fs.promises.stat(file).catch(() => undefined);

                if (
                    stat && stamp && isSameFileStamp(stat, stamp)
                ) {
                    this.verified.add(uri);
                } else {
                    stale.push(file);
                }
            }));
        }

        changed?.push(...stale);

        if (stale.length > limit) {
            return stale.length;
        }

        for (const file of stale) {
            this.record(file, true);
        }

        return 0;
    }

    /**
     * Записи файлов, какие они на диске сейчас; undefined — не узнать.
     *
     * Сам каталог не меняется: долгой сессии о каждой правке сообщает refresh,
     * и подменённая здесь запись осталась бы незамеченной.
     *
     * trustVerified — в этом запросе каталог уже сверили, второй раз
     * спрашивать диск о каждом файле проекта незачем.
     */
    currentRecords(
        files: readonly string[],
        trustVerified = false
    ): IRslCatalogRecord[] | undefined {
        this.ensureIndex();

        const uris = files.map(file => pathToUri(file));

        if (uris.filter(uri => !this.records.has(uri)).length > SILENT_UNINDEXED) {
            return undefined;
        }

        const result: IRslCatalogRecord[] = [];
        const stale: string[] = [];

        files.forEach((file, at) => {
            const record = this.records.get(uris[at]);

            if (record && (
                trustVerified && this.verified.has(uris[at]) ||
                isSameStamp(file, record)
            )) {
                result.push(record);
            } else {
                stale.push(file);
            }
        });

        if (stale.length > MAX_REREAD) {
            return undefined;
        }

        for (const file of stale) {
            const record = readCatalogRecord(file);

            if (record) {
                result.push(record);
            } else if (fs.existsSync(file)) {
                /* Файл есть, а прочитать нельзя: что он подключает, неясно. */
                return undefined;
            }
        }

        return result;
    }

    /** Все записи: для поиска по всему проекту. */
    *allRecords(): Iterable<{ file: string; record: IRslCatalogRecord }> {
        this.ensureIndex();

        for (const file of this.files) {
            const record = this.record(file);

            if (record) {
                yield { file, record };
            }
        }
    }

    /**
     * Модули библиотек, до которых проект доходит через Import.
     *
     * Их функции проект зовёт наравне со своими, поэтому поиску объявлений и
     * графу ссылок они нужны. Вся поставка — 9457 файлов, а доступно из
     * рабочего проекта 550: первый раз это около секунды, дальше — сверка
     * даты, одна на запрос.
     */
    libraryRecords(): ReadonlyArray<{ file: string; record: IRslCatalogRecord }> {
        return this.reachable ??= this.collectLibraryRecords();
    }

    private collectLibraryRecords(): Array<{
        file: string;
        record: IRslCatalogRecord;
    }> {
        if (this.libraryPaths.length === 0) {
            return [];
        }

        const names = new Set<string>();
        const result = new Map<string, IRslCatalogRecord>();
        const saved = this.savedLibraryRecords();

        for (const { record } of this.allRecords()) {
            record.imports.forEach(name => names.add(name));
        }

        /* Set обходит и то, что добавили по дороге. */
        for (const name of names) {
            if (this.byModule.has(moduleKey(name))) {
                continue;
            }

            for (const file of this.resolveModule(name)) {
                const record = result.has(file)
                    ? undefined : this.record(file, true);

                if (record) {
                    result.set(file, record);
                    record.imports.forEach(item => names.add(item));
                }
            }
        }

        const records = [...result.values()];

        if (
            records.length !== saved.size ||
            records.some(record => saved.get(record.uri) !== record)
        ) {
            saveLibraryRecords(this.options.indexDirectory, records);
            this.savedLibraries = new Set(records.map(record => record.uri));
        }

        return [...result].map(([file, record]) => ({ file, record }));
    }

    /** Записи о библиотеках, сохранённые прошлым запуском; сверит их record. */
    private savedLibraryRecords(): Map<string, IRslCatalogRecord> {
        if (!this.savedLibraries) {
            const saved = readLibraryRecords(this.options.indexDirectory);

            this.savedLibraries = new Set(saved.map(record => record.uri));

            for (const record of saved) {
                if (!this.records.has(record.uri)) {
                    this.records.set(record.uri, record);
                }
            }
        }

        return new Map([...this.savedLibraries].flatMap(uri => {
            const record = this.records.get(uri);

            return record ? [[uri, record] as const] : [];
        }));
    }

    /** Где в библиотеках объявлено имя: см. RslLibraryNames. */
    findLibraryName(
        files: readonly string[],
        wanted: IRslDottedName,
        budgetMs: number
    ): Promise<ILibraryNameAnswer> {
        return this.libraryNames.find(files, wanted, budgetMs);
    }

    /**
     * Все файлы библиотек, кроме тех, что лежат в самом проекте.
     *
     * Каждый — один раз: в настройках бывают и каталог, и его подкаталог.
     */
    libraryFiles(): string[] {
        const root = filePathKey(this.contextRoot);
        const files = new Map<string, string>();

        for (const library of new Set(this.libraryPaths.map(item => absolutePath(item)))) {
            if (filePathKey(library) === root) {
                continue;
            }

            for (const file of collectRslMacFiles(library)) {
                const key = filePathKey(file);

                if (!files.has(key) && !isInsideRslRoot(this.contextRoot, file)) {
                    files.set(key, file);
                }
            }
        }

        return [...files.values()];
    }

    /** Файл поставки: лежит в библиотеке, а не в проекте. */
    isLibraryFile(file: string): boolean {
        return !isInsideRslRoot(this.contextRoot, file) &&
            this.libraryPaths.some(library => isInsideRslRoot(library, file));
    }

    /**
     * Файл модуля по имени из Import: проект, затем библиотеки.
     *
     * Неоднозначное имя (два файла проекта с одним именем) отдаёт все
     * варианты: какой имел в виду автор, неизвестно.
     */
    resolveModule(name: string): string[] {
        const key = normalizeIdentifier(name.replace(/\.mac$/iu, ""));
        const own = this.byModule.get(key);

        if (own && own.length > 0) {
            return own;
        }

        const library = this.libraries.resolve(name);

        return library ? [uriToPath(library)] : [];
    }

    /** Имя, под которым файл импортируют. */
    moduleName(file: string): string {
        return moduleKey(file);
    }

    private loadIndex(): number {
        const directory = path.join(
            this.options.indexDirectory,
            RSL_INDEX_FILES.catalogStore
        );
        const known = new Set(this.files.map(file =>
            pathToUri(file)
        ));
        let names: string[];
        let count = 0;

        try {
            names = fs.readdirSync(directory)
                .filter(name => name.endsWith(".json"));
        } catch (_error) {
            return 0;
        }

        for (const name of names) {
            let parsed: { version?: number; files?: IRslCatalogRecord[] };

            try {
                parsed = JSON.parse(
                    fs.readFileSync(path.join(directory, name), "utf8")
                );
            } catch (_error) {
                /* Порченая корзина: её файлы прочитаются заново. */
                continue;
            }

            if (parsed?.version !== RSL_CATALOG_STORE_VERSION) {
                continue;
            }

            for (const record of parsed.files || []) {
                /* Уже прочитанный сейчас файл свежее индекса. */
                if (known.has(record.uri) && !this.records.has(record.uri)) {
                    this.records.set(record.uri, record);
                    count++;
                }
            }
        }

        return count;
    }
}


/**
 * Import всех файлов проекта: для советов «Import не нужен».
 *
 * Узнать нельзя — нет и совета: читать ради него весь проект слишком долго.
 */
export function importSourceOf(
    open: (files: readonly string[]) => RslCliCatalog,
    unknown: (message: string) => void = () => undefined,
    /** Каталог сверен в этом же запросе: см. currentRecords. */
    trustVerified = false
): (files: readonly string[]) => IRslCatalogRecord[] | undefined {
    return files => {
        const records = open(files).currentRecords(files, trustVerified);

        if (!records) {
            unknown(
                "Советы убрать Import не показаны: индекса нет или " +
                "он устарел, и не видно, кто подключает файл. " +
                "Построить: rsl-plus index build"
            );
        }

        return records;
    };
}

/** Ключ модуля: имя файла без .mac, без учёта регистра — как в Import. */
function moduleKey(file: string): string {
    return normalizeIdentifier(path.basename(file).replace(/\.mac$/iu, ""));
}

function isSameStamp(file: string, record: IRslCatalogRecord): boolean {
    try {
        return isSameFileStamp(fs.statSync(file), record.stamp);
    } catch (_error) {
        return false;
    }
}

/**
 * Состав файла, прочитанного сейчас: так же, как его читает сервер.
 *
 * Тот же разбор, что в compactModuleReader: объявления без параметров,
 * Import и строковые ссылки на файлы.
 */
export function readCatalogRecord(file: string): IRslCatalogRecord | undefined {
    let content: Buffer;
    let stat: fs.Stats;

    try {
        stat = fs.statSync(file);
        content = fs.readFileSync(file);
    } catch (_error) {
        return undefined;
    }

    return catalogRecordOf(file, stat, content);
}

/** Состав уже прочитанного файла; stamp — снятый до чтения. */
export function catalogRecordOf(
    file: string,
    stamp: IRslFileStamp,
    content: Buffer
): IRslCatalogRecord {
    const source = decodeRslSourceText(content);
    const tokens = lexRsl(source, { includeTrivia: false }).tokens;
    const snapshot = extractCompactDeclarations(source, {
        includeCallableParameters: false,
        includeDetails: true,
        tokens
    });

    return {
        uri: pathToUri(file),
        stamp: { mtimeMs: stamp.mtimeMs, size: stamp.size },
        declarations: snapshot.declarations,
        imports: snapshot.imports,
        fileReferences: GetMacroFileReferenceNamesFromTokens(tokens),
        details: snapshot.details
    };
}

/**
 * Подробный состав одного файла деревом: с private, local и объявленным
 * внутри Macro — для outline, тела процедуры и вызывающего макроса.
 */
export function readFullDeclarations(file: string): {
    source: string;
    declarations: IRslDeclarationDescriptor[];
    imports: string[];
} | undefined {
    try {
        return readDeclarationsOf(decodeRslSourceText(fs.readFileSync(file)));
    } catch (_error) {
        return undefined;
    }
}

/** То же по готовому тексту: у прежней версии файла на диске её нет. */
export function readDeclarationsOf(
    source: string | undefined
): ReturnType<typeof readFullDeclarations> {
    if (source === undefined) {
        return undefined;
    }

    const snapshot = extractCompactDeclarations(source, {
        includePrivate: true,
        includeNestedCallables: true,
        includeCallableParameters: false,
        skipReturnHints: true
    });

    return {
        source,
        declarations: snapshot.declarations,
        imports: snapshot.imports
    };
}

