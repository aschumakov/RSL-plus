import * as fs from "fs";
import { isRslIndexWritable } from "../core/indexDirectory";
import {
    RslBucketStore,
    type IRslBucketStoreOptions
} from "../core/savedFile";

import type {
    IRslDeclarationDescriptor,
    IRslFileDetails
} from "../analysis/declarationExtractor";
import type { IRslGitSnapshot } from "./gitSnapshot";

import {
    type IRslFileStamp,
    isSameFileStamp,
    readFileStamp,
    stableBucket
} from "../core/fileStamp";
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
    stamp: IRslFileStamp;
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

export type IRslCatalogStoreOptions = IRslBucketStoreOptions;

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
 * 6: приватные члены класса лежат в самом классе, а не среди скрытых.
 * 7: private строкой выше объявления; значения печатной формы — не параметры.
 * 8: длинное значение не обрывается посреди номера счёта.
 * 9: как запускает SQL процедура с именем ExecSql.
 * 10: массив считается параметрами, только если достался той же команде.
 * 11: то же при каждом её запуске; что делает с текстом и процедура, названная
 *     как протокол.
 * 12: кому процедура отдаёт свой текст; массив — целиком и по порядку.
 * 13: какая процедура передаёт команде массив.
 * 14: ExecMacroFile с неизвестным файлом; строже условия запуска SQL.
 * 16: закрытые классы лежат среди объявлений, а не среди скрытых.
 * 17: сводка return раскрывает закрытые и вложенные процедуры.
 */
const STORE_VERSION = 17;
/** Версия корзин: командная строка читает их сама, см. indexing/projectCatalog. */
export const RSL_CATALOG_STORE_VERSION = STORE_VERSION;
const DEFAULT_BUCKETS = 32;
const SAVE_DEBOUNCE_MS = 5000;

/** Что известно о файле между сохранениями: без состава. */
interface IRslCatalogEntry {
    stamp: IRslFileStamp;
    /** Запись сделана в этой сессии по прочитанному файлу или сверена git. */
    confirmed: boolean;
    blob?: string;
}

export class RslCatalogStore extends RslBucketStore {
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
    private loadedFromDisk = false;
    /** Что git знает о файлах проекта: см. useGitSnapshot. */
    private gitSnapshot: Promise<IRslGitSnapshot | undefined> | undefined;
    /** Файлы, изменённые в этой сессии: хэшу из снимка git они не равны. */
    private changedSinceSnapshot = new Set<string>();
    /** Записей, сверенных через git без чтения, при последней загрузке. */
    private trustedByGit = 0;
    /** Когда снят снимок git: более поздний текст в него не вошёл. */
    private snapshotAt = 0;
    /** Последняя начатая запись файла; отменённых и сменённых здесь нет. */
    private writing = new Map<string, symbol>();
    /** Незаконченные записи: их обязан дождаться flush. */
    private inFlight = new Set<Promise<void>>();

    constructor(private options: IRslCatalogStoreOptions = {}) {
        super("catalog-", "состава проекта", options, {
            buckets: DEFAULT_BUCKETS,
            saveDebounceMs: SAVE_DEBOUNCE_MS
        });
    }

    configurePersistence(directory: string | undefined): void {
        super.configurePersistence(directory);
        this.entries.clear();
        this.pending.clear();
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
     * Снимок git этой сессии: им сверяются записи при загрузке и им же
     * помечаются новые записи. Задаётся до load.
     */
    useGitSnapshot(
        snapshot: Promise<IRslGitSnapshot | undefined> | undefined
    ): void {
        this.gitSnapshot = snapshot;
        this.snapshotAt = Date.now();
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
                    const stamp = await readFileStamp(uri);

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

    /** Хэш git для новой записи: только если файл не менялся после снимка. */
    private async blobOf(
        uri: string,
        stamp: IRslFileStamp
    ): Promise<string | undefined> {
        if (
            !this.gitSnapshot || this.changedSinceSnapshot.has(uri) ||
            stamp.mtimeMs >= this.snapshotAt
        ) {
            return undefined;
        }

        const git = await this.gitSnapshot.catch(() => undefined);

        return git?.cleanBlob(uri);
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
    async isUnchanged(uri: string): Promise<boolean> {
        const record = this.entries.get(uri);

        /*
         * Несверенная запись неизменности не доказывает: см. IRslCatalogRecord.
         * Так фоновый обход читает восстановленный проект один раз за сессию,
         * а повторные обходы — уже нет.
         */
        if (!record || !record.confirmed) {
            return false;
        }

        const stamp = await readFileStamp(uri);

        return !!stamp && isSameFileStamp(stamp, record.stamp);
    }

    /**
     * Запомнить состав файла.
     *
     * Обход зовёт запись, не дожидаясь её: он занят своим делом, а запись ждёт
     * ответа git. Поэтому незаконченные записи учитываются, и flush ждёт их —
     * иначе состав последних файлов обхода не попадал бы на диск.
     *
     * stamp снимает тот, кто читал файл: см. readStampedFile. undefined —
     * содержимое менялось во время чтения, и записи о файле не остаётся.
     */
    record(
        uri: string,
        declarations: readonly IRslDeclarationDescriptor[],
        imports: readonly string[],
        fileReferences: readonly string[],
        details: IRslFileDetails | undefined,
        stamp: IRslFileStamp | undefined
    ): Promise<void> {
        if (!stamp) {
            this.invalidate(uri);

            return Promise.resolve();
        }

        const running = this.write(
            uri, declarations, imports, fileReferences, details, stamp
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
        details: IRslFileDetails | undefined,
        stamp: IRslFileStamp
    ): Promise<void> {
        const own = Symbol(uri);

        this.writing.set(uri, own);

        const blob = await this.blobOf(uri, stamp);

        /* Пока отвечал git, файл изменили или прочитали заново. */
        if (this.writing.get(uri) !== own) {
            return;
        }

        this.writing.delete(uri);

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
            isSameFileStamp(previous.stamp, stamp)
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
        this.dirty.add(stableBucket(uri, this.buckets));
        this.scheduleSave();
    }

    /** Файл изменился или удалён: запись о нём больше не годится. */
    invalidate(uri: string): void {
        /* Содержимое уже не то, что в снимке git: хэш к нему не приложить. */
        this.changedSinceSnapshot.add(uri);
        this.writing.delete(uri);

        if (!this.entries.delete(uri) && !this.pending.has(uri)) {
            return;
        }

        /* Удаление тоже ждёт сохранения: иначе оно не дойдёт до корзины. */
        this.pending.set(uri, null);
        this.dirty.add(stableBucket(uri, this.buckets));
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

    /** Записи, начатые обходом и ещё не дошедшие до памяти. */
    protected async settle(): Promise<void> {
        while (this.inFlight.size > 0) {
            await Promise.allSettled([...this.inFlight]);
        }
    }

    protected async saveBuckets(pending: readonly number[]): Promise<void> {
        /* Что изменилось, разложено по корзинам: остальное лежит на диске. */
        const changes = new Map<number, Map<string, IRslCatalogRecord | null>>();

        for (const [uri, record] of this.pending) {
            const bucket = stableBucket(uri, this.buckets);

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

    /**
     * Переписать корзину, применив к ней изменения.
     *
     * Корзина читается с диска и правится, а не собирается из памяти: состав
     * неизменившихся файлов в памяти больше не живёт. Читается ровно та
     * корзина, которой изменения касаются, — их 32, и правка одного файла
     * трогает одну.
     */
    private async saveBucket(
        bucket: number,
        changes: Map<string, IRslCatalogRecord | null>
    ): Promise<boolean> {
        if (!isRslIndexWritable()) {
            /* Каталог занят другим процессом: см. RslIndexWriterLock. */
            return true;
        }

        const files = await this.mergeBucket(bucket, changes);
        const payload: ISerializedCatalogBucket = {
            version: STORE_VERSION,
            files
        };

        /* Отказ вернёт корзину в очередь: см. saveBuckets. */
        return this.writeBucket(
            bucket,
            files.length > 0 ? payload : undefined
        );
    }
}
