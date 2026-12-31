/*
 * Страница справки по модулю платформы: схема адреса и запрос текста.
 *
 * Адрес страницы собирает сервер в ответе на переход, текст по нему
 * показывает расширение.
 */

/** Схема адреса страницы; имя модуля — в query. */
export type RslLibraryScheme = "rsl-library";

/** Страница сообщений RS-Bank: стоит на месте имени модуля. */
export type RslMessagesPage = "#messages";

export interface IRslLibraryPageRequest {
    /** Имя модуля или RslMessagesPage; пусто — встроенные имена RSL. */
    module: string;
}
