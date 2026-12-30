import * as fs from "fs";
import * as path from "path";

import { pathToUri } from "../core/identity/filePath";
import { isExcludedRslDirectory } from "./workspaceModuleResolver";
import { filePathKey, uriKey, type UriKey } from "../core/identity/uriKey";
import { isRslFileName } from "../language/moduleName";
import { normalizeModuleName } from "./moduleNames";
import { createWorkSlice } from "../core/timeSlice";

/**
 * Библиотеки модулей за пределами проекта.
 *
 * Порядок поиска повторяет USERMACRODIR платформы: сперва проект, затем
 * библиотеки в том порядке, в каком их перечислили. Первое совпадение
 * побеждает, и неоднозначности между библиотеками не бывает по построению —
 * следующая библиотека спрашивается только тогда, когда в предыдущей ничего
 * не нашлось. Это не «ещё одна папка проекта»: базовая поставка перекрывается
 * проектом, а не спорит с ним.
 *
 * Читаются здесь только ИМЕНА файлов, и только когда о модуле спросили. На
 * поставке из 9457 файлов и 222 МБ такой указатель строится за 41-57 мс и
 * занимает около 766 КБ — при том, что ни один исходник не прочитан. Читать
 * содержимое будет тот, кто попросил модуль, и только его: состав библиотеки
 * в каталог проекта, в Ctrl+T и в индекс ссылок не попадает.
 */

export interface IRslLibraryModuleIndexOptions {
    /** Библиотеки по порядку; спрашиваются каждый раз: настройку меняют. */
    paths(): readonly string[];
    /**
     * Временный первый корень: каталог открытого файла вне проекта.
     *
     * У такого файла соседи по каталогу — его ближайшая библиотека, и
     * платформа разрешает имена так же. Корень временный: он живёт, пока
     * открыт тот файл, и в настройках его нет.
     */
    temporaryRoot?(): string | undefined;
    /**
     * Корни проекта: их состав обходится и так.
     *
     * Настройку держат постоянной — в ней и репозиторий, и базовая
     * поставка, — а открывают то одно, то другое. Когда открыт сам
     * репозиторий, второй указатель по нему не нужен: файлы уже в каталоге
     * проекта, и он сильнее. Пользователю не приходится править настройку
     * при переключении сценария.
     */
    workspaceRoots?(): readonly string[];
    /**
     * Идёт ли сейчас окно тишины после действия пользователя.
     *
     * Прогрев обязан уступать: он про будущее удобство, а человек
     * работает сейчас. Общее окно живёт в InteractiveActivityGate.
     */
    isInteractive?(): boolean;
    /** Бюджет одной порции обхода; по умолчанию общий 8 мс. */
    sliceMs?: number;
    log?(message: string): void;
}

interface IRslLibraryRoot {
    /** Каталог как его написали: он же идёт в путь найденного файла. */
    directory: string;
    /** Имя файла в нижнем регистре -> пути; строится при первом вопросе. */
    byName: Map<string, string[]> | undefined;
    files: number;
}

/** Чаще имена файлов библиотеки не перечитываются. */
const OLDEST_NAMES_MS = 60_000;

function sameItems(
    left: readonly string[],
    right: readonly string[]
): boolean {
    return left.length === right.length &&
        left.every((item, at) => item === right[at]);
}

export class RslLibraryModuleIndex {
    private roots = new Map<string, IRslLibraryRoot>();
    private answers = new Map<string, string | undefined>();
    private stats = { scans: 0, files: 0, hits: 0, misses: 0, yields: 0 };
    /** Когда прочитаны имена и сколько это заняло: см. refresh. */
    private scannedAt = 0;
    private scanMs = 0;
    /** Файлы, пришедшие из библиотек: см. remember. */
    private fromLibrary = new Set<UriKey>();

    private order: {
        temporary: string | undefined;
        paths: readonly string[];
        roots: readonly string[];
        order: readonly string[];
        key: string;
    } | undefined;

    constructor(private options: IRslLibraryModuleIndexOptions) {}

    /**
     * Файл библиотеки по имени модуля; пусто, если ни в одной его нет.
     *
     * Ответ — URI, тот же вид, что и у файла проекта: дальше модуль читают,
     * разбирают и кладут в общий индекс тем же путём, что и любой другой.
     */
    resolve(moduleName: string): string | undefined {
        const target = normalizeModuleName(moduleName);

        if (!target || target === ".mac") {
            return undefined;
        }

        const order = this.searchOrder();

        if (order.length === 0) {
            return undefined;
        }

        /*
         * Ключ включает порядок поиска: он меняется от настройки и от того,
         * какой файл открыт, и ответ на то же имя при другом порядке другой.
         */
        const key = (this.order?.key ?? "") + target;
        const known = this.answers.get(key);

        if (known !== undefined || this.answers.has(key)) {
            this.stats[known ? "hits" : "misses"]++;

            return known;
        }

        let found: string | undefined;

        for (const directory of order) {
            found = this.findInRoot(directory, target);

            if (found) {
                break;
            }
        }

        const answer = found ? pathToUri(found) : undefined;

        if (answer) {
            this.remember(answer);
        }

        this.answers.set(key, answer);
        this.stats[answer ? "hits" : "misses"]++;

        return answer;
    }

    /**
     * Запомнить, что этот файл пришёл из библиотеки.
     *
     * По этому признаку решается, записывать ли модуль в состав проекта:
     * загруженный модуль — не модуль проекта. Признак ставится в момент
     * разрешения имени, а не гадается по пути: путь бывает и общим, когда
     * библиотека лежит внутри проекта.
     */
    remember(uri: string): void {
        this.fromLibrary.add(uriKey(uri));
    }

    /** Пришёл ли этот файл из библиотеки. */
    owns(uri: string): boolean {
        return this.fromLibrary.has(uriKey(uri));
    }

    /**
     * Забыть найденное и ненайденное.
     *
     * Зовётся на смену настройки и на события файлового наблюдателя: и
     * положительный, и отрицательный ответ после этого недействительны.
     *
     * Список библиотечных файлов при этом СОХРАНЯЕТСЯ: их модели уже
     * загружены, и забыть, откуда они взялись, значит начать записывать их
     * в состав проекта при следующей же правке.
     */
    invalidate(): void {
        this.roots.clear();
        this.answers.clear();
    }

    /**
     * Обойти каталоги заново, если имена прочитаны давно.
     *
     * Для процесса, который отвечает агенту всю сессию: наблюдателя за
     * файлами у него нет, а модуль в поставку могли добавить. Обход стоит
     * 0,1 с, по сети — секунды, поэтому на него уходит не больше сотой
     * доли времени.
     */
    refresh(): void {
        const age = Date.now() - this.scannedAt;

        if (this.scannedAt > 0 &&
            age > Math.max(OLDEST_NAMES_MS, this.scanMs * 100)) {
            this.invalidate();
            this.scannedAt = 0;
            this.scanMs = 0;
        }
    }

    /**
     * Взять имена файлов, которые другой указатель уже обошёл.
     *
     * Процесс, отвечающий агенту, на каждую проверку открывает новый
     * анализ, и обход поставки (120 мс, по сети дольше) повторялся бы.
     */
    adoptScanned(other: RslLibraryModuleIndex): void {
        for (const [key, root] of other.roots) {
            if (root.byName && !this.roots.has(key)) {
                this.roots.set(key, root);
            }
        }
    }

    /** Сколько библиотек прочитано и сколько имён в них: см. тесты. */
    get counters(): {
        scans: number;
        files: number;
        hits: number;
        misses: number;
        yields: number;
        scannedRoots: number;
    } {
        return {
            ...this.stats,
            scannedRoots: [...this.roots.values()]
                .filter(root => root.byName !== undefined).length
        };
    }

    /**
     * Порядок поиска и его ключ.
     *
     * Спрашивают его на каждое имя Import, а меняется он вместе с
     * настройкой, корнями проекта или открытым файлом. Сверяются сами
     * значения: список могли поправить и на месте.
     */
    private searchOrder(): readonly string[] {
        const temporary = this.options.temporaryRoot?.();
        const paths = this.options.paths();
        const roots = this.options.workspaceRoots?.() || [];
        const known = this.order;

        if (
            known &&
            known.temporary === temporary &&
            sameItems(known.paths, paths) &&
            sameItems(known.roots, roots)
        ) {
            return known.order;
        }

        const order = this.buildSearchOrder(temporary, paths);

        this.order = {
            temporary,
            paths: [...paths],
            roots: [...roots],
            order,
            key: order.join("\u0000") + "\u0000"
        };

        return order;
    }

    /** Каталог открытого вне проекта файла идёт первым. */
    private buildSearchOrder(
        temporary: string | undefined,
        paths: readonly string[]
    ): readonly string[] {
        const configured = paths
            .filter(item => !this.coveredByWorkspace(item));

        if (!temporary) {
            return configured;
        }

        return [
            temporary,
            ...configured.filter(item =>
                path.resolve(item) !== path.resolve(temporary))
        ];
    }

    /**
     * Лежит ли эта библиотека внутри проекта.
     *
     * Тогда её файлы уже в составе проекта, и он их перекрывает: второй
     * указатель по тем же файлам ничего не добавит, а стоить будет обхода
     * имён. Обратный случай — библиотека ШИРЕ проекта — так не считается:
     * проект покрывает лишь её часть, и остальное найти надо.
     */
    private coveredByWorkspace(directory: string): boolean {
        const roots = this.options.workspaceRoots?.() || [];
        const target = path.resolve(directory);

        return roots.some(root => {
            const relative = path.relative(path.resolve(root), target);

            return !relative.startsWith("..") &&
                !path.isAbsolute(relative);
        });
    }

    /**
     * Построить указатели имён заранее, порциями и уступая поток.
     *
     * Первый вопрос о модуле иначе платит за обход имён библиотеки: на
     * поставке из 9457 файлов это 41-57 мс, а на сетевом диске больше.
     * Но платить за это непрерывным занятием потока нельзя: 68 мс без
     * ответа заметны так же, как и 68 мс ожидания в самом запросе.
     *
     * Поэтому обход возобновляемый. Порция ограничена бюджетом, между
     * порциями управление уходит в event loop, а перед каждой новой
     * спрашивается окно тишины: пока пользователь работает, прогрев
     * ждёт. Указатель корня публикуется атомарно — недостроенного его
     * не видно никому, и синхронный ответ остаётся прежним.
     *
     * Исходники не читаются: только имена файлов.
     */
    async prewarm(): Promise<number> {
        let scanned = 0;

        for (const directory of this.searchOrder()) {
            const key = filePathKey(path.resolve(directory));
            const known = this.roots.get(key);

            if (known?.byName) {
                continue;
            }

            const built = await this.collectNamesAsync(directory);

            /*
             * Пока шёл обход, настройку могли сменить: тогда его
             * находки уже не про этот состав, и публиковать их нельзя.
             */
            if (!this.searchOrder().some(item =>
                filePathKey(path.resolve(item)) === key)) {
                continue;
            }

            this.publishRoot(directory, built);
            scanned++;
        }

        return scanned;
    }

    /** Готов ли указатель этого корня: см. prewarm. */
    isPrewarmed(directory: string): boolean {
        return this.roots.get(
            filePathKey(path.resolve(directory))
        )?.byName !== undefined;
    }

    /**
     * Обход имён порциями.
     *
     * Список каталогов держится явной очередью, а не рекурсией: у
     * возобновляемого обхода состояние обязано быть снаружи стека,
     * иначе уступить поток посреди дерева нельзя.
     */
    private async collectNamesAsync(
        directory: string
    ): Promise<Map<string, string[]>> {
        const byName = new Map<string, string[]>();
        const queue: string[] = [directory];
        const slice = createWorkSlice(this.options.sliceMs ?? 8);

        while (queue.length > 0) {
            /* Пользователь работает — прогрев не начинает новую порцию. */
            while (this.options.isInteractive?.() === true) {
                await new Promise(resolve => setImmediate(resolve));
            }

            const current = queue.pop() as string;
            let entries: fs.Dirent[];

            try {
                entries = await fs.promises.readdir(current, {
                    withFileTypes: true
                });
            } catch (_error) {
                continue;
            }

            entries.sort((left, right) =>
                left.name.localeCompare(right.name));

            for (const entry of entries) {
                if (entry.isFile()) {
                    if (isRslFileName(entry.name)) {
                        addName(byName, current, entry.name);
                    }
                } else if (
                    entry.isDirectory() &&
                    !isExcludedRslDirectory(entry.name)
                ) {
                    queue.push(path.join(current, entry.name));
                }
            }

            await slice.yieldIfNeeded();
        }

        this.stats.yields += slice.yieldCount;

        return byName;
    }

    /** Опубликовать готовый указатель корня целиком. */
    private publishRoot(
        directory: string,
        byName: Map<string, string[]>
    ): void {
        const key = filePathKey(path.resolve(directory));
        const files = [...byName.values()]
            .reduce((total, item) => total + item.length, 0);

        this.roots.set(key, { directory, byName, files });
        this.stats.scans++;
        this.stats.files += files;
        this.options.log?.(
            "Библиотека " + directory + ": имён " + files
        );
    }

    private findInRoot(directory: string, target: string): string | undefined {
        const root = this.rootOf(directory);

        if (!root.byName) {
            return undefined;
        }

        /*
         * Написанный путь сильнее имени: `Import sub/lib` обязан привести
         * именно в sub, даже когда lib.mac лежит и в корне библиотеки.
         */
        const direct = path.resolve(
            directory,
            target.replace(/\//gu, path.sep)
        );

        if (isFile(direct)) {
            return direct;
        }

        const candidates = root.byName.get(path.posix.basename(target));

        if (!candidates || candidates.length === 0) {
            return undefined;
        }

        if (candidates.length === 1 || !target.includes("/")) {
            return candidates[0];
        }

        /*
         * Одноимённые внутри одной библиотеки: выбирает написанный хвост
         * пути. Не выбрал — берётся первый по порядку обхода, а не
         * «неоднозначно»: между библиотеками и внутри них правило одно —
         * первое совпадение побеждает.
         */
        const suffix = "/" + target.toLowerCase();
        const exact = candidates.find(item =>
            item.replace(/\\/gu, "/").toLowerCase().endsWith(suffix));

        return exact || candidates[0];
    }

    private rootOf(directory: string): IRslLibraryRoot {
        const key = filePathKey(path.resolve(directory));
        let root = this.roots.get(key);

        if (!root) {
            root = { directory, byName: undefined, files: 0 };
            this.roots.set(key, root);
        }

        if (root.byName) {
            return root;
        }

        const byName = new Map<string, string[]>();
        const started = Date.now();

        collectNames(directory, byName);

        root.byName = byName;
        root.files = [...byName.values()]
            .reduce((total, item) => total + item.length, 0);
        this.stats.scans++;
        this.stats.files += root.files;
        this.scannedAt = Date.now();
        this.scanMs += this.scannedAt - started;

        this.options.log?.(
            "Библиотека " + directory + ": имён " + root.files + ", " +
            (Date.now() - started) + " мс"
        );

        return root;
    }
}

/**
 * Имена файлов библиотеки; содержимое не читается.
 *
 * Обход синхронный нарочно: разрешение имени спрашивают отовсюду — Import,
 * переход, Hover, подсказка, дерево зависимостей, — и все эти вызовы
 * синхронные. Цена одна на библиотеку за сессию, и это чтение оглавлений, а
 * не файлов.
 */
function collectNames(
    directory: string,
    byName: Map<string, string[]>
): void {
    let entries: fs.Dirent[];

    try {
        entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (_error) {
        return;
    }

    entries.sort((left, right) => left.name.localeCompare(right.name));

    for (const entry of entries) {
        if (entry.isFile()) {
            if (!isRslFileName(entry.name)) {
                continue;
            }

            const key = entry.name.toLowerCase();
            const list = byName.get(key);
            const full = path.join(directory, entry.name);

            if (list) {
                list.push(full);
            } else {
                byName.set(key, [full]);
            }
        } else if (
            entry.isDirectory() &&
            !isExcludedRslDirectory(entry.name)
        ) {
            collectNames(path.join(directory, entry.name), byName);
        }
    }
}

/** Положить имя файла в указатель корня. */
function addName(
    byName: Map<string, string[]>,
    directory: string,
    name: string
): void {
    const key = name.toLowerCase();
    const list = byName.get(key);
    const full = path.join(directory, name);

    if (list) {
        list.push(full);
    } else {
        byName.set(key, [full]);
    }
}

function isFile(fullPath: string): boolean {
    try {
        return fs.statSync(fullPath).isFile();
    } catch (_error) {
        return false;
    }
}
