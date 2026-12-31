import * as fs from "fs";
import { uriToPath } from "../core/identity/filePath";
import { isRslIndexWritable } from "../core/indexDirectory";
import {
    RslBucketStore,
    type IRslBucketStoreOptions
} from "../core/savedFile";

import { decodeRslSourceText } from "../core/textDecoding";
import { contentFingerprint } from "./contentFingerprint";
import type { RslReferenceGraph } from "./referenceGraph";
import { pathListKey, uriKey, type UriKey } from "../core/identity/uriKey";
import {
    RslRequestSourceCache,
    type IRslReadSource
} from "./requestSourceCache";

import { isSameFileStamp, readFileStamp, stableBucket } from "../core/fileStamp";
/**
 * Постоянные записи о ссылках: что и куда ссылается в закрытых файлах.
 *
 * Find All References сегодня для каждого файла-кандидата читает его с диска,
 * лексирует, разбирает и разрешает имена заново. На проверенном проекте
 * популярное имя даёт 2533 файла-кандидата на 66 МБ, и один только их разбор
 * стоит 4,2 секунды — при каждом запросе, сколько бы раз его ни повторили.
 *
 * Разрешённые ссылки записываются по файлам и переживают перезапуск. Запись
 * появляется тогда, когда файл всё равно пришлось разобрать, поэтому индекс
 * ничего не стоит ни при индексации проекта, ни в памяти до первого запроса.
 *
 * Запись хранится по имени, а не по цели: разбирая файл ради одного символа,
 * мы уже разрешили ВСЕ вхождения этого имени, и следующий вопрос про другой
 * символ с тем же именем ответится без чтения.
 */

/** Одна разрешённая ссылка: куда ведёт и где написана. */
export interface IRslShardReference {
    /**
     * Устойчивое тождество цели: см. rslSymbolRefKey.
     *
     * Идентичность файла и номер объявления — и больше ничего. В формате
     * 1 сюда входили границы объявления, и сдвиг от правки выше по файлу
     * делал цель другим символом.
     */
    targetKey: string;
    startLine: number;
    startCharacter: number;
    endLine: number;
    endCharacter: number;
    /** Это само объявление, а не обращение к нему. */
    isDeclaration: boolean;
}

/**
 * Признак неизменности файла без его чтения.
 *
 * Отпечаток содержимого надёжнее, но требует прочитать файл — то есть ровно то,
 * чего запись и должна избежать. Поэтому неизменность проверяется по stat, а от
 * правок, сделанных при работающем сервере, запись защищает наблюдатель за
 * файлами: он зовёт invalidate. Правка при выключенном сервере меняет дату, и
 * запись отбрасывается по ней.
 */
interface IRslShardStamp {
    mtimeMs: number;
    size: number;
    /**
     * Отпечаток содержимого; см. contentFingerprint.
     *
     * Дата и размер — не основание считать файл прежним: их сохраняют системы
     * контроля версий и утилиты копирования, а правка одинаковой длины не
     * меняет ни того ни другого. Для Rename цена такой ошибки — правка по
     * устаревшим диапазонам, то есть испорченный файл.
     */
    fingerprint: string;
}

interface IRslShardEntry {
    /**
     * Написание URI, по которому файл открывают.
     *
     * Ключом служит идентичность файла, а по ней нельзя ни перейти, ни
     * записать её в хранилище.
     */
    uri: string;
    stamp: IRslShardStamp;
    /** Имя -> все его разрешённые вхождения в этом файле. */
    names: Map<string, IRslShardReference[]>;
    /**
     * Отпечаток сверен с диском в этой сессии.
     *
     * На диск не пишется: после перезапуска доверять прежней сверке нельзя.
     * Записи, сделанной в этой сессии, сверка не нужна — файл только что
     * прочитали. Восстановленную сверяет первое же обращение, и стоит это
     * одного чтения на файл за сессию: разбор и разрешение имён — то, ради
     * чего запись и заведена, — не повторяются.
     */
    confirmed?: boolean;
}

interface ISerializedShard {
    version: number;
    /** С какими библиотеками посчитано: см. pathListKey. */
    libraries: string;
    files: Array<{
        uri: string;
        mtimeMs: number;
        size: number;
        fingerprint?: string;
        names: Array<{ name: string; refs: IRslShardReference[] }>;
    }>;
}

export type IRslReferenceShardOptions = IRslBucketStoreOptions;

export interface IRslReferenceShardStats {
    /** Сколько файлов описано в загруженных корзинах. */
    files: number;
    /** Сколько имён в них описано. */
    names: number;
    /** Сколько корзин уже прочитано с диска. */
    loadedBuckets: number;
    /** Сколько корзин ждёт записи. */
    dirtyBuckets: number;
}

/*
 * 1: имя -> разрешённые ссылки, неизменность по дате и размеру.
 * 2: тождество цели устойчивое — идентичность файла и номер объявления.
 *
 * Записи версии 1 не мигрируются: их тождество собрано из положения
 * объявления, и восстановить по нему номер нечем. Они отбрасываются, а
 * новые появятся при первом же запросе.
 *
 * 4: обращения к приватным членам базы из другого файла.
 * 5: private строкой выше объявления.
 * 6: имена, которых файл сам не видит: targetKey — RSL_UNSEEN.
 * 8: члены после вызова и скобок, методы в R2M.
 * 10: ссылки на функции библиотек.
 * 11: каталоги библиотек, с которыми ссылки посчитаны.
 * 12: имена внутри With; ExecMacroFile с неизвестным файлом.
 * 16: предок открытого класса — закрытый класс того же файла.
 * 17: объект отдаёт закрытая процедура другого файла.
 */
const SHARD_VERSION = 17;
const DEFAULT_BUCKETS = 64;
const SAVE_DEBOUNCE_MS = 3000;

export class RslReferenceShardStore extends RslBucketStore {
    /**
     * Граф ссылок всего проекта, если его ведут.
     *
     * Записи по именам появляются после поиска, граф — заранее. Поиск сперва
     * спрашивает граф, и до записей доходят только файлы, за которые он не
     * отвечает.
     */
    graph: RslReferenceGraph | undefined;
    /** Прочитанные корзины: номер -> записи файлов. */
    /* Ключ — идентичность файла; исходный URI лежит в самой записи. */
    private loaded = new Map<number, Map<UriKey, IRslShardEntry>>();
    private loading = new Map<number, Promise<void>>();
    private workspaceUris: Set<UriKey> | undefined;
    private libraries: readonly string[] = [];
    private librariesKey = "";
    /** Устаревшие записи корзин, которые ещё не прочитаны с диска. */
    private readonly forgotten = new Set<UriKey>();

    constructor(private options: IRslReferenceShardOptions = {}) {
        super("refs-", "записей о ссылках", options, {
            buckets: DEFAULT_BUCKETS,
            saveDebounceMs: SAVE_DEBOUNCE_MS
        });
    }

    configurePersistence(directory: string | undefined): void {
        super.configurePersistence(directory);
        this.forgotten.clear();
        this.loaded.clear();
        this.loading.clear();
    }

    /**
     * Разрешённые ссылки этого имени в этом файле.
     *
     * undefined — записи нет или она устарела: файл придётся прочитать. Пустой
     * массив — тоже ответ: имя в файле есть, но ни одна его встреча никуда не
     * ведёт. Без этого различия такой файл перечитывался бы каждый раз.
     */
    async lookup(
        uri: string,
        name: string,
        /* Прочитанное за этот запрос: чтобы файл не читался дважды. */
        sources?: RslRequestSourceCache
    ): Promise<IRslShardReference[] | undefined> {
        const entry = await this.entryOf(uri);

        if (!entry) {
            return undefined;
        }

        /*
         * Сверенная запись отвечает сразу.
         *
         * Ни stat, ни чтения: правки этой сессии снимают запись через
         * наблюдателя за файлами, а между сессиями её сверяет первое
         * обращение. Прежде здесь был stat на каждый файл-кандидат — на
         * популярном имени это 2533 обращения к файловой системе при каждом
         * повторном поиске.
         */
        if (entry.confirmed) {
            return entry.names.get(name);
        }

        if (!await this.confirm(uri, entry, sources)) {
            return undefined;
        }

        return entry.names.get(name);
    }

    /**
     * Сверить восстановленную запись с содержимым файла.
     *
     * Дата и размер проверяются первыми: они дешевле и отсеивают обычную
     * правку. Совпали — читается содержимое, потому что правка одинаковой
     * длины с восстановленной датой их не меняет, а Rename по устаревшим
     * диапазонам портит файл молча.
     */
    private async confirm(
        uri: string,
        entry: IRslShardEntry,
        sources?: RslRequestSourceCache
    ): Promise<boolean> {
        const stamp = await readFileStamp(uri);

        if (!stamp || !isSameFileStamp(stamp, entry.stamp)) {
            this.forgetEntry(uri);

            return false;
        }

        /*
         * Чтение общее с индексом References: см. RslRequestSourceCache.
         *
         * Оба проверяют актуальность одних и тех же файлов, и в холодной сессии
         * один файл читался, декодировался и хешировался по два раза за один
         * запрос: сперва здесь, потом в индексе.
         */
        const read = sources
            ? await sources.read(uri)
            : await readOwnSource(uri);

        if (!read) {
            this.forgetEntry(uri);

            return false;
        }

        if (read.fingerprint !== entry.stamp.fingerprint) {
            this.forgetEntry(uri);

            return false;
        }

        entry.confirmed = true;

        return true;
    }

    /**
     * Запомнить разрешённые ссылки имени в файле.
     *
     * Текст берётся у вызывающего: он его только что прочитал и разобрал, а
     * отпечаток по готовой строке ничего не стоит. Читать файл здесь ещё раз
     * значило бы удвоить ту работу, ради которой запись и заводится.
     */
    async record(
        uri: string,
        name: string,
        references: readonly IRslShardReference[],
        source: string
    ): Promise<void> {
        const stat = await readFileStamp(uri);

        if (!stat) {
            return;
        }

        const stamp: IRslShardStamp = {
            ...stat,
            fingerprint: contentFingerprint(source)
        };
        const key = uriKey(uri);
        const bucket = stableBucket(key, this.buckets);

        this.followLibraries();
        await this.ensureBucket(bucket);

        const entries = this.loaded.get(bucket);

        if (!entries) {
            return;
        }

        /*
         * Прежние имена достаются новой записи только при том же содержимом.
         *
         * Сравнивается отпечаток, а не дата с размером. Иначе подмена той же
         * длины с восстановленной датой оставляла бы в записи имена от старого
         * текста: пересчитали имя A — имя B осталось прежним, а запись после
         * record считается сверенной, и содержимое больше никто не проверит.
         */
        const known = entries.get(key);
        const reusable = known &&
            known.stamp.fingerprint === stamp.fingerprint;
        const entry = reusable
            ? known
            : { uri, stamp, names: new Map<string, IRslShardReference[]>() };

        /* Дата могла измениться при том же содержимом: она тоже обновляется. */
        entry.stamp = stamp;
        /* Запись этой сессии сверена по построению: текст только что читали. */
        entry.confirmed = true;
        entry.names.set(name, [...references]);
        /* Написание могло прийти другое: наружу отдаётся последнее. */
        entry.uri = uri;
        entries.set(key, entry);
        this.dirty.add(bucket);
        this.scheduleSave();
    }

    /**
     * Файл изменился: всё, что о нём записано, устарело.
     *
     * Кого ещё задело изменение, знает граф, и он назовёт их сам. Пока он
     * пуст, спросить некого, поэтому забываются все.
     */
    invalidate(uri: string): void {
        if (this.isBlind) {
            this.forgetAll();
        } else {
            this.forgetEntry(uri);
        }
    }

    /** Граф ведут, но он ещё не построен: см. invalidate. */
    private get isBlind(): boolean {
        return this.graph?.size === 0;
    }

    /** Куда ведут имена, больше не известно ни об одном файле. */
    forgetAll(): void {
        this.loading.clear();

        for (let bucket = 0; bucket < this.buckets; bucket++) {
            this.loaded.set(bucket, new Map());
            this.dirty.add(bucket);
        }

        this.forgotten.clear();
    }

    /**
     * Библиотеки другие — имена могут вести в другие файлы.
     *
     * Какие они сейчас, знает граф: второй раз их сюда не передают, чтобы
     * записи и граф не разошлись.
     */
    private followLibraries(): void {
        const current = this.graph?.libraries || [];

        if (current === this.libraries) {
            return;
        }

        const key = pathListKey(current);

        this.libraries = current;

        if (key !== this.librariesKey) {
            this.librariesKey = key;
            this.loaded.clear();
            this.loading.clear();
            this.dirty.clear();
        }
    }

    /** Файлов проекта больше нет: их записи не нужны. */
    retainWorkspaceFiles(uris: readonly string[]): void {
        this.workspaceUris = new Set(uris.map(uri => uriKey(uri)));

        for (const [bucket, entries] of this.loaded) {
            for (const key of [...entries.keys()]) {
                if (!this.workspaceUris.has(key)) {
                    entries.delete(key);
                    this.dirty.add(bucket);
                }
            }
        }
    }

    get stats(): IRslReferenceShardStats {
        let files = 0;
        let names = 0;

        for (const entries of this.loaded.values()) {
            files += entries.size;

            for (const entry of entries.values()) {
                names += entry.names.size;
            }
        }

        return {
            files,
            names,
            loadedBuckets: this.loaded.size,
            dirtyBuckets: this.dirty.size
        };
    }

    protected async saveBuckets(pending: readonly number[]): Promise<void> {
        for (const bucket of pending) {
            if (!await this.saveBucket(bucket)) {
                /* Запись не удалась: корзина ждёт следующего раза. */
                this.dirty.add(bucket);
            }
        }
    }

    private forgetEntry(uri: string): void {
        const key = uriKey(uri);
        const bucket = stableBucket(key, this.buckets);
        const entries = this.loaded.get(bucket);

        if (!entries || this.loading.has(bucket)) {
            this.forgotten.add(key);
            this.dirty.add(bucket);
        } else if (entries.delete(key)) {
            this.dirty.add(bucket);
        }
    }

    private async entryOf(uri: string): Promise<IRslShardEntry | undefined> {
        const key = uriKey(uri);
        const bucket = stableBucket(key, this.buckets);

        this.followLibraries();
        await this.ensureBucket(bucket);

        return this.loaded.get(bucket)?.get(key);
    }

    /**
     * Корзина читается по первому обращению.
     *
     * Держать в памяти все ссылки проекта незачем: запрос касается одного
     * имени, а корзина — одной шестьдесят четвёртой файлов.
     */
    private ensureBucket(bucket: number): Promise<void> {
        /* Сначала чтение: корзина на месте, но ещё пуста. */
        const running = this.loading.get(bucket);

        if (running) {
            return running;
        }

        if (this.loaded.has(bucket)) {
            return Promise.resolve();
        }

        const promise = this.loadBucket(bucket).finally(() => {
            if (this.loading.get(bucket) === promise) {
                this.loading.delete(bucket);
            }
        });

        this.loading.set(bucket, promise);

        return promise;
    }

    private async loadBucket(bucket: number): Promise<void> {
        const entries = new Map<UriKey, IRslShardEntry>();

        this.loaded.set(bucket, entries);

        /*
         * Без графа записи прошлого запуска не проверить: сам файл мог
         * остаться прежним, а модуль, в который ведёт имя, — нет.
         */
        if (!this.directory || this.isBlind) {
            return;
        }

        let raw: string;

        try {
            raw = await fs.promises.readFile(
                this.bucketPath(bucket),
                "utf8"
            );
        } catch {
            /* Корзины ещё нет: это обычное состояние до первого запроса. */
            return;
        }

        let parsed: ISerializedShard;

        try {
            parsed = JSON.parse(raw) as ISerializedShard;
        } catch (error) {
            this.options.log?.(
                "Запись о ссылках повреждена и пропущена: " + error
            );

            return;
        }

        if (
            !parsed || parsed.version !== SHARD_VERSION ||
            parsed.libraries !== this.librariesKey
        ) {
            return;
        }

        for (const file of parsed.files || []) {
            const key = uriKey(file.uri);

            if (this.workspaceUris && !this.workspaceUris.has(key) ||
                this.forgotten.delete(key)) {
                continue;
            }

            if (!file.fingerprint) {
                /* Запись прежнего формата: сверять её нечем. */
                continue;
            }

            entries.set(key, {
                uri: file.uri,
                stamp: {
                    mtimeMs: file.mtimeMs,
                    size: file.size,
                    fingerprint: file.fingerprint
                },
                names: new Map(
                    (file.names || []).map(item => [item.name, item.refs])
                )
            });
        }
    }

    /** Записана ли корзина: false обязывает вернуть её в очередь. */
    private async saveBucket(bucket: number): Promise<boolean> {
        if (!isRslIndexWritable()) {
            /* Каталог занят другим процессом: см. RslIndexWriterLock. */
            return true;
        }

        /* Забытое в непрочитанной корзине надо убрать и с диска. */
        await this.ensureBucket(bucket);

        const entries = this.loaded.get(bucket);

        if (!entries || !this.directory) {
            /* Писать нечего — это не отказ. */
            return true;
        }

        const payload: ISerializedShard = {
            version: SHARD_VERSION,
            libraries: this.librariesKey,
            files: [...entries.values()].map(entry => ({
                uri: entry.uri,
                mtimeMs: entry.stamp.mtimeMs,
                size: entry.stamp.size,
                fingerprint: entry.stamp.fingerprint,
                names: [...entry.names.entries()].map(([name, refs]) => ({
                    name,
                    refs
                }))
            }))
        };

        return this.writeBucket(
            bucket,
            payload.files.length > 0 ? payload : undefined
        );
    }
}

/** Своё чтение, когда общего кэша запроса нет: см. RslRequestSourceCache. */
async function readOwnSource(
    uri: string
): Promise<IRslReadSource | undefined> {
    try {
        const source = decodeRslSourceText(
            await fs.promises.readFile(uriToPath(uri))
        );

        return { source, fingerprint: contentFingerprint(source) };
    } catch {
        return undefined;
    }
}
