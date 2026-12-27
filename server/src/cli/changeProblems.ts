import * as fs from "fs";
import type { Diagnostic } from "vscode-languageserver";

import { canonicalPath } from "../core/identity/filePath";
import { decodeRslSourceText } from "../core/textDecoding";
import { rslOwnedDeclarations } from "../analysis/declarationPath";
import { readDeclarationsOf, type RslCliCatalog } from "../indexing/projectCatalog";
import { normalizeIdentifier } from "../parsing/lexer";
import { openProjectCheck } from "./projectCheck";

/**
 * Новые проблемы в изменённых файлах: «проверь мои изменения».
 *
 * Проверка файла целиком тут не помогает: в рабочем модуле бывает под две
 * сотни давних предупреждений, и среди них не видно своего. Поэтому файл
 * проверяется дважды — в нынешнем виде и в виде ревизии, — и печатается
 * разница. Сообщение считается тем же, если совпали проверка, важность,
 * текст, строка кода и процедура, в которой оно стоит: номера строк после
 * правки сдвигаются, а такая же строка бывает и в соседней процедуре.
 */

export interface IRslChangedSource {
    file: string;
    /** Текст в ревизии; нет — файл новый. */
    before?: string;
}

/** Больше файлов — это уже не «мои изменения», а слияние веток. */
const FILES_CHECKED = 30;
const LINES_SHOWN = 30;
const NAMES_SHOWN = 15;
const UNKNOWN_NAME = "unknown-variable";
const SEVERITY = ["", "E", "W"];

/** Одно сообщение проверки и где оно стоит. */
interface IPlacedProblem {
    diagnostic: Diagnostic;
    /** Процедура или класс: `склад.добавить`; пусто — код модуля. */
    owner: string;
    key: string;
}

/** Сообщения файла вместе с процедурами, в которых они стоят. */
function placed(
    found: readonly Diagnostic[],
    source: string
): { problems: IPlacedProblem[]; owners: ReadonlySet<string> } {
    const lines = source.split(/\r\n|\r|\n/u);
    const units = found.length === 0
        ? []
        : [...rslOwnedDeclarations(
            readDeclarationsOf(source)?.declarations || []
        )].filter(({ declaration }) => declaration.kind !== "variable")
            .map(({ declaration, container }) => ({
                name: normalizeIdentifier(
                    (container && container + ".") + declaration.name
                ),
                start: declaration.start,
                end: declaration.end
            }));
    const starts = lineStarts(source);

    return {
        owners: new Set(units.map(unit => unit.name)),
        problems: found.map(diagnostic => {
            const { start } = diagnostic.range;
            const offset = starts[start.line] + start.character;

            return {
                diagnostic,
                /* Вложенные идут после объемлющих: последняя — самая узкая. */
                owner: units.filter(unit =>
                    unit.start <= offset && offset < unit.end).pop()?.name ?? "",
                key: [
                    diagnostic.code,
                    diagnostic.severity,
                    diagnostic.message,
                    /*
                     * Имя уже в сообщении, а строка с ним — заголовок
                     * процедуры: новый параметр не делает прежние «не
                     * используется» новыми.
                     */
                    diagnostic.code === "unused-declaration"
                        ? ""
                        : (lines[start.line] || "").trim()
                ].join("|")
            };
        })
    };
}

function lineStarts(source: string): number[] {
    return [0, ...[...source.matchAll(/\r\n|\r|\n/gu)]
        .map(match => match.index + match[0].length)];
}

/**
 * Каких сообщений раньше не было и сколько прежних исчезло.
 *
 * Сначала сходятся сообщения одной и той же процедуры. Процедуру могли и
 * переименовать, и разделить, а незакрытый IF прячет в неё соседние, поэтому
 * оставшееся сходится и без неё — если прежней больше нет или нынешней не
 * было.
 */
function compare(
    was: ReturnType<typeof placed>,
    now: ReturnType<typeof placed>
): { fresh: Diagnostic[]; fixed: number } {
    const left = new Set(was.problems);
    const match = (
        problems: readonly IPlacedProblem[],
        keyOf: (problem: IPlacedProblem) => string,
        isSame: (old: IPlacedProblem, problem: IPlacedProblem) => boolean
    ): IPlacedProblem[] => {
        const known = new Map<string, IPlacedProblem[]>();

        for (const old of left) {
            const items = known.get(keyOf(old));

            if (items) {
                items.push(old);
            } else {
                known.set(keyOf(old), [old]);
            }
        }

        return problems.filter(problem => {
            const items = known.get(keyOf(problem)) || [];
            const at = items.findIndex(old => isSame(old, problem));

            if (at < 0) {
                return true;
            }

            left.delete(items[at]);
            items.splice(at, 1);

            return false;
        });
    };
    const rest = match(
        now.problems, item => item.owner + "|" + item.key, () => true
    );
    const fresh = left.size === 0 ? rest : match(
        rest,
        item => item.key,
        (old, problem) => !now.owners.has(old.owner) ||
            !was.owners.has(problem.owner)
    );

    return {
        fresh: fresh.map(({ diagnostic }) => diagnostic),
        fixed: left.size
    };
}

/** Неизвестные имена и первые их места. */
function unknownNames(found: readonly Diagnostic[]): Map<string, string> {
    const places = new Map<string, string>();

    for (const { code, data, range } of found) {
        if (code !== UNKNOWN_NAME) {
            continue;
        }

        const { name } = data as { name: string };
        const key = normalizeIdentifier(name);

        if (!places.has(key)) {
            places.set(key, name + " (" + (range.start.line + 1) + ")");
        }
    }

    return places;
}

/**
 * Имена, которые стали неизвестными: до правки их не было или они были
 * объявлены.
 *
 * По умолчанию проверка неизвестных имён выключена: в макросе бывают имена,
 * которые даёт запустившая его программа. Но такое имя в файле обычно уже
 * есть, а появившееся с правкой — чаще всего опечатка или забытый Import.
 */
function newNames(
    file: string,
    now: readonly Diagnostic[],
    was: readonly Diagnostic[]
): string[] {
    const before = unknownNames(was);
    const all = [...unknownNames(now)]
        .filter(([key]) => !before.has(key))
        .map(([, place]) => place);

    return all.length === 0 ? [] : [
        file + "  // не найдены объявления новых имён: " +
        all.slice(0, NAMES_SHOWN).join(", ") +
        (all.length > NAMES_SHOWN ? " и ещё " + (all.length - NAMES_SHOWN) : "") +
        " — опечатка, нет Import или имя даёт запускающая программа"
    ];
}

export function newProblems(
    contextRoot: string,
    libraryPaths: readonly string[],
    changed: readonly IRslChangedSource[],
    relative: (file: string) => string,
    catalog: RslCliCatalog
): { summary: string; lines: string[] } {
    const present = changed.filter(item => fs.existsSync(item.file));
    const checked = present.slice(0, FILES_CHECKED);

    if (checked.length === 0) {
        return { summary: "", lines: [] };
    }

    const { analysis, namesForced } = openProjectCheck(
        contextRoot, libraryPaths, catalog, true
    );
    const now = analysis.analyze(checked.map(item => item.file));
    const old = checked.filter(item => item.before !== undefined);
    const before = new Map(old.map(item =>
        [canonicalPath(item.file), item.before as string]));
    const was = new Map(analysis.analyze(old.map(item => item.file), before)
        .map(result => [result.uri, result]));
    const lines: string[] = [];
    let errors = 0;
    let warnings = 0;
    let fixed = 0;
    let shownEchoes = 0;

    for (const result of now) {
        const file = canonicalPath(contextRoot, result.file);
        const past = was.get(result.uri)?.diagnostics || [];
        /* Неизвестные имена, о которых проект не просил, — отдельной строкой. */
        const counted = (diagnostic: Diagnostic): boolean =>
            (diagnostic.severity ?? 1) <= 2 &&
            !(namesForced && diagnostic.code === UNKNOWN_NAME);
        const { fresh, fixed: gone } = compare(
            placed(past.filter(counted), before.get(file) ?? ""),
            placed(
                result.diagnostics.filter(counted),
                decodeRslSourceText(fs.readFileSync(file))
            )
        );
        const broken = fresh.some(diagnostic => diagnostic.severity !== 2 &&
            /* Ошибка в запросе разбору остального файла не мешает. */
            !String(diagnostic.code).startsWith("sql-"));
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
                    String(diagnostic.code ?? "") + " — " +
                    diagnostic.message.replace(/\s+/gu, " ").trim());
            }
        }

        if (echoes > 0) {
            lines.push(relative(file) + "  // и предупреждений " + echoes +
                ", скорее всего следствие ошибки выше: исправьте её и проверьте снова");
            shownEchoes += echoes;
        }

        /* После ошибки разбора и имена читаются не те. */
        if (namesForced && !broken) {
            lines.push(...newNames(relative(file), result.diagnostics, past));
        }

        fixed += gone;
    }

    const listed = lines.filter(line => / {2}[EW] /u.test(line)).length;
    const total = errors + warnings - shownEchoes;

    if (total > listed) {
        lines.push("… ещё новых проблем: " + (total - listed));
    }

    return {
        summary: (present.length > checked.length
            ? " (первых " + checked.length + " из " + present.length + ")"
            : "") +
            ": новых ошибок " + errors + ", предупреждений " + warnings +
            (fixed > 0 ? "; исчезло прежних: " + fixed : "") +
            "; давние не показаны",
        lines
    };
}
