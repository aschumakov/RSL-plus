"use strict";

/**
 * Отзывчивость при правке: поток не занят одним куском.
 *
 * Пользователь чувствует не сумму времени, а самый длинный отрезок, в который
 * поток занят непрерывно: пока он занят, редактор не отвечает ни на одну
 * просьбу. Раньше разбор и сборка модели шли одним вызовом, и на большом файле
 * это были десятки миллисекунд подряд.
 *
 * Отдельным файлом, а не рядом с проверкой памяти. Замер памяти сам по себе
 * шумит: он гоняет сборщик мусора и держит сотни версий документа, и делать
 * замер занятости потока в том же процессе — значит мерить последствия чужой
 * проверки. Разные процессы стоят пары секунд и снимают целый класс случайных
 * падений.
 *
 * Проверок две. Возвраты управления считаются в каждой попытке: от скорости
 * машины они не зависят. Время — по лучшей из попыток: чужая нагрузка
 * отрезок только удлиняет, а возврат к монолитной сборке удлинит его во всех
 * сразу. Медиана трёх под нагрузкой ошибалась: 130, 87 и 27 мс.
 */

const assert = require("assert");

const {
    TextDocument
} = require("../server/node_modules/vscode-languageserver-textdocument");
const {
    DocumentAnalysisService
} = require("../server/out/services/documentAnalysisService");
const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { plan: test, runPlanned } = require("./helpers/suite");

const URI = "file:///editing-responsiveness.mac";
const NEEDLE = "  total = total + 1;";
/*
 * Порог занятости.
 *
 * Отделяет порционную работу от прежней, когда весь путь — разбор, перенос
 * хвоста дерева и сборка модели — шёл одним вызовом. В один кусок всё равно
 * попадают неделимые фазы: точечный lex порциями пока не режется.
 */
const BUDGET_MS = 60;
const ATTEMPTS = 5;

/** Файл заведомо больше порога фазового разбора. */
function sample(count) {
    const lines = ["Import common;", ""];

    for (let index = 0; index < count; index++) {
        lines.push(
            "Macro Process" + index + "(document, options)",
            "  Var result = 0;",
            "  Var total = 0;",
            "  if (options == 1)",
            "    result = document.Value;",
            "  end;",
            NEEDLE,
            "  return result;",
            "End;",
            ""
        );
    }

    return lines.join("\n");
}

/**
 * Одна попытка: свежий индекс, свежая служба, одна правка внутри тела.
 *
 * Возвращает самый длинный отрезок занятости и число возвратов управления.
 */
async function attempt(base) {
    let document = TextDocument.create(URI, "rsl", 1, base);

    const documents = { get: uri => (uri === URI ? document : undefined) };
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([URI]);

    const analysis = new DocumentAnalysisService(
        documents,
        index,
        { getAvailable: () => ({ imports: { enabled: false } }) },
        {
            log: () => undefined,
            invalidateProviderCaches: () => undefined,
            onParsed: () => undefined,
            onImports: () => undefined,
            initialParseDelayMs: 0,
            changeDebounceMs: 1
        }
    );

    try {
        analysis.setActiveDocument(URI);
        analysis.open(document);
        await analysis.ensureParsed(document, "force");

        /* Правка внутри тела: точечный путь, который и надо мерить. */
        const at = base.indexOf(NEEDLE, Math.floor(base.length / 2));
        const edited = base.slice(0, at) + "  total = total + 7;" +
            base.slice(at + NEEDLE.length);

        document = TextDocument.create(URI, "rsl", 2, edited);

        const gaps = [];
        /*
         * Возвраты считаются по срабатываниям таймера, а заключительный
         * отрезок в их число не входит: он меряет работу, а не паузу.
         */
        let returns = 0;
        let previous = process.hrtime.bigint();
        /*
         * Между порциями поток свободен, и таймер успевает сработать.
         * Непрерывная занятость — это и есть промежутки между срабатываниями.
         */
        const interval = setInterval(() => {
            const now = process.hrtime.bigint();

            gaps.push(Number(now - previous) / 1e6);
            previous = now;
        }, 1);

        try {
            analysis.changed(document);

            await analysis.ensureParsed(document, "force");

            /*
             * Последний отрезок — вручную.
             *
             * Продолжение await выполняется раньше очередного срабатывания
             * таймера, поэтому промежуток от последнего срабатывания до
             * готовой модели сам в gaps не попадает. Это и есть завершающая
             * порция работы, и монолитная работа в ней осталась бы
             * незамеченной.
             */
            returns = gaps.length;
            gaps.push(
                Number(process.hrtime.bigint() - previous) / 1e6
            );
        } finally {
            clearInterval(interval);
        }

        return { longest: Math.max(...gaps), returns };
    } finally {
        analysis.close(URI);
    }
}

/** Попытки одни на обе проверки. */
let attempts;

async function measured() {
    if (!attempts) {
        const base = sample(2000);

        assert.ok(
            base.length > 100_000,
            "файл обязан быть больше порога фазового разбора: " + base.length
        );
        attempts = [];

        for (let round = 0; round < ATTEMPTS; round++) {
            attempts.push(await attempt(base));
        }

        console.log(
            "[METRIC] правка файла " + Math.round(base.length / 1024) +
            " КБ: занятость потока по попыткам " +
            attempts.map(item => item.longest.toFixed(0)).join(", ") +
            " мс, возвратов управления " +
            attempts.map(item => item.returns).join(", ")
        );
    }

    return attempts;
}

test("сборка модели возвращает управление в каждой попытке", async () => {
    for (const [round, { returns }] of (await measured()).entries()) {
        assert.ok(
            returns >= 2,
            "попытка " + (round + 1) + ": поток обязан возвращать управление, " +
                "а вернул " + returns + " раз"
        );
    }
});

test("сборка модели не занимает поток надолго", async () => {
    const longest = (await measured()).map(item => item.longest);
    const best = Math.min(...longest);

    assert.ok(
        best < BUDGET_MS,
        "непрерывная занятость потока в лучшей попытке: " + best.toFixed(0) +
            " мс при бюджете " + BUDGET_MS + " мс; по попыткам " +
            longest.map(value => value.toFixed(0)).join(", ")
    );
});

void runPlanned();
