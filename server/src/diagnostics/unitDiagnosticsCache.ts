import type { Diagnostic } from "vscode-languageserver";

import {
    diffRslDocumentUnits,
    rslDocumentUnitsOf,
    type IRslDocumentUnit
} from "../analysis/documentUnits";
import { positionAtOffset } from "../core/documentPosition";
import { LruCache } from "../core/lruCache";
import type { RslUnitCacheLane } from "./ruleRegistry";
import type { IIndexedModule } from "../workspaceIndex";

/**
 * Кэш локальных диагностик по единицам документа.
 *
 * Правка почти всегда задевает одну единицу из нескольких десятков: тело одного
 * Macro, одно поле класса. Остальные единицы после правки те же — им нужен не
 * пересчёт, а перенос смещений.
 *
 * Переиспользуются только проверки, результат которых зависит ровно от текста
 * своей единицы: длина имени и строки, незакрытая строка, неизвестный escape,
 * устаревшее объявление, отладочный BREAK. Проверки, которые смотрят за
 * пределы единицы — область видимости, использование до объявления, дубликаты
 * имён, — считаются как прежде: их результат зависит от всего файла, и
 * переиспользование давало бы неверный ответ, а не выигрыш.
 *
 * Диагностика хранится смещениями ОТНОСИТЕЛЬНО куска своей единицы. Тогда
 * перенос — это сложение, и он не зависит от того, сдвинулась единица на строку
 * или на десять: абсолютные позиции пересчитываются по новому тексту.
 *
 * Именно куска, а не единицы: верхний уровень — промежутки между макросами, а
 * класс — между методами. Макрос вырос на строку, и всё, что в этих единицах
 * ниже него, сдвинулось, хотя начало единицы осталось на месте.
 *
 * Записей на файл несколько — по одной на ленту (см. RslUnitCacheLane).
 * Проверки, зависящие только от текста, и проверки, читающие импорты, устаревают
 * от разных событий: дочитанный Import обнуляет вторую ленту и не трогает
 * первую. Одна общая запись означала бы пересчёт обеих.
 */
export interface IRslUnitDiagnosticRecord {
    start: IRslUnitPlace;
    end: IRslUnitPlace;
    diagnostic: Diagnostic;
}

/** Место в единице: номер куска и смещение от его начала. */
interface IRslUnitPlace {
    range: number;
    offset: number;
}

interface IRslUnitDiagnosticsEntry {
    uri: string;
    /**
     * Отпечаток настроек, при которых результат посчитан.
     *
     * Кэшируемые проверки включаются настройками, и выключенная проверка не
     * даёт находок — а не даёт «те же находки, что и раньше». Без отпечатка
     * снятая галочка `debugBreak` оставляла бы предупреждения в файле до
     * закрытия, а поставленная — не добавляла их в нетронутых процедурах.
     */
    fingerprint: string;
    source: string;
    units: readonly IRslDocumentUnit[];
    byUnit: Map<string, IRslUnitDiagnosticRecord[]>;
    /**
     * Единицы, находку которых сдвигом не перенести: она кончается в чужом
     * тексте (незакрытый комментарий) или называет номер строки. Их считают
     * заново всегда.
     */
    fixed: ReadonlySet<string>;
    /** Оценка занятой памяти: по ней кэш и ограничивается. */
    bytes: number;
}

/**
 * Один расчёт файла: что переиспользовать и чем закончить.
 *
 * Расчёт заканчивается двояко. Полный проход всех кэшируемых проверок даёт
 * результат, который можно запомнить, — это commit. Отменённый расчёт и расчёт,
 * упёршийся в лимит Problems, дают неполный результат: запоминать его нельзя,
 * иначе следующая правка «переиспользует» находки, которых не искали. Такой
 * расчёт заканчивается abort, и прежняя запись остаётся нетронутой.
 */
export interface IRslUnitDiagnosticsRun {
    /** Единицы, которые нужно посчитать заново. */
    readonly stale: readonly IRslDocumentUnit[];
    /** Единицы, чей результат взят из прошлой записи. */
    readonly keep: readonly IRslDocumentUnit[];
    /** Готовые диагностики неизменившихся единиц, уже с новыми позициями. */
    readonly reused: readonly Diagnostic[];
    /** Все единицы новой версии — в них раскладывается новый результат. */
    readonly units: readonly IRslDocumentUnit[];
    /** Пересчитывается весь файл: прошлого результата нет или он не годится. */
    readonly full: boolean;
    /** Запомнить посчитанное: только после полного прохода. */
    commit(diagnostics: readonly Diagnostic[]): void;
    /** Ничего не менять: результат неполон. */
    abort(): void;
}

/*
 * Оценка веса одной записи.
 *
 * Считать точно нечем: JS не сообщает размер объекта. Берётся то, что задаёт
 * порядок величины, — исходный текст (по два байта на символ) и находки, у
 * каждой из которых есть сообщение, позиции и код. Ошибка такой оценки в разы
 * не страшна: она нужна, чтобы кэш не удерживал десятки мегабайт, а не чтобы
 * знать их точное число.
 */
const BYTES_PER_RECORD = 256;

/** Записей в кэше: открытых документов не бывает много. */
const DEFAULT_MAX_ENTRIES = 24;

/**
 * Верхняя граница памяти кэша.
 *
 * Ограничения по числу файлов мало: в проверенном репозитории есть модули по
 * 700 КБ, и двадцать четыре таких записи — это десятки мегабайт, удерживаемых
 * ради ускорения повторного расчёта.
 */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** Ленты, которые может держать кэш: см. RslUnitCacheLane. */
const UNIT_CACHE_LANES: readonly RslUnitCacheLane[] = ["text", "imports"];

/** «Уже проверено выше (строка 12)»: после правки номер был бы прежним. */
const NAMES_LINE = /\(строка \d+\)/u;

/** Ключ записи: файл и лента. */
function entryKey(uri: string, lane: RslUnitCacheLane): string {
    return uri + "\u0000" + lane;
}

export interface IRslUnitDiagnosticsCacheOptions {
    maxEntries?: number;
    maxBytes?: number;
}

/** Попадания и промахи одной ленты: по ним видно, что от чего устаревает. */
export interface IRslUnitCacheLaneStats {
    hits: number;
    misses: number;
}

export class RslUnitDiagnosticsCache {
    private readonly entries: LruCache<string, IRslUnitDiagnosticsEntry>;
    private readonly maxBytes: number;
    private usedBytes = 0;
    /*
     * Счётчик по лентам.
     *
     * Без него разделение лент нечем проверить: снаружи видно только итоговый
     * список находок, одинаковый и при переиспользовании, и при пересчёте.
     */
    private readonly laneCounters = new Map<
        RslUnitCacheLane,
        IRslUnitCacheLaneStats
    >();

    constructor(options: IRslUnitDiagnosticsCacheOptions = {}) {
        this.entries = new LruCache(
            Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES)
        );
        this.maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
    }

    /**
     * Начать расчёт файла.
     *
     * Прошлая запись используется, только если она о том же файле и посчитана
     * при тех же настройках: единицы сопоставляются по устойчивому
     * идентификатору, а совпадение текста проверяется по обоим исходникам, а не
     * по одному отпечатку.
     */
    begin(
        module: IIndexedModule,
        lane: RslUnitCacheLane,
        fingerprint: string
    ): IRslUnitDiagnosticsRun {
        const units = rslDocumentUnitsOf(module);
        const key = entryKey(module.uri, lane);
        const previous = this.entries.get(key);
        const usable = previous &&
            previous.uri === module.uri &&
            previous.fingerprint === fingerprint
            ? previous
            : undefined;

        this.countLane(lane, usable !== undefined);

        if (!usable) {
            return this.createRun(module, key, fingerprint, {
                units,
                stale: units,
                keep: [],
                reused: [],
                full: true,
                previous: undefined
            });
        }

        const diff = diffRslDocumentUnits(usable.units, units, {
            previous: usable.source,
            next: module.source
        });
        const same = [...diff.unchanged, ...diff.shifted];
        const keep = same.filter(unit => !usable.fixed.has(unit.id));
        const reused: Diagnostic[] = [];

        for (const unit of keep) {
            for (const record of usable.byUnit.get(unit.id) || []) {
                reused.push(shiftDiagnostic(module, unit, record));
            }
        }

        return this.createRun(module, key, fingerprint, {
            units,
            stale: [
                ...diff.changed,
                ...diff.added,
                ...same.filter(unit => usable.fixed.has(unit.id))
            ],
            keep,
            reused,
            full: false,
            previous: usable
        });
    }

    /** Файл закрыт: держать его текст и находки больше незачем. */
    forget(uri: string): void {
        for (const lane of UNIT_CACHE_LANES) {
            this.forgetEntry(entryKey(uri, lane));
        }
    }

    private forgetEntry(key: string): void {
        const entry = this.entries.get(key);

        if (!entry) {
            return;
        }

        this.usedBytes -= entry.bytes;
        this.entries.delete(key);
    }

    clear(): void {
        this.entries.clear();
        this.usedBytes = 0;
        this.laneCounters.clear();
    }

    /** Сколько записей и сколько памяти удерживается: для тестов и профиля. */
    get size(): number {
        return this.entries.size;
    }

    get bytes(): number {
        return this.usedBytes;
    }

    /** Попадания и промахи по лентам: для тестов и профиля. */
    laneStats(lane: RslUnitCacheLane): IRslUnitCacheLaneStats {
        return { ...(this.laneCounters.get(lane) || { hits: 0, misses: 0 }) };
    }

    private countLane(lane: RslUnitCacheLane, hit: boolean): void {
        const counter = this.laneCounters.get(lane) ||
            { hits: 0, misses: 0 };

        if (hit) {
            counter.hits++;
        } else {
            counter.misses++;
        }

        this.laneCounters.set(lane, counter);
    }

    private createRun(
        module: IIndexedModule,
        key: string,
        fingerprint: string,
        plan: {
            units: readonly IRslDocumentUnit[];
            stale: readonly IRslDocumentUnit[];
            keep: readonly IRslDocumentUnit[];
            reused: readonly Diagnostic[];
            full: boolean;
            previous: IRslUnitDiagnosticsEntry | undefined;
        }
    ): IRslUnitDiagnosticsRun {
        let finished = false;

        return {
            ...plan,
            commit: (diagnostics: readonly Diagnostic[]): void => {
                if (finished) {
                    return;
                }
                finished = true;
                this.store(module, key, fingerprint, plan, diagnostics);
            },
            abort: (): void => {
                finished = true;
            }
        };
    }

    private store(
        module: IIndexedModule,
        key: string,
        fingerprint: string,
        plan: {
            units: readonly IRslDocumentUnit[];
            keep: readonly IRslDocumentUnit[];
            previous: IRslUnitDiagnosticsEntry | undefined;
        },
        diagnostics: readonly Diagnostic[]
    ): void {
        const { byUnit, fixed } = collectRslUnitDiagnostics(
            module,
            plan.units,
            diagnostics
        );

        /*
         * Переносятся записи ТОЛЬКО переиспользованных единиц.
         *
         * У пересчитанной единицы новый результат полон, в том числе когда он
         * пуст: правка могла убрать находку. Перенос прежних записей по
         * признаку «сейчас ничего не нашлось» оставлял бы исправленное в кэше
         * навсегда.
         */
        for (const unit of plan.keep) {
            if (byUnit.has(unit.id)) {
                continue;
            }

            const kept = plan.previous?.byUnit.get(unit.id);

            if (kept) {
                byUnit.set(unit.id, kept);
            }
        }

        let records = 0;
        byUnit.forEach(list => {
            records += list.length;
        });

        const bytes = module.source.length * 2 + records * BYTES_PER_RECORD;

        /* Запись, которая одна не помещается в границу, не запоминается. */
        if (bytes > this.maxBytes) {
            this.forgetEntry(key);

            return;
        }

        this.forgetEntry(key);
        this.evictOldest(bytes);

        /* Вытесненное по числу записей тоже уходит из счёта занятого объёма. */
        const evicted = this.entries.set(key, {
            uri: module.uri,
            fingerprint,
            source: module.source,
            units: plan.units,
            byUnit,
            fixed,
            bytes
        });

        for (const [, entry] of evicted) {
            this.usedBytes -= entry.bytes;
        }

        this.usedBytes += bytes;
    }

    /** Освободить место под новую запись: сначала уходят самые давние. */
    private evictOldest(incoming: number): void {
        while (this.usedBytes + incoming > this.maxBytes) {
            const oldest = this.entries.peekOldest();

            if (oldest === undefined) {
                this.usedBytes = 0;

                return;
            }

            this.forgetEntry(oldest);
        }
    }
}

/**
 * Расчёт без кэша: считается всё, запоминать некуда.
 *
 * Так работают прямые вызовы диагностик — из тестов и batch-клиентов. Кэш
 * принадлежит движку и живёт вместе с открытыми документами; у одиночного
 * вызова владельца нет, и заводить общий на модуль значило бы делить состояние
 * между несвязанными расчётами.
 */
export function runRslUnitDiagnosticsWithoutCache(
    _module: IIndexedModule
): IRslUnitDiagnosticsRun {
    /*
     * Разбиение на единицы здесь не считается вовсе.
     *
     * Оно нужно только для того, чтобы решить, что переиспользовать, и чтобы
     * разложить результат по единицам. Без кэша не делается ни то, ни другое,
     * а на мелком файле лишний обход дерева заметен: таких вызовов по одному
     * на файл при сплошном проходе по проекту.
     */
    return {
        units: [],
        stale: [],
        keep: [],
        reused: [],
        full: true,
        commit: () => undefined,
        abort: () => undefined
    };
}

/** Диагностика единицы с позициями по новому тексту. */
function shiftDiagnostic(
    module: IIndexedModule,
    unit: IRslDocumentUnit,
    record: IRslUnitDiagnosticRecord
): Diagnostic {
    const start = unit.ranges[record.start.range].start + record.start.offset;
    const end = unit.ranges[record.end.range].start + record.end.offset;
    const lineStarts = module.lex.lineStarts;

    return {
        ...record.diagnostic,
        range: {
            start: positionAtOffset(lineStarts, start),
            end: positionAtOffset(lineStarts, end)
        },
        data: withOffsets(record.diagnostic.data, start, end)
    };
}

/**
 * Смещения внутри data тоже переносятся.
 *
 * По ним Quick Fix находит место правки: оставить прежние значило бы предложить
 * исправление не там, где оно нужно.
 */
function withOffsets(data: unknown, start: number, end: number): unknown {
    if (!data || typeof data !== "object") {
        return data;
    }

    const known = data as { start?: unknown; end?: unknown };

    if (typeof known.start !== "number" || typeof known.end !== "number") {
        return data;
    }

    return { ...data, start, end };
}

/**
 * Раскладывает посчитанные диагностики по единицам.
 *
 * Позиция диагностики переводится в смещение по строкам новой версии: так
 * запись не зависит от того, что именно её создало.
 */
function collectRslUnitDiagnostics(
    module: IIndexedModule,
    units: readonly IRslDocumentUnit[],
    diagnostics: readonly Diagnostic[]
): {
    byUnit: Map<string, IRslUnitDiagnosticRecord[]>;
    fixed: Set<string>;
} {
    const byUnit = new Map<string, IRslUnitDiagnosticRecord[]>();
    const fixed = new Set<string>();
    const lineStarts = module.lex.lineStarts;

    const pieces = diagnostics.length > 0 ? piecesOf(units) : [];

    for (const diagnostic of diagnostics) {
        const start = offsetOf(lineStarts, diagnostic.range.start);
        const end = offsetOf(lineStarts, diagnostic.range.end);
        const first = pieceAt(pieces, start);

        if (!first) {
            continue;
        }

        const { unit } = first;
        /* Конец находки вправе стоять и сразу за куском. */
        const last = end <= first.end ? first : pieceAt(pieces, end - 1);

        if (last?.unit !== unit || NAMES_LINE.test(diagnostic.message)) {
            fixed.add(unit.id);
            continue;
        }

        const records = byUnit.get(unit.id) || [];

        records.push({
            start: { range: first.range, offset: start - first.start },
            end: { range: last.range, offset: end - last.start },
            diagnostic
        });
        byUnit.set(unit.id, records);
    }

    return { byUnit, fixed };
}

/** Кусок текста и единица, которой он принадлежит. */
interface IRslUnitPiece {
    unit: IRslDocumentUnit;
    range: number;
    start: number;
    end: number;
}

/** Все куски файла по порядку: они не пересекаются. */
function piecesOf(units: readonly IRslDocumentUnit[]): IRslUnitPiece[] {
    const pieces: IRslUnitPiece[] = [];

    for (const unit of units) {
        unit.ranges.forEach(({ start, end }, range) => {
            pieces.push({ unit, range, start, end });
        });
    }

    return pieces.sort((left, right) => left.start - right.start);
}

/** Кусок, в котором лежит смещение. */
function pieceAt(
    pieces: readonly IRslUnitPiece[],
    offset: number
): IRslUnitPiece | undefined {
    let low = 0;
    let high = pieces.length;

    while (low < high) {
        const middle = (low + high) >>> 1;

        if (pieces[middle].end <= offset) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }

    const piece = pieces[low];

    return piece && piece.start <= offset ? piece : undefined;
}

function offsetOf(
    lineStarts: readonly number[],
    position: { line: number; character: number }
): number {
    const line = Math.max(0, Math.min(position.line, lineStarts.length - 1));

    return lineStarts[line] + position.character;
}

/**
 * Токены, попадающие в куски перечисленных единиц.
 *
 * gaps — куда записать номера токенов, перед которыми что-то пропущено:
 * соседние в ответе, в файле они соседними не были.
 */
export function tokensOfRslUnits<T extends { start: number }>(
    tokens: readonly T[],
    units: readonly IRslDocumentUnit[],
    gaps?: Set<number>
): T[] {
    if (units.length === 0) {
        return [];
    }

    const ranges = units
        .flatMap(unit => unit.ranges.map(range => ({ ...range })))
        .sort((first, second) => first.start - second.start);
    const result: T[] = [];
    let expected = 0;

    for (const range of ranges) {
        let low = 0;
        let high = tokens.length;

        while (low < high) {
            const middle = (low + high) >>> 1;

            if (tokens[middle].start < range.start) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        if (low > expected) {
            gaps?.add(result.length);
        }

        for (; low < tokens.length && tokens[low].start < range.end; low++) {
            result.push(tokens[low]);
        }

        expected = low;
    }

    return result;
}
