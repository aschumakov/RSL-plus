import * as fs from "fs";
import * as path from "path";

import { normalizeRslRuleSeverity } from "../core/diagnosticRules";
import type { IRslDiagnosticSettings } from "../interfaces";
import {
    DEFAULT_QUALITY_SETTINGS,
    readQualitySettings,
    type IRslQualitySettings
} from "../quality/qualityTypes";

/**
 * Файл настроек проекта `rsl-plus.json`.
 *
 * Его читают командная строка и сервер, когда клиент — не расширение VS Code
 * (Claude Code, другой редактор): настроек редактора у них нет, а отвечать
 * они обязаны так же, как редактор. Поэтому разбор один на всех.
 *
 * Содержит то, что меняет ответ анализатора:
 *
 *     {
 *       "diagnostics": { "rules": { "overwritten-value": "error" } },
 *       "imports": { "libraryPaths": ["../RS-Bank.macro/Mac"] },
 *       "quality": { "maxComplexity": 25 },
 *       "answers": { "hideAccountNumbers": true }
 *     }
 *
 * Пути библиотек считаются от каталога, где лежит проект, а не от текущего
 * каталога процесса: один и тот же файл обязан давать один ответ, откуда
 * бы его ни запустили.
 */
export const RSL_PROJECT_SETTINGS_FILE = "rsl-plus.json";

export interface IRslProjectSettings {
    /** Полный путь прочитанного файла. */
    file: string;
    diagnostics?: IRslDiagnosticSettings;
    /** imports.libraryPaths, уже абсолютные. */
    libraryPaths?: string[];
    /** Пороги отчёта о качестве кода. */
    quality?: IRslQualitySettings;
    /** answers.hideAccountNumbers: ответы команд без счетов, ИИН и БИН. */
    hideAccountNumbers?: boolean;
    /**
     * Что в файле не так — по сообщению на ошибку.
     *
     * Командная строка на любой из них останавливается: молча пойти с
     * умолчаниями значит незаметно включить или выключить правила в CI.
     * Сервер называет их в журнале и работает с тем, что удалось прочитать.
     */
    problems: string[];
}

/**
 * Читает файл настроек; undefined — файла нет.
 *
 * @param root каталог, от которого считаются относительные пути библиотек.
 */
export function readRslProjectSettings(
    file: string,
    root: string
): IRslProjectSettings | undefined {
    let text: string;

    try {
        text = fs.readFileSync(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
        }

        return {
            file,
            problems: ["Файл настроек не прочитан: " + file + ": " + String(error)]
        };
    }

    return parseRslProjectSettings(text, file, root);
}

export function parseRslProjectSettings(
    text: string,
    file: string,
    root: string
): IRslProjectSettings {
    const result: IRslProjectSettings = { file, problems: [] };
    let parsed: unknown;

    try {
        /* BOM от Блокнота — не повод не прочитать файл. */
        parsed = JSON.parse(text.replace(/^﻿/u, ""));
    } catch (error) {
        result.problems.push(
            "Файл настроек не прочитан: " + file + ": " + String(error)
        );

        return result;
    }

    if (!isRecord(parsed)) {
        result.problems.push("Файл настроек " + file + ": ожидается объект");

        return result;
    }

    const diagnostics = parsed.diagnostics;

    if (diagnostics !== undefined && !isRecord(diagnostics)) {
        result.problems.push(
            "Файл настроек " + file + ": diagnostics обязан быть объектом"
        );
    } else if (diagnostics) {
        result.diagnostics = diagnostics as IRslDiagnosticSettings;

        /*
         * Настройка с опечаткой называется вслух. Молча пропущенная, она
         * выглядит как «уровень правила не работает», и разобраться в этом
         * по поведению нельзя.
         */
        normalizeRslRuleSeverity(result.diagnostics.rules, message => {
            result.problems.push("Настройки: " + message);
        });
    }

    const imports = parsed.imports;

    if (imports !== undefined) {
        const list = isRecord(imports) ? imports.libraryPaths : null;

        if (
            list !== undefined &&
            (!Array.isArray(list) || list.some(item => typeof item !== "string"))
        ) {
            result.problems.push(
                "Файл настроек " + file +
                ": imports.libraryPaths обязан быть списком путей"
            );
        } else if (list) {
            result.libraryPaths = (list as string[])
                .map(item => path.resolve(root, item));
        }
    }

    const quality = parsed.quality;

    if (quality !== undefined) {
        for (const problem of qualityProblems(quality)) {
            result.problems.push("Файл настроек " + file + ": " + problem);
        }

        result.quality = readQualitySettings(
            isRecord(quality) ? quality : {},
            DEFAULT_QUALITY_SETTINGS
        );
    }

    const answers = parsed.answers;

    if (answers !== undefined) {
        /* Опечатка здесь — это номера в ответе: о ней говорится вслух. */
        if (
            !isRecord(answers) ||
            Object.keys(answers).some(name => name !== "hideAccountNumbers") ||
            typeof answers.hideAccountNumbers !== "boolean"
        ) {
            result.problems.push(
                "Файл настроек " + file + ": answers — объект с " +
                "hideAccountNumbers: true или false"
            );
        } else {
            result.hideAccountNumbers = answers.hideAccountNumbers;
        }
    }

    return result;
}

function qualityProblems(quality: unknown): string[] {
    if (!isRecord(quality)) {
        return ["quality обязан быть объектом"];
    }

    const known: Record<string, unknown> = { ...DEFAULT_QUALITY_SETTINGS };

    return Object.entries(quality).flatMap(([name, value]) =>
        !Object.prototype.hasOwnProperty.call(known, name)
            ? ["неизвестная настройка quality." + name]
            : typeof value !== typeof known[name] || Number(value) < 0
                ? ["quality." + name + (typeof known[name] === "number"
                    ? " — число от 0"
                    : " — true или false")]
                : []);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
