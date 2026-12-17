import * as fs from "fs";
import { isRslIndexWritable } from "../core/indexDirectory";
import * as path from "path";
import { fileURLToPath } from "url";

import type {
    IRslDeclarationDescriptor,
    IRslFileDetails
} from "../analysis/declarationExtractor";
import type { IRslGitSnapshot } from "./gitSnapshot";

/**
 * Постоянный каталог проекта: состав файлов между запусками.
 *
 * Каталог символов собирается фоновым обходом всего проекта — на проверенном
 * проекте это 6165 файлов и 104 МБ чтения. До конца обхода Ctrl+T, переход к
 * реализации и иерархия типов видят только то, что успело прочитаться, и
 * ответ на один и тот же запрос в первые секунды после запуска меняется на
 * глазах.
 *
 * Состав файлов сохраняется и читается при следующем запуске: полный ответ
 * доступен сразу, а обход идёт следом и правит только то, что изменилось.
 *
 * Записи разложены по корзинам и читаются целиком: в отличие от ссылок,
 * каталог нужен весь и сразу — по нему отвечает Ctrl+T.
 */

/** Признак неизменности файла без его чтения: см. referenceShards. */
export interface IRslCatalogStamp {
    mtimeMs: number;
    size: number;
}

/**
 * Запись, восстановленная с диска, считается несверенной.
 *
 * Дата и размер не доказывают, что файл прежний: их сохраняют системы контроля
 * версий и утилиты копирования, а правка одинаковой длины не меняет ни того ни
 * другого. Пока сессия не прочитала файл сама, её запись — предположение.
 *
 * Полный Ctrl+T сразу после запуска от этого не страдает: восстановленный
 * каталог доступен немедленно, а сверяет его фоновый обход, читая файлы в
 * рабочем потоке. Плата — обход проходит проект один раз за сессию, как и до
 * появления постоянного каталога; выигрышем же был не быстрый обход, а
 * готовый Ctrl+T с первой секунды.
 */

/** Состав одного файла, каким его знает каталог. */
export interface IRslCatalogRecord {
    uri: string;
    stamp: IRslCatalogStamp;
    /**
     * Хэш объекта git, если при чтении файл был неизменённым в git.
     *
     * Совпал в следующей сессии с хэшем, который git даёт сейчас, — файл
     * тот же и не перечитывается: см. gitSnapshot.
     */
    blob?: string;
    declarations: IRslDeclarationDescriptor[];
    imports: string[];
    fileReferences: string[];
    /**
     * Строки Import и объявления, не видимые снаружи файла.
     *
     * Сервер их не читает: они для запросов командной строки, которая
     * отвечает «где объявлен private-макрос» и «в какой строке Import».
     */
    details?: IRslFileDetails;
}

interface ISerializedCatalogBucket {
    version: number;
    files: IRslCatalogRecord[];
}

export interface IRslCatalogStoreOptions {
    log?(message: string): void;
    buckets?: number;
    /**
     * Через сколько сохранять после изменения.
     *
     * Проверкам нужно, чтобы на диск писал только явный flush: иначе отложенное
     * сохранение попадает в середину проверки и она меряет не то, что проверяет.
     */
    saveDebounceMs?: number;
}

export interface IRslCatalogStoreStats {
    /** Сколько файлов описано. */
    files: number;
    /** Сколько объявлений ждёт записи на диск; всё прочее в памяти не живёт. */
    pendingDeclarations: number;
    /** Сколько корзин ждёт записи. */
    dirtyBuckets: number;
    /** Прочитано ли хранилище с диска. */
    loaded: boolean;
}

/*
 * 1: состав файла и признак неизменности по дате и размеру.
 * 2: хэш объекта git — сверка без чтения файла.
 * 3: details — строки Import, private, local и вложенные объявления.
 * 5: сводка return и возвращаемый приватный класс у Macro.
 */
const STORE_VERSION = 5;
/** Версия корзин: командная строка читает их сама, см. cli/projectCatalog. */
export const RSL_CATALOG_STORE_VERSION = STORE_VERSION;
const DEFAULT_BUCKETS = 32;
const SAVE_DEBOUNCE_MS = 5000;

function bucketOf(uri: string, buckets: number): number {
    let hash = 2166136261;

    for (let at = 0; at < uri.length; at++) {
        hash ^= uri.charCodeAt(at);
        hash = Math.imul(hash, 16777619);
    }

    return Math.abs(hash) % buckets;
}

/** Что известно о файле между сохранениями: без состава. */
interface IRslCatalogEntry {
    stamp: IRslCatalogStamp;
    /** Запись сделана в этой сессии по прочитанному файлу или сверена git. */
    confirmed: boolean;
    blob?: string;
}

export class RslCatalogStore {
    private readonly buckets: number;
    private directory: string | undefined;
    /**
     * Что известно о файлах: только отпечаток и признак сверки.
     *
     * Состав файла здесь НЕ живёт. Рабочий каталог держит свой экземпляр, и
     * второй, лежавший тут ради следующего сохранения, стоил на проекте из
     * 6165 модулей и 98 640 объявлений около 16 МиБ — при том, что нужен он
     * ровно в момент записи корзины.
     */
    private entries = new Map<string, IRslCatalogEntry>();
    /**
     * Состав, ещё не дошедший до диска.
     *
     * null — файл удалён и должен исчезнуть из корзины. Живёт до ближайшего
     * сохранения: корзина читается с диска, правится этими записями и пишется
     * обратно.
     */
    private pending = new Map<string, IRslCatalogRecord | null>();
    private dirty = new Set<number>();
    private saveTimer: NodeJS.Timeout | undefined;
    private loadedFromDisk = false;
    /** Что git знает о файлах проекта: см. useGitSnapshot. */
    private gitSnapshot: Promise<IRslGitSnapshot | undefined> | undefined;
    /** Файлы, изменённые в этой сессии: хэшу из снимка git они не равны. */
    private changedSinceSnapshot = new Set<string>();
    /** Записей, сверенных через git без чтения, при последней загрузке. */
    private trustedByGit = 0;
    /** Незаконченные записи: их обязан дождаться flush. */
    private inFlight = new Set<Promise<void>>();
    /**
     * Текущее сохранение: следующее ждёт его.
     *
     * Отложенное сохранение и явный flush иначе идут одновременно, и то, что
     * началось раньше со старым снимком, переименовывает свой временный файл
     * последним — поверх свежего. Терялись при этом ровно те записи, которые
     * добавились между двумя сохранениями.
     */
    private saving: Promise<void> = Promise.resolve();
    private readonly saveDebounceMs: number;

    constructor(private options: IRslCatalogStoreOptions = {}) {
        this.buckets = Math.max(1, options.buckets ?? DEFAULT_BUCKETS);
        this.saveDebounceMs = options.saveDebounceMs ?? SAVE_DEBOUNCE_MS;
    }

    configurePersistence(directory: string | undefined): void {
        this.directory = directory ? path.resolve(directory) : undefined;
        this.entries.clear();
        this.pending.clear();
        this.dirty.clear();
        this.loadedFromDisk = false;
    }

    /**
     * Читает сохранённый состав проекта.
     *
     * Возвращает записи только тех файлов, которые есть в проекте сейчас:
     * файл могли удалить или переименовать, пока сервер не работал, и
     * показывать его символы в Ctrl+T было бы враньём.
     */
    async load(
        workspaceUris: readonly string[],
        onRecord?: (record: IRslCatalogRecord) => void | Promise<void>
    ): Promise<number> {
        this.entries.clear();
        this.pending.clear();
        this.loadedFromDisk = true;
        this.trustedByGit = 0;

        if (!this.directory) {
            return 0;
        }

        const known = new Set(workspaceUris);
        let restored = 0;

        for (let bucket = 0; bucket < this.buckets; bucket++) {
            let raw: string;

            try {
                raw = await fs.promises.readFile(
                    this.bucketPath(bucket),
                    "utf8"
                );
            } catch {
                /* Корзины нет: обычное состояние первого запуска. */
                continue;
            }

            let parsed: ISerializedCatalogBucket;

            try {
                parsed = JSON.parse(raw) as ISerializedCatalogBucket;
            } catch (error) {
                this.options.log?.(
                    "Сохранённый каталог повреждён и пропущен: " + error
                );

                continue;
            }

            if (!parsed || parsed.version !== STORE_VERSION) {
                continue;
            }

            for (const record of parsed.files || []) {
                if (!known.has(record.uri)) {
                    continue;
                }

                /* Сверит её confirmByGit, когда git ответит. */
                this.entries.set(record.uri, {
                    stamp: record.stamp,
                    confirmed: false,
                    blob: record.blob
                });
                restored++;

                /*
                 * Состав отдаётся вызывающему и здесь не остаётся. Он нужен
                 * один раз — чтобы наполнить рабочий каталог, — и держать его
                 * ради этого всю сессию незачем. Отдаётся по одной записи, а
                 * не массивом: иначе в памяти всё равно оказался бы весь
                 * состав проекта разом.
                 */
                await onRecord?.(record);
            }
        }

        return restored;
    }

    /**
     * Изменился ли файл с тех пор, как ЭТА сессия его прочитала.
     *
     * Прежде здесь стояло, что ошибка безопасна: изменённый файл, признанный
     * прежним, перечитает наблюдатель за файлами. Для правки при работающем
     * сервере это верно, а для правки между запусками — нет: наблюдатель её не
     * видел и не увидит, а постоянные записи существуют ровно ради этого
     * случая. Поэтому дата и размер сверяются только у записи, которую эта
     * сессия уже подтвердила чтением, — см. IRslCatalogRecord.confirmed.
     */
    /**
     * Снимок git этой сессии: им сверяются записи при загрузке и им же
     * помечаются новые записи. Задаётся до load.
     */
    useGitSnapshot(
        snapshot: Promise<IRslGitSnapshot | undefined> | undefined
    ): void {
        this.gitSnapshot = snapshot;
        this.changedSinceSnapshot.clear();
    }

    /** Сколько записей при последней загрузке сверено через git. */
    get gitTrustedFiles(): number {
        return this.trustedByGit;
    }

    /**
     * Сверить восстановленные записи через git, не читая файлы.
     *
     * Отдельным шагом после load, а не внутри: восстановленный Ctrl+T не
     * должен ждать git, а git на Windows отвечает секунды. Ждёт сверку только
     * фоновый обход — ему дождаться дешевле, чем перечитать проект.
     *
     * Хэш записи должен совпасть с хэшем, который git даёт сейчас, а файл не
     * должен числиться изменённым. Размер сверяется сверх того: он отсекает
     * запись, помеченную хэшем, когда файл уже правили (правка между снимком
     * git и чтением). Дату не сверяет — checkout и pull её меняют, не меняя
     * содержимого. Сверенная запись получает текущий признак файла: с ним
     * сверяются следующие обходы.
     *
     * Возвращает, сколько записей сверено.
     */
    async confirmByGit(): Promise<number> {
        const git = await this.gitSnapshot?.catch(() => undefined);

        if (!git) {
            return 0;
        }

        const candidates = [...this.entries].filter(([uri, entry]) =>
            !entry.confirmed && !!entry.blob &&
            git.cleanBlob(uri) === entry.blob
        );

        for (let at = 0; at < candidates.length; at += 64) {
            await Promise.all(candidates.slice(at, at + 64).map(
                async ([uri, entry]) => {
                    const stamp = await stampOf(uri);

                    /* Запись могли сменить, пока шёл stat. */
                    if (
                        !stamp || stamp.size !== entry.stamp.size ||
                        this.entries.get(uri) !== entry
                    ) {
                        return;
                    }

                    entry.stamp = stamp;
                    entry.confirmed = true;
                    this.trustedByGit++;
                }
            ));
        }

        return this.trustedByGit;
    }

    /** Хэш git для новой записи: только если файл не менялся в сессии. */
    private async blobOf(uri: string): Promise<string | undefined> {
        if (!this.gitSnapshot || this.changedSinceSnapshot.has(uri)) {
            return undefined;
        }

        const git = await this.gitSnapshot.catch(() => undefined);

        return git?.cleanBlob(uri);
    }

    async isUnchanged(uri: string): Promise<boolean> {
        const record = this.entries.get(uri);

        /*
         * Несверенная запись неизменности не доказывает: см. IRslCatalogStamp.
         * Так фоновый обход читает восстановленный проект один раз за сессию,
         * а повторные обходы — уже нет.
         */
        if (!record || !record.confirmed) {
            return false;
        }

        const stamp = await stampOf(uri);

        return !!stamp &&
            stamp.size === record.stamp.size &&
            stamp.mtimeMs === record.stamp.mtimeMs;
    }

    /**
     * Запомнить состав файла.
     *
     * Обход зовёт запись, не дожидаясь её: он занят своим делом, а запись
     * начинается с обращения к файловой системе за датой. Поэтому незаконченные
     * записи учитываются, и flush ждёт их — иначе состав последних файлов
     * обхода не попадал бы на диск.
     */
    record(
        uri: string,
        declarations: readonly IRslDeclarationDescriptor[],
        imports: readonly string[],
        fileReferences: readonly string[],
        details?: IRslFileDetails
    ): Promise<void> {
        const running = this.write(
            uri, declarations, imports, fileReferences, details
        )
            .finally(() => this.inFlight.delete(running));

        this.inFlight.add(running);

        return running;
    }

    private async write(
        uri: string,
        declarations: readonly IRslDeclarationDescriptor[],
        imports: readonly string[],
        fileReferences: readonly string[],
        details?: IRslFileDetails
    ): Promise<void> {
        const [stamp, blob] = await Promise.all([
            stampOf(uri),
            this.blobOf(uri)
        ]);

        if (!stamp) {
            return;
        }

        /*
         * Состав не изменился — переписывать корзину незачем.
         *
         * Запись, сверенная через git, приходит сюда, когда файл всё же
         * прочитали (открыли в редакторе): состав тот же, и корзина на диске
         * верна.
         */
        const previous = this.entries.get(uri);
        if (
            previous?.confirmed && previous.blob && previous.blob === blob &&
            previous.stamp.size === stamp.size &&
            previous.stamp.mtimeMs === stamp.mtimeMs
        ) {
            return;
        }

        /* Запись этой сессии: файл только что прочитали. */
        this.entries.set(uri, { stamp, confirmed: true, blob });
        this.pending.set(uri, {
            uri,
            stamp,
            blob,
            declarations: [...declarations],
            imports: [...imports],
            fileReferences: [...fileReferences],
            details
        });
        this.dirty.add(bucketOf(uri, this.buckets));
        this.scheduleSave();
    }

    /** Файл изменился или удалён: запись о нём больше не годится. */
    invalidate(uri: string): void {
        /* Содержимое уже не то, что в снимке git: хэш к нему не приложить. */
        this.changedSinceSnapshot.add(uri);

        if (!this.entries.delete(uri) && !this.pending.has(uri)) {
            return;
        }

        /* Удаление тоже ждёт сохранения: иначе оно не дойдёт до корзины. */
        this.pending.set(uri, null);
        this.dirty.add(bucketOf(uri, this.buckets));
        this.scheduleSave();
    }

    /**
     * Сверена ли запись чтением в ЭТОЙ сессии.
     *
     * Синхронно и без обращения к диску: обход спрашивает это на каждый файл
     * проекта, решая, ставить ли его в очередь.
     */
    isConfirmed(uri: string): boolean {
        return this.entries.get(uri)?.confirmed === true;
    }

    /** Содержимое, с которым сверена запись; несверенной — нет. */
    confirmedIdentity(
        uri: string
    ): { blob?: string; mtimeMs: number; size: number } | undefined {
        const entry = this.entries.get(uri);

        return entry?.confirmed
            ? { ...entry.stamp, blob: entry.blob }
            : undefined;
    }

    /** Есть ли о файле запись, хотя бы и несверенная. */
    has(uri: string): boolean {
        return this.entries.has(uri);
    }

    /** Проект сменился: записи о чужих файлах не нужны. */
    retainWorkspaceFiles(uris: readonly string[]): void {
        const known = new Set(uris);

        for (const uri of [...this.entries.keys()]) {
            if (!known.has(uri)) {
                this.invalidate(uri);
            }
        }
    }

    get stats(): IRslCatalogStoreStats {
        return {
            files: this.entries.size,
            pendingDeclarations: this.declarationCount(),
            dirtyBuckets: this.dirty.size,
            loaded: this.loadedFromDisk
        };
    }

    /**
     * Сколько объявлений держат записи.
     *
     * Второй экземпляр состава проекта: рабочий каталог держит свой, а этот
     * нужен, чтобы перезаписать корзину при следующем сохранении. На 6165
     * модулях и 98 640 объявлениях это около 16 МиБ, и в отчёте о памяти они
     * были не видны вовсе — назывались только файлы.
     *
     * Считается по требованию: отчёт спрашивают руками, а держать счётчик
     * ради него значило бы обновлять его на каждой записи.
     */
    private declarationCount(): number {
        let count = 0;

        for (const record of this.pending.values()) {
            count += record ? record.declarations.length : 0;
        }

        return count;
    }

    /**
     * Записать всё немедленно.
     *
     * Отложенное сохранение при этом снимается: оно записало бы то же самое,
     * но уже после того, как вызывающий счёл работу законченной. Именно так
     * проверки ловили ENOTEMPTY — отложенная запись создавала файл в каталоге,
     * который тест в этот момент удалял.
     */
    flush(): Promise<void> {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }

        this.saving = this.saving.then(() => this.flushOnce());

        return this.saving;
    }

    private async flushOnce(): Promise<void> {
        /* Записи, начатые обходом и ещё не дошедшие до памяти. */
        while (this.inFlight.size > 0) {
            await Promise.allSettled([...this.inFlight]);
        }

        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }

        if (!this.directory || this.dirty.size === 0) {
            return;
        }

        const pending = [...this.dirty];

        this.dirty.clear();

        try {
            await fs.promises.mkdir(this.directory, { recursive: true });
        } catch (error) {
            /*
             * Корзины возвращаются в очередь — как и при отказе самой записи.
             *
             * Отказ mkdir прежде был единственным путём, на котором очередь
             * терялась: dirty уже очищена, работы для следующего flush нет, и
             * сохранённый состав отстаёт от памяти до конца сеанса.
             */
            pending.forEach(bucket => this.dirty.add(bucket));
            this.options.log?.(
                "Не удалось создать каталог сохранённого состава: " + error
            );

            return;
        }

        /* Что изменилось, разложено по корзинам: остальное лежит на диске. */
        const changes = new Map<number, Map<string, IRslCatalogRecord | null>>();

        for (const [uri, record] of this.pending) {
            const bucket = bucketOf(uri, this.buckets);

            if (!pending.includes(bucket)) {
                continue;
            }

            const list = changes.get(bucket) || new Map();

            list.set(uri, record);
            changes.set(bucket, list);
        }

        for (const bucket of pending) {
            const applied = changes.get(bucket) || new Map();
            const written = await this.saveBucket(bucket, applied);

            if (!written) {
                /*
                 * Запись не удалась — изменения остаются несохранёнными.
                 * Забыть их значило бы потерять состав молча: на диске старое,
                 * в памяти ничего, и никаких признаков незаконченной работы.
                 */
                this.dirty.add(bucket);

                continue;
            }

            for (const [uri, snapshot] of applied) {
                /*
                 * Снимается только то, что и записали.
                 *
                 * Пока корзина писалась, обход мог прислать более свежий
                 * состав того же файла. Безусловное удаление стирало эту
                 * запись: на диске оставалась прежняя версия, в памяти —
                 * пусто, и следующий запуск возвращал старое.
                 */
                if (this.pending.get(uri) === snapshot) {
                    this.pending.delete(uri);
                } else {
                    this.dirty.add(bucket);
                }
            }
        }
    }

    /**
     * Переписать корзину, применив к ней изменения.
     *
     * Корзина читается с диска и правится, а не собирается из памяти: состав
     * неизменившихся файлов в памяти больше не живёт. Читается ровно та
     * корзина, которой изменения касаются, — их 32, и правка одного файла
     * трогает одну.
     */
    /** Состав корзины на диске с наложенными изменениями. */
    private async mergeBucket(
        bucket: number,
        changes: Map<string, IRslCatalogRecord | null>
    ): Promise<IRslCatalogRecord[]> {
        const known = new Map<string, IRslCatalogRecord>();

        try {
            const raw = await fs.promises.readFile(
                this.bucketPath(bucket),
                "utf8"
            );
            const parsed = JSON.parse(raw) as ISerializedCatalogBucket;

            if (parsed && parsed.version === STORE_VERSION) {
                for (const record of parsed.files || []) {
                    known.set(record.uri, record);
                }
            }
        } catch {
            /* Корзины ещё нет или она повреждена: перепишем целиком. */
        }

        for (const [uri, record] of changes) {
            if (record) {
                known.set(uri, record);
            } else {
                known.delete(uri);
            }
        }

        /*
         * Файлы, выбывшие из проекта, в корзине не остаются: retainWorkspaceFiles
         * снимает их из entries, но на диск это доходит только здесь.
         */
        for (const uri of [...known.keys()]) {
            if (!this.entries.has(uri) && !changes.has(uri)) {
                known.delete(uri);
            }
        }

        /* Порядок задан: иначе один и тот же состав давал бы разные файлы. */
        return [...known.values()].sort((left, right) =>
            left.uri < right.uri ? -1 : (left.uri > right.uri ? 1 : 0));
    }

    private async saveBucket(
        bucket: number,
        changes: Map<string, IRslCatalogRecord | null>
    ): Promise<boolean> {
        if (!isRslIndexWritable()) {
            /* Каталог занят другим процессом: см. RslIndexWriterLock. */
            return true;
        }

        const target = this.bucketPath(bucket);
        const files = await this.mergeBucket(bucket, changes);

        try {
            if (files.length === 0) {
                await fs.promises.rm(target, { force: true });

                return true;
            }

            /* Через временный файл: оборванная запись оставила бы огрызок. */
            const temporary = target + ".tmp";
            const payload: ISerializedCatalogBucket = { version: STORE_VERSION, files };

            await fs.promises.writeFile(
                temporary,
                JSON.stringify(payload),
                "utf8"
            );
            await fs.promises.rename(temporary, target);

            return true;
        } catch (error) {
            this.options.log?.(
                "Не удалось сохранить состав проекта: " + error
            );

            /* Вызывающий вернёт корзину в очередь: см. flushOnce. */
            return false;
        }
    }

    private bucketPath(bucket: number): string {
        return path.join(
            this.directory || "",
            "catalog-" + String(bucket).padStart(3, "0") + ".json"
        );
    }

    private scheduleSave(): void {
        if (!this.directory || this.saveTimer) {
            return;
        }

        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush();
        }, this.saveDebounceMs);
        this.saveTimer.unref?.();
    }
}

async function stampOf(uri: string): Promise<IRslCatalogStamp | undefined> {
    let filePath: string;

    try {
        filePath = fileURLToPath(uri);
    } catch {
        return undefined;
    }

    try {
        const stat = await fs.promises.stat(filePath);

        return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
        return undefined;
    }
}
