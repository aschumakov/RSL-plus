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
import { hideNumbers } from "../core/accountNumbers";
import type { IRslCheckOutput } from "./cliOutput";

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
