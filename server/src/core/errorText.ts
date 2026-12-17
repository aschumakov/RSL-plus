/**
 * Текст ошибки для журнала и ответа.
 *
 * Три вида, и место выбирает нужный: сообщение для человека, имя с
 * сообщением для строки журнала, со стеком — для сбоя, который надо
 * разбирать. Прежде каждый файл держал свою копию одного из них.
 */

/** Только сообщение. */
export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Имя и сообщение: одна строка журнала. */
export function errorSummary(error: unknown): string {
    return error instanceof Error
        ? `${error.name}: ${error.message}`
        : String(error);
}

/** Имя, сообщение и стек: сбой, который надо разбирать. */
export function errorDetails(error: unknown): string {
    return error instanceof Error
        ? `${error.name}: ${error.message}\n${error.stack || ""}`
        : String(error);
}
