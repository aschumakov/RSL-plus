import * as fs from "fs";
import * as path from "path";
import type { Diagnostic } from "vscode-languageserver";

import { RslProjectAnalysis } from "../analysis/projectAnalysis";
import { readRslProjectSettings } from "../core/projectSettingsFile";
import { decodeRslSourceText } from "../core/textDecoding";

/**
 * Новые проблемы в изменённых файлах: «проверь мои изменения».
 *
 * Проверка файла целиком тут не помогает: в рабочем модуле бывает под две
 * сотни давних предупреждений, и среди них не видно своего. Поэтому файл
 * проверяется дважды — в нынешнем виде и в виде ревизии, — и печатается
 * разница. Сообщение считается тем же, если совпали важность, текст и
 * строка кода, на которой оно стоит: номера строк после правки сдвигаются.
 */

export interface IRslChangedSource {
    file: string;
    /** Текст в ревизии; нет — файл новый. */
    before?: string;
}

/** Больше файлов — это уже не «мои изменения», а слияние веток. */
const FILES_CHECKED = 30;
const LINES_SHOWN = 30;
const SEVERITY = ["", "E", "W"];

function key(diagnostic: Diagnostic, lines: readonly string[]): string {
    return diagnostic.severity + "|" + diagnostic.message + "|" +
        (lines[diagnostic.range.start.line] || "").trim();
}

const important = (diagnostic: Diagnostic): boolean =>
    (diagnostic.severity ?? 1) <= 2;

export function newProblems(
    contextRoot: string,
    libraryPaths: readonly string[],
    changed: readonly IRslChangedSource[],
    relative: (file: string) => string
): { summary: string; lines: string[] } {
    const present = changed.filter(item => fs.existsSync(item.file));
    const checked = present.slice(0, FILES_CHECKED);

    if (checked.length === 0) {
        return { summary: "", lines: [] };
    }

    const settings = readRslProjectSettings(
        path.join(contextRoot, "rsl-plus.json"), contextRoot
    );
    const analysis = new RslProjectAnalysis({
        contextRoot,
        settings: settings && settings.problems.length === 0
            ? settings.diagnostics
            : undefined,
        libraryPaths,
        log: () => undefined
    });

    analysis.prepare();

    const now = analysis.analyze(checked.map(item => item.file));
    const old = checked.filter(item => item.before !== undefined);
    const was = new Map(analysis.analyze(
        old.map(item => item.file),
        new Map(old.map(item => [path.resolve(item.file), item.before as string]))
    ).map(result => [result.uri, result]));
    const before = new Map(old.map(item => [path.resolve(item.file), item.before as string]));
    const lines: string[] = [];
    let errors = 0;
    let warnings = 0;
    let fixed = 0;
    let shownEchoes = 0;

    for (const result of now) {
        const file = path.resolve(contextRoot, result.file);
        const current = decodeRslSourceText(fs.readFileSync(file)).split(/\r\n|\r|\n/u);
        const previous = (before.get(file) ?? "").split(/\r\n|\r|\n/u);
        const left = new Map<string, number>();

        for (const diagnostic of (was.get(result.uri)?.diagnostics || []).filter(important)) {
            const name = key(diagnostic, previous);

            left.set(name, (left.get(name) || 0) + 1);
        }

        const fresh = result.diagnostics.filter(important).filter(diagnostic => {
            const name = key(diagnostic, current);
            const count = left.get(name) || 0;

            left.set(name, count - 1);

            return count <= 0;
        });
        const broken = fresh.some(diagnostic => diagnostic.severity !== 2);
        let echoes = 0;

        for (const diagnostic of fresh) {
            if (diagnostic.severity === 2) {
                warnings++;

                /*
                 * После новой ошибки разбора (скобка, END) всё ниже читается
                 * иначе, и предупреждения сыплются каскадом: незакрытая
                 * скобка в рабочем модуле дала их 19. Их только считаем.
                 */
                if (broken) {
                    echoes++;
                    continue;
                }
            } else {
                errors++;
            }

            if (lines.length < LINES_SHOWN) {
                lines.push(relative(file) + ":" + (diagnostic.range.start.line + 1) +
                    "  " + SEVERITY[diagnostic.severity ?? 1] + " " +
                    diagnostic.message.replace(/\s+/gu, " ").trim());
            }
        }

        if (echoes > 0) {
            lines.push(relative(file) + "  // и предупреждений " + echoes +
                ", скорее всего следствие ошибки выше: исправьте её и проверьте снова");
            shownEchoes += echoes;
        }

        for (const count of left.values()) {
            fixed += Math.max(0, count);
        }
    }

    const listed = lines.filter(line => / {2}[EW] /u.test(line)).length;
    const total = errors + warnings - shownEchoes;

    if (total > listed) {
        lines.push("… ещё новых проблем: " + (total - listed));
    }

    return {
        summary: "проверка изменённых файлов" +
            (present.length > checked.length
                ? " (первых " + checked.length + " из " + present.length + ")"
                : "") +
            ": новых ошибок " + errors + ", предупреждений " + warnings +
            (fixed > 0 ? "; исчезло прежних: " + fixed : "") +
            "; давние не показаны",
        lines
    };
}
