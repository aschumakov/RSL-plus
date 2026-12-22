import * as fs from "fs";
import * as path from "path";

/*
 * Сохранение индексов на диск: одно на все хранилища.
 *
 * Каталог, записи о ссылках, индекс имён и кэш модулей писали файлы каждый
 * по-своему, и одни и те же ошибки — наложение записей, потерянная очередь
 * при отказе mkdir — исправлялись в каждом отдельно.
 */

/**
 * Записать файл через временный.
 *
 * Оборванная запись оставила бы файл наполовину записанным, и следующий
 * запуск счёл бы его порченым.
 */
export async function writeThroughTemporary(
    target: string,
    text: string
): Promise<void> {
    const temporary = target + ".tmp";

    await fs.promises.writeFile(temporary, text, "utf8");
    await fs.promises.rename(temporary, target);
}

/** То же для кэша из одного файла: создаёт каталог и заменяет занятый файл. */
export async function replaceCacheFile(
    target: string,
    text: string
): Promise<void> {
    const temporary = target + ".tmp";

    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(temporary, text, "utf8");

    try {
        await fs.promises.rename(temporary, target);
    } catch (_error) {
        /* Windows не всегда заменяет существующий файл через rename. */
        await fs.promises.unlink(target).catch(() => undefined);
        await fs.promises.rename(temporary, target);
    }
}

/**
 * Очередь сохранений: следующее ждёт предыдущего.
 *
 * Отложенная запись и явный flush пишут один временный файл. При наложении
 * начатая раньше, со старым снимком, переименовывала его последней — поверх
 * свежей — или не находила вовсе и успевала удалить сам кэш.
 */
export class RslSaveQueue {
    private last: Promise<void> = Promise.resolve();

    /** Отказ получает вызывающий; следующим сохранениям он не мешает. */
    run(save: () => Promise<void>): Promise<void> {
        const next = this.last.then(save);

        this.last = next.catch(() => undefined);

        return next;
    }

    /** Начатые сохранения закончены. */
    idle(): Promise<void> {
        return this.last;
    }
}

export interface IRslBucketStoreOptions {
    log?(message: string): void;
    /** Сколько корзин: по одной на файл было бы слишком много мелких файлов. */
    buckets?: number;
    /**
     * Через сколько сохранять после изменения.
     *
     * Проверкам нужно, чтобы на диск писал только явный flush: иначе отложенное
     * сохранение попадает в середину проверки и она меряет не то, что проверяет.
     */
    saveDebounceMs?: number;
}

/**
 * Хранилище, разложенное по файлам-корзинам.
 *
 * Здесь всё, что не зависит от содержимого: какие корзины ждут записи, когда
 * писать и что делать при отказе. Что лежит в корзине, знает наследник.
 */
export abstract class RslBucketStore {
    protected readonly buckets: number;
    protected directory: string | undefined;
    protected readonly dirty = new Set<number>();
    private saveTimer: NodeJS.Timeout | undefined;
    private readonly saves = new RslSaveQueue();
    private readonly saveDebounceMs: number;

    protected constructor(
        /** Начало имени файла корзины. */
        private readonly filePrefix: string,
        /** Что хранится, в родительном падеже: для сообщений об отказах. */
        private readonly contents: string,
        private readonly storeOptions: IRslBucketStoreOptions,
        defaults: { buckets: number; saveDebounceMs: number }
    ) {
        this.buckets = Math.max(1, storeOptions.buckets ?? defaults.buckets);
        this.saveDebounceMs =
            storeOptions.saveDebounceMs ?? defaults.saveDebounceMs;
    }

    configurePersistence(directory: string | undefined): void {
        this.directory = directory ? path.resolve(directory) : undefined;
        this.dirty.clear();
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
        this.cancelSave();

        return this.saves.run(() => this.flushOnce());
    }

    /** Записать корзины; неудавшиеся вернуть в dirty. */
    protected abstract saveBuckets(pending: readonly number[]): Promise<void>;

    /** Дождаться записей, ещё не дошедших до памяти. */
    protected async settle(): Promise<void> {
        /* По умолчанию ждать нечего. */
    }

    /** Записана ли корзина: false обязывает вернуть её в очередь. */
    protected async writeBucket(
        bucket: number,
        /** undefined — корзина опустела, файл не нужен. */
        payload: object | undefined
    ): Promise<boolean> {
        const target = this.bucketPath(bucket);

        try {
            if (payload) {
                await writeThroughTemporary(target, JSON.stringify(payload));
            } else {
                await fs.promises.rm(target, { force: true });
            }

            return true;
        } catch (error) {
            this.storeOptions.log?.(
                `Не удалось сохранить файл ${this.contents}: ${error}`
            );

            return false;
        }
    }

    protected bucketPath(bucket: number): string {
        return path.join(
            this.directory || "",
            this.filePrefix + String(bucket).padStart(3, "0") + ".json"
        );
    }

    protected scheduleSave(): void {
        if (!this.directory || this.saveTimer) {
            return;
        }

        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.flush();
        }, this.saveDebounceMs);
        this.saveTimer.unref?.();
    }

    private cancelSave(): void {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = undefined;
        }
    }

    private async flushOnce(): Promise<void> {
        await this.settle();
        this.cancelSave();

        if (!this.directory || this.dirty.size === 0) {
            return;
        }

        const pending = [...this.dirty];

        this.dirty.clear();

        try {
            await fs.promises.mkdir(this.directory, { recursive: true });
        } catch (error) {
            /*
             * Каталог не создан — корзины возвращаются в очередь.
             *
             * Иначе они уже вычеркнуты из dirty, и записать их больше нечему:
             * следующий flush не увидит работы, а сохранённое молча отстанет
             * от памяти до конца сеанса.
             */
            pending.forEach(bucket => this.dirty.add(bucket));
            this.storeOptions.log?.(
                `Не удалось создать каталог ${this.contents}: ${error}`
            );

            return;
        }

        await this.saveBuckets(pending);
    }
}
