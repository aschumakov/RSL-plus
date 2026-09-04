"use strict";

/*
 * Прогрев библиотек: сколько поток занят одним куском.
 *
 * Общее время прогрева про отзывчивость не говорит ничего. Базовая поставка —
 * 9457 файлов, и разница между «полсекунды одним куском» и «полсекунды сотней
 * порций» для человека решающая: в первом случае набор текста замирает, во
 * втором не замечает прогрева вовсе.
 *
 * Поэтому измеряется не сумма, а САМЫЙ ДОЛГИЙ непрерывный кусок: разрыв в
 * очереди событий, пока поток занят. Складывать время самих порций для этого
 * нельзя — между ними бывает и чужая работа, и она в поток тоже попадает.
 *
 *   node build/bench-library-prewarm.js [каталог...]
 *
 * Без аргументов берётся базовая поставка RS-Bank, а если её нет — временное
 * дерево такого же размера.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const outDir = path.join(__dirname, "..", "server", "out");
const { WorkspaceIndex } = require(path.join(outDir, "workspaceIndex"));

/** Бюджет: непрерывный кусок длиннее этого человек замечает как рывок. */
const CHUNK_BUDGET_MS = 25;
const REAL_LIBRARY = "D:\\Achumakov\\RS-Bank.macro\\Mac";
const SYNTHETIC_FILES = 9457;

function macro(name) {
    return [
        "Macro " + name + "()",
        "  Var value = 0;",
        "  return value;",
        "End;",
        ""
    ].join("\n");
}

/** Дерево такой же формы, как поставка: много файлов в сотне папок. */
function makeSynthetic(count) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsl-prewarm-"));

    for (let at = 0; at < count; at++) {
        const dir = path.join(root, "d" + (at % 100));

        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
            path.join(dir, "m" + at + ".mac"),
            macro("M" + at),
            "utf8"
        );
    }

    return root;
}

/**
 * Самая долгая занятость потока за время работы.
 *
 * Измеряется задержкой setImmediate, а не таймером: у таймера на Windows шаг
 * около 16 мс, и куски короче этого он не различает вовсе — холостое опоздание
 * оказывалось больше измеряемого. У setImmediate холостой разброс 0,3 мс.
 *
 * Разрыв между двумя срабатываниями и есть непрерывный кусок: пока поток
 * занят, очередь не двигается. Прогрев уступает поток тем же setImmediate,
 * поэтому один разрыв — это ровно одна его порция.
 */
function watchLag() {
    let worst = 0;
    let last = process.hrtime.bigint();
    let running = true;

    const tick = () => {
        const now = process.hrtime.bigint();
        const gap = Number(now - last) / 1e6;

        if (gap > worst) {
            worst = gap;
        }

        last = now;

        if (running) {
            setImmediate(tick);
        }
    };

    setImmediate(tick);

    return {
        stop() {
            running = false;

            return worst;
        }
    };
}

async function measure(roots) {
    const index = new WorkspaceIndex();

    index.setLibraryPaths(roots);

    const watch = watchLag();
    const startedAt = process.hrtime.bigint();
    const prewarmed = await index.prewarmLibraries();
    const total = Number(process.hrtime.bigint() - startedAt) / 1e6;
    /* Свой разброс у измерителя тоже есть: снимается холостым замером. */
    const chunk = watch.stop();

    return {
        prewarmed,
        total,
        chunk,
        counters: index.libraryCounters
    };
}

/** Разброс измерителя на свободном потоке: с ним и сравнивается измеренное. */
async function idleLag(ms) {
    const watch = watchLag();

    await new Promise(resolve => setTimeout(resolve, ms));

    return watch.stop();
}

(async () => {
    let roots = process.argv.slice(2);
    let temporary;

    if (roots.length === 0) {
        if (fs.existsSync(REAL_LIBRARY)) {
            roots = [REAL_LIBRARY];
        } else {
            temporary = makeSynthetic(SYNTHETIC_FILES);
            roots = [temporary];
        }
    }

    console.log("Каталоги: " + roots.join(", "));

    const idle = await idleLag(200);
    const result = await measure(roots);

    console.log(
        "Прогрето корней: " + result.prewarmed +
        ", имён: " + result.counters.files +
        ", уступок потока: " + result.counters.yields
    );
    console.log("Всего: " + result.total.toFixed(1) + " мс");
    console.log(
        "Самый долгий кусок: " + result.chunk.toFixed(1) +
        " мс (холостой разброс измерителя " + idle.toFixed(2) + " мс)"
    );
    console.log(
        result.chunk <= CHUNK_BUDGET_MS
            ? "Бюджет " + CHUNK_BUDGET_MS + " мс соблюдён"
            : "БЮДЖЕТ " + CHUNK_BUDGET_MS + " мс ПРЕВЫШЕН"
    );

    if (temporary) {
        fs.rmSync(temporary, {
            recursive: true,
            force: true,
            maxRetries: 20,
            retryDelay: 25
        });
    }

    if (result.chunk > CHUNK_BUDGET_MS) {
        process.exitCode = 1;
    }
})();
