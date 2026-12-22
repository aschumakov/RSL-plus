import type { CompletionItem } from "vscode-languageserver";

import { LruCache } from "../../core/lruCache";
import { normalizeIdentifier } from "../../parsing/lexer";

/**
 * Сеанс Completion: один открытый список.
 *
 * Пока список открыт, состав кандидатов не меняется — меняется только набранный
 * префикс, по которому фильтрует редактор. Если сервер всё же получает
 * повторный запрос (клиент вызвал провайдер снова, пришёл trigger-символ),
 * пересчитывать нечего: набор берётся из сеанса и фильтруется по новому
 * префиксу.
 *
 * Ключ сеанса — это состояние ТЕКСТА: документ, его версия, получатель перед
 * точкой и начало набираемого слова. Пока ключ тот же — ответ обязан быть тем
 * же, включая порядок.
 *
 * Источника — быстрый индекс или готовая модель — в ключе намеренно нет.
 * Модель этой же версии достраивается сама по себе, и список менялся бы под
 * курсором просто оттого, что она успела достроиться. Текст при этом тот же,
 * значит и ответ обязан быть тем же.
 *
 * А вот появление НОВЫХ сведений — прочитанный импортированный модуль,
 * загруженный прикладной каталог — сеанс отменяет: до них список был неполон не
 * потому, что таков ответ, а потому, что сервер ещё не всё прочитал. Разница
 * между этими двумя случаями и есть содержание knowledge.
 */
export interface ICompletionSessionKey {
    uri: string;
    version: number;
    /** Имя перед точкой; пусто, если обращения к члену нет. */
    receiver: string;
    /** Смещение начала набираемого слова, а не позиции курсора. */
    wordStart: number;
    /**
     * Что сервер успел узнать о ПРОЧИХ файлах: Import-замыкание и каталог.
     *
     * Не включает состояние самого документа: его модель достраивается сама, и
     * это не повод менять уже открытый список.
     */
    knowledge: string;
}

export interface ICompletionSession {
    key: string;
    /** Чем посчитан состав: быстрым индексом или моделью. Только для журнала. */
    source: string;
    /**
     * Сколько раз сервер спросили за этот сеанс.
     *
     * Первое обращение — открытие списка. Всё, что дальше, значит, что
     * редактор всё-таки перезапрашивает список при вводе: цифра больше
     * единицы видна в журнале и говорит именно об этом.
     */
    requests: number;
    /** Кандидаты без фильтра по префиксу: префикс меняется, набор — нет. */
    candidates: readonly CompletionItem[];
    incomplete: boolean;
}

export function completionSessionKey(key: ICompletionSessionKey): string {
    return [
        key.uri,
        key.version,
        normalizeIdentifier(key.receiver),
        key.wordStart,
        key.knowledge
    ].join("\u0000");
}

/**
 * Хранилище сеансов.
 *
 * Их немного: список открыт один, и от прошлых версий документа сеансы не
 * нужны. Небольшой LRU держит несколько последних, чтобы возврат курсора к
 * прежнему месту не считал всё заново.
 */
export class CompletionSessionCache {
    private readonly sessions: LruCache<string, ICompletionSession>;

    constructor(entries: number = 8) {
        this.sessions = new LruCache(Math.max(1, entries));
    }

    get(key: ICompletionSessionKey): ICompletionSession | undefined {
        const session = this.sessions.get(completionSessionKey(key));

        if (session) {
            session.requests++;
        }

        return session;
    }

    set(
        key: ICompletionSessionKey,
        candidates: readonly CompletionItem[],
        incomplete: boolean,
        source: string
    ): ICompletionSession {
        const session: ICompletionSession = {
            key: completionSessionKey(key),
            source,
            candidates,
            incomplete,
            requests: 1
        };
        this.sessions.set(session.key, session);

        return session;
    }

    /** Сеансы файла больше не годятся: текст изменился или файл закрыт. */
    forget(uri: string): void {
        for (const key of [...this.sessions.keys()]) {
            if (key.startsWith(uri + "\u0000")) {
                this.sessions.delete(key);
            }
        }
    }
}
