/*
 * Номера счетов, ИИН и БИН в ответах команд: по настройке их не показывают.
 *
 * В коде банка такие номера стоят в проверках и комментариях, а шлюз между
 * ИИ и сетью отклоняет запрос, где они есть, — вместе со всей перепиской.
 * Включает это проект: `"answers": { "hideAccountNumbers": true }` в
 * rsl-plus.json. Номер убирается целиком; ФИО по тексту не узнать, и их
 * настройка не скрывает.
 */

import * as path from "path";

import {
    readRslProjectSettings,
    RSL_PROJECT_SETTINGS_FILE
} from "../config/projectSettingsFile";
import type { IRslCheckOutput } from "./cliOutput";

export const HIDDEN_NUMBER = "[номер скрыт]";

/** Счёт IBAN Казахстана, в том числе с пробелами, и 12 цифр ИИН или БИН. */
const NUMBERS = new RegExp(
    "(?<![\\p{L}\\p{N}_])(?:KZ\\d{2}(?: ?[0-9A-Z]{4}){4}|\\d{12})(?![\\p{L}\\p{N}_])",
    "giu"
);

export const hideNumbers = (text: string): string =>
    text.replace(NUMBERS, HIDDEN_NUMBER);

/** Просил ли проект скрывать номера. */
export function hidesNumbers(contextRoot: string): boolean {
    return readRslProjectSettings(
        path.join(contextRoot, RSL_PROJECT_SETTINGS_FILE), contextRoot
    )?.hideAccountNumbers === true;
}

/** Тот же вывод, но без номеров, если так просил проект. */
export function outputFor(
    contextRoot: string,
    output: IRslCheckOutput
): IRslCheckOutput {
    return hidesNumbers(contextRoot)
        ? {
            stdout: line => output.stdout(hideNumbers(line)),
            stderr: line => output.stderr(hideNumbers(line))
        }
        : output;
}
