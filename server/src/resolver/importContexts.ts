import type { IRslImportContextState } from "../analysis/importContextState";
import {
    type IRslResolvedImportContext,
    resolveRslImportContext
} from "../analysis/resolvedImportContext";
import { RslResolverPart } from "./resolverPart";

/**
 * Полнота Import-контекста зависит от окружения документа целиком.
 *
 * Обобщающего числа довольно: различать, ЧТО именно изменилось, здесь
 * незачем — ответ пересчитывается при любом изменении окружения.
 */
export const IMPORT_CONTEXT_STATE_DEPENDS = {
    semantic: true,
    platform: true
} as const;

/**
 * Полные условия семантического расчёта документа.
 *
 * Свой текст плюс окружение: написанные Import, интерфейсы замыкания и
 * каталог платформы. Ключ один на всех потребителей — иначе один из них
 * признавал бы свой кэш устаревшим, а другой нет, и подсветка расходилась
 * бы с переходом.
 */
const FULL_CONTEXT_DEPENDS = {
    text: true,
    imports: true,
    closure: true,
    platform: true
} as const;

/**
 * То же, но без самого документа: «узнал ли сервер что-то о других файлах».
 *
 * Полный ключ содержит версию открытого документа и меняется от каждой
 * правки. Потребителям, которых волнует только окружение файла, это
 * обнуляет кэш на каждое нажатие клавиши — при том что об импортах ничего
 * не изменилось. Собственное содержимое документа такие потребители обязаны
 * учитывать сами: см. moduleWideNamesFingerprint в diagnostics.
 */
const IMPORTED_CONTEXT_DEPENDS = {
    imports: true,
    closure: true,
    platform: true
} as const;

/**
 * Что видно файлу через Import: ключи окружения, полнота контекста,
 * прикладные модули.
 */
export class RslImportContexts extends RslResolverPart {
    /**
     * Ключ, по которому кэшируется всё, что зависит от Import-контекста.
     *
     * Кроме Import-замыкания в него входит ревизия каталога прикладных модулей:
     * имя, не разрешившееся до чтения состава модуля, обязано разрешиться после.
     * Ключ один на всех потребителей — иначе один из них признавал бы свой кэш
     * устаревшим, а другой нет, и подсветка расходилась бы с переходом.
     */
    getImportContextKey(uri: string): string {
        return this.state.capture(uri, FULL_CONTEXT_DEPENDS).key;
    }

    /**
     * То же, но без самого документа: «узнал ли сервер что-то о других файлах».
     *
     * Полный ключ содержит версию открытого документа, и от каждой правки
     * меняется. Потребителям, которых волнует только окружение файла, это
     * обнуляет кэш на каждое нажатие клавиши — при том что об импортах ничего
     * не изменилось. Собственное содержимое документа такие потребители обязаны
     * учитывать сами: см. moduleWideNamesFingerprint в diagnostics.
     */
    getImportedContextKey(uri: string): string {
        return this.state.capture(uri, IMPORTED_CONTEXT_DEPENDS).key;
    }

    /**
     * Разобранный Import-контекст документа — один на всех потребителей.
     *
     * Считается один раз на окружение и кэшируется тем же ключом, что и
     * остальные семантические ответы. Спрашивать его отдельно каждому
     * потребителю нельзя: расчёт не дорогой, но ответы обязаны быть
     * одним и тем же ответом, а не двумя похожими.
     */
    getResolvedImportContext(uri: string): IRslResolvedImportContext {
        return this.state.remember(
            uri,
            "resolvedImportContext",
            IMPORT_CONTEXT_STATE_DEPENDS,
            () => resolveRslImportContext(this.index, uri, {
                platformModules: this.platformModules
            })
        );
    }

    /**
     * Полнота Import-контекста документа.
     *
     * Нужна проверкам, которые делают вывод из отсутствия символа: пока
     * контекст не complete, «не нашли» и «нет» — разные утверждения.
     */
    getImportContextState(uri: string): IRslImportContextState {
        return this.getResolvedImportContext(uri).state;
    }

    /**
     * Прикладные модули, чьи классы видны в этом документе.
     *
     * Только по Import — как прямым, так и через уже разобранные
     * импортированные файлы: модуль, импортированный внутри импортированного
     * файла, тоже доступен. Транзитивный обход идёт ИСКЛЮЧИТЕЛЬНО по модулям,
     * которые уже лежат в индексе: ни чтения файла, ни постановки в очередь
     * загрузки здесь не происходит. Иначе Ctrl+Space в файле с десятком Import
     * запускал бы обход проекта — ровно в тот момент, когда пользователь ждёт
     * ответа. Ещё не разобранный Import просто не даёт своих модулей, а
     * появятся они при следующем запросе, когда индекс их уже построит.
     */
    visiblePlatformModules(
        uri: string,
        /*
         * Import текущего текста, если он свежее разобранной модели.
         *
         * Нужен быстрому пути Completion: там модель отстаёт на одну правку, а
         * только что набранный Import должен действовать сразу. Кэш в этом
         * случае не используется — его ключ состав Import не описывает.
         */
        seedImports?: readonly string[]
    ): readonly string[] {
        const catalog = this.platformModules;

        if (!catalog?.ready) {
            return [];
        }

        /*
         * Свежий текст: контекст собирается на месте, кэш не годится —
         * его ключ только что набранный Import ещё не описывает.
         */
        if (seedImports) {
            return resolveRslImportContext(this.index, uri, {
                platformModules: catalog,
                seedImports
            }).visiblePlatformModules;
        }

        return this.getResolvedImportContext(uri).visiblePlatformModules;
    }
}
