/**
 * Полнота Import-контекста документа.
 *
 * Проверки, которые делают вывод из ОТСУТСТВИЯ символа, обязаны знать, всё ли
 * они видели. Неизвестный Import — не отсутствующий: компилятор RSL разрешает
 * имена ещё и из RSM, DLM, встроенных модулей и собственного контекста сборки,
 * которых в workspace просто нет.
 *
 *   complete  — все транзитивные .mac найдены и проиндексированы;
 *   loading   — каталог файлов или Import-замыкание ещё строится;
 *   ambiguous — Import разрешается в несколько файлов;
 *   opaque    — символы могут поступать извне: RSM, DLM, встроенный модуль,
 *               непрочитанный прикладной модуль, внешний контекст компилятора.
 */
export type RslImportContextCompleteness =
    | "loading"
    | "complete"
    | "ambiguous"
    | "opaque";

export interface IRslImportContextState {
    completeness: RslImportContextCompleteness;
    /** Import-имена, которым соответствует несколько файлов проекта. */
    ambiguous: readonly string[];
    /**
     * Import-имена, которых среди .mac проекта нет.
     *
     * Это НЕ ошибка: так выглядит Import модуля RSM или DLM, встроенного модуля
     * платформы и любого имени, которое компилятор берёт из своего окружения.
     */
    opaque: readonly string[];
    /** Файл найден, но ещё не проиндексирован. */
    pending: readonly string[];
    /** Прикладной модуль известен каталогу, но его состав ещё не прочитан. */
    pendingPlatformModules: readonly string[];
}

/**
 * Видно ли всё, из чего файл может брать символы.
 *
 * Единственный предикат для всех проверок, которые делают вывод из ОТСУТСТВИЯ
 * символа. По построению `complete` возвращается только когда все четыре списка
 * пусты (см. resolveRslImportContext), поэтому проверять их ещё раз на месте
 * вызова незачем — а два разных условия для одного вопроса разошлись бы.
 */
export function isFullyKnownImportContext(
    state: IRslImportContextState
): boolean {
    return state.completeness === "complete";
}

/**
 * Дочитываются ли ещё источники имён этого файла.
 *
 * Общий вопрос всех проверок, которые говорят «такого имени нет»: пока
 * Import читаются, ответ зависит от момента загрузки, а через секунду
 * сообщение исчезнет само. Файл без Import ждать нечего: всё, что он видит,
 * видно сразу, даже если состав проекта ещё обходится.
 *
 * Import модуля RSM или DLM ожиданием не считается: его не прочитают
 * никогда, и молчать из-за него значило бы не проверять вообще.
 */
export function isRslImportContextPending(
    state: IRslImportContextState,
    hasImports: boolean
): boolean {
    return hasImports && state.completeness === "loading";
}

/**
 * Слабейшее звено среди источников имён.
 *
 * Порядок важен: «ещё грузится» полезнее для вызывающего, чем
 * «неоднозначно», потому что через мгновение может стать complete.
 * Прозрачное отсутствие файла — самый слабый сигнал, он никогда не
 * изменится сам.
 *
 * Сам обход графа Import живёт в resolvedImportContext: расчёт полноты
 * ровно один, и это он.
 */
export function chooseRslImportCompleteness(
    isLoading: boolean,
    isAmbiguous: boolean,
    isOpaque: boolean
): RslImportContextCompleteness {
    if (isLoading) {
        return "loading";
    }

    if (isAmbiguous) {
        return "ambiguous";
    }

    return isOpaque ? "opaque" : "complete";
}
