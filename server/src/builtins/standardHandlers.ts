/*
 * Стандартные обработчики RS-Bank: макросы, которые зовёт сама система.
 *
 * Имена лежат в standard-handlers.json в корне расширения. Параметры такого
 * макроса задаёт ядро, поэтому неиспользуемые среди них не отмечаются.
 */

import * as fs from "fs";

import { resolveExtensionFile } from "../paths";

/**
 * Корневой файл standard-handlers.json содержит только имена Macro,
 * сигнатура которых задаётся ядром RS-Bank.
 *
 * Имена и количество параметров конкретной реализации не фиксируются:
 * разработчик может назвать параметры по-своему и принять только нужную
 * начальную часть списка, который передаёт ядро.
 */
interface IStandardHandlersFile {
    handlers?: string[];
}

let handlerNames: Set<string> | undefined;

/** Возвращает true, если Macro является стандартным обработчиком RS-Bank. */
export function isStandardHandler(macroName?: string): boolean {
    if (!macroName) {
        return false;
    }

    return getHandlerNames().has(normalizeName(macroName));
}

function getHandlerNames(): Set<string> {
    if (handlerNames) {
        return handlerNames;
    }

    handlerNames = new Set<string>();

    for (const name of loadHandlerNames()) {
        handlerNames.add(normalizeName(name));
    }

    return handlerNames;
}

function loadHandlerNames(): string[] {
    const filePath = process.env.RSL_STANDARD_HANDLERS_FILE ||
        resolveExtensionFile("standard-handlers.json");

    try {
        const parsed = JSON.parse(
            fs.readFileSync(filePath, "utf8")
        ) as IStandardHandlersFile;

        return (parsed.handlers || []).filter(isValidHandlerName);
    } catch (_error) {
        /* Отсутствующий или повреждённый справочник не должен ломать сервер. */
        return [];
    }
}

function isValidHandlerName(value: string): value is string {
    return typeof value === "string" && value.trim().length > 0;
}

function normalizeName(value: string): string {
    return (value || "").trim().toLowerCase();
}
