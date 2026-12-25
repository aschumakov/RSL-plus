/*
 * Типы ответов резолвера.
 *
 * Лежат отдельно, чтобы части резолвера не зависели друг от друга.
 */

import type { IRslToken } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";

/**
 * Ответы резолвера.
 */

export const RSL_BUILTIN_URI = "rsl-builtin:/standard-library";

export interface IResolvedSymbol {
    uri: string;
    symbol: RslSymbol;
    token: IRslToken;
    /**
     * Имя прикладного модуля-владельца, если символ оттуда.
     *
     * У символа платформы файла нет вовсе: его uri — общий
     * `rsl-builtin:`, и по нему модуль не назвать. А назвать надо:
     * подключается такой символ по имени модуля.
     */
    platformModuleName?: string;
}

/**
 * Класс для быстрого пути вместе с источником.
 *
 * moduleUri — класс файла workspace, owner — встроенный или прикладной.
 * Источник нужен, чтобы разрешить базу в его собственном контексте.
 */
export interface IRslFastClass {
    symbol: RslSymbol;
    moduleUri?: string;
    owner?: IRslExternalClass;
}

/** Внешний класс вместе с модулем-владельцем; пустой ключ — библиотека. */
export interface IRslExternalClass {
    symbol: RslSymbol;
    moduleKey: string;
}
