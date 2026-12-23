import type {
    RslReferenceGraphService
} from "../application/referenceGraphService";
import { errorDetails } from "../core/errorText";
import type { WorkspaceIndex } from "../workspaceIndex";
import { RslCatalogRestore } from "./catalogRestore";
import type { RslCatalogStore } from "./catalogStore";
import type { RslCatalogWarmupService } from "./catalogWarmupService";

export interface IRslCatalogStartupEnvironment {
    index: WorkspaceIndex;
    store: RslCatalogStore;
    warmup: RslCatalogWarmupService;
    graph: RslReferenceGraphService;
    /** Сохранённый состав возвращён: межфайловые ответы могли измениться. */
    onRestored(): void;
    log(message: string): void;
}

/** Подъём каталога проекта: сохранённое, сверка через git, чтение остального. */
export class RslCatalogStartup {
    constructor(private environment: IRslCatalogStartupEnvironment) {}

    /**
     * Сначала сохранённый состав, потом обход. Порядок важен: иначе обход
     * начнёт читать файлы, состав которых уже известен.
     */
    async start(uris: readonly string[]): Promise<void> {
        const { store, warmup, graph } = this.environment;
        const graphLoaded = graph.start(uris);

        try {
            await this.restore(uris);
            /*
             * Файлам без сохранённой записи git ничего не скажет, и ждать
             * его ради них незачем: на занятой машине он отвечал 28 с, и
             * всё это время их имён не было в Ctrl+T.
             */
            warmup.add(uris.filter(uri => !store.has(uri)));
            await this.confirmByGit();
            await graphLoaded;
        } finally {
            graph.confirm();
            warmup.add(uris);

            /* Читать нечего — окончания обхода не будет. */
            if (warmup.progress.complete) {
                graph.settle();
            }
        }
    }

    /**
     * Возвращает в каталог состав проекта, сохранённый прошлым запуском.
     *
     * Записи о файлах, которых в проекте больше нет, отбрасываются: показать в
     * Ctrl+T символы удалённого файла хуже, чем не показать ничего.
     *
     * Перенос идёт порциями с уступкой потоку. Одним куском он занимал поток на
     * 52–94 мс при 98 640 символах — это дольше установленного бюджета
     * отзывчивости в 25 мс, и приходится это ровно на запуск, когда пользователь
     * уже набирает текст.
     */
    private async restore(uris: readonly string[]): Promise<void> {
        const { index, store, onRestored, log } = this.environment;
        let restored = 0;

        try {
            /*
             * Состав идёт из хранилища по одной записи и в памяти не копится:
             * второй экземпляр состава проекта стоил около 16 МиБ.
             */
            const restore = new RslCatalogRestore(index.catalog, {
                isOpen: uri => index.getModule(uri)?.isOpen === true
            });

            await store.load(uris, record => restore.add(record));
            restored = restore.count;
        } catch (error) {
            log("Сохранённый каталог не прочитан: " + String(error));

            return;
        }

        if (restored > 0) {
            log(
                "Каталог проекта восстановлен из сохранённого: файлов " + restored
            );
            onRestored();
        }
    }

    /**
     * Сверка восстановленного состава через git: см. catalogStore.confirmByGit.
     * Обход начинается после неё и читает только то, что git не подтвердил.
     */
    private async confirmByGit(): Promise<void> {
        const { store, log } = this.environment;

        try {
            const confirmed = await store.confirmByGit();

            if (confirmed > 0) {
                log("Сверено через git без чтения: файлов " + confirmed);
            }
        } catch (error) {
            log("Сверка через git не удалась: " + errorDetails(error));
        }
    }
}
