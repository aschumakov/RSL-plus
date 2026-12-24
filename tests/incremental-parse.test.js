"use strict";

/**
 * Инкрементальный разбор против полного.
 *
 * Путь берётся только там, где ответ обязан совпасть с полным разбором до
 * последнего смещения: дерево, диагностики, токены. Поэтому проверка
 * дифференциальная — на настоящих правках и на направленных мутациях, — а не
 * «работает ли вообще».
 */

const assert = require("assert");

const {
    fullRslParse,
    beginIncrementalRslParse
} = require("../server/out/services/incrementalParse");
const {
    createRslModelState,
    tryUpdateRslModelState
} = require("../server/out/services/incrementalModel");
const { lexRsl } = require("../server/out/parsing/lexer");
const {
    extractDeclarationsFromSyntax
} = require("../server/out/analysis/declarationExtractor");
const { isFullTestRun } = require("./test-mode");
const { randomFrom } = require("./helpers/random");
const { test } = require("./helpers/suite");

/** Файл из count процедур: больше порога инкрементального пути. */
function sample(count) {
    const lines = ["Import common;", ""];

    for (let index = 0; index < count; index++) {
        lines.push(
            "Macro Process" + index + "(document, options)",
            "  Var result = 0;",
            "  Var total = 0;",
            "  if (options == 1)",
            "    result = document.Value + total;",
            "  end;",
            "  for (position = 0; position < 10; position = position + 1)",
            "    total = total + position;",
            "  end;",
            "  return result;",
            "End;",
            ""
        );
    }

    return lines.join("\n");
}

/**
 * Подпись дерева: вид, границы, имя, служебные смещения и токены узла.
 *
 * Токены узла обязательны: их сдвиг идёт отдельным путём — поиском в новом
 * потоке, — и один промах даёт узел с чужими смещениями при верных границах.
 */
function treeSignature(node) {
    const parts = [];

    const walk = current => {
        parts.push([
            current.kind,
            current.start,
            current.end,
            current.name || "",
            current.parameterListStart ?? "",
            current.parameterListEnd ?? "",
            current.typeName || "",
            current.baseClassName || "",
            current.tokens.map(token =>
                token.kind + "@" + token.start + "-" + token.end +
                "/" + token.line).join(" ")
        ].join(":"));

        for (const child of current.children) {
            walk(child);
        }
    };

    walk(node);

    return parts.join("|");
}

function tokenSignature(tokens) {
    return tokens
        .map(token => [
            token.kind, token.start, token.end, token.line, token.character
        ].join(":"))
        .join("|");
}

function declarationSignature(text, parse) {
    const snapshot = extractDeclarationsFromSyntax(text, parse);
    const parts = [];

    const walk = list => {
        for (const item of list) {
            parts.push([
                item.kind,
                item.name,
                item.start,
                item.end,
                item.selectionStart,
                item.selectionEnd,
                item.startLine,
                item.startCharacter
            ].join(":"));
            walk(item.children || []);
        }
    };

    walk(snapshot.declarations);

    return snapshot.imports.join(",") + "#" + parts.join("|");
}

/**
 * Подпись дерева символов: то, из чего живут навигация и подсветка.
 *
 * Разбор совпал — это ещё не значит, что совпала модель: объявления
 * неизменившихся единиц берутся у прошлой версии со сдвигом, и ошибка
 * сдвига видна только здесь.
 */
function symbolSignature(model) {
    const parts = [];

    const walk = symbol => {
        const range = model.definitionRanges.get(symbol);

        parts.push([
            symbol.id,
            symbol.name,
            symbol.kind,
            symbol.range.start,
            symbol.range.end,
            symbol.selectionRange?.start ?? "",
            symbol.selectionRange?.end ?? "",
            symbol.typeName || "",
            symbol.typeVariant ? "variant" : "",
            symbol.visibility || "",
            symbol.value || "",
            symbol.parameterText || "",
            symbol.baseClassName || "",
            range ? range.start.line + "," + range.start.character : "",
            range ? range.end.line + "," + range.end.character : ""
        ].join(":"));

        for (const child of symbol.children) {
            walk(child);
        }
    };

    walk(model.symbolTree);

    return model.imports.join(",") + "#" + parts.join("|");
}

/**
 * Сравнение подписей с показом первого расхождения.
 *
 * Подпись большого файла — сотни тысяч символов; целиком в отчёте она
 * бесполезна. Нужен один узел, на котором пути разошлись.
 */
function assertSameSignature(left, right, what) {
    if (left === right) {
        return;
    }

    const leftParts = left.split("|");
    const rightParts = right.split("|");

    for (
        let index = 0;
        index < Math.max(leftParts.length, rightParts.length);
        index++
    ) {
        if (leftParts[index] !== rightParts[index]) {
            assert.fail(
                what + ": расхождение на элементе " + index + " из " +
                    leftParts.length + "/" + rightParts.length +
                    "\n  точечно:  " + (leftParts[index] || "(нет)") +
                    "\n  полностью: " + (rightParts[index] || "(нет)")
            );
        }
    }

    assert.fail(what + ": подписи различаются длиной");
}

/** Точечное обновление модели и сверка с полным путём. */
function compare(previousText, nextText) {
    const previousState = createRslModelState(
        previousText,
        fullRslParse(previousText)
    ).state;
    const nextLex = lexRsl(nextText, { includeTrivia: true });
    let decision;
    const update = tryUpdateRslModelState(
        previousState,
        nextText,
        nextLex,
        value => { decision = value; }
    );

    if (!update) {
        return { decision, applied: false };
    }

    const incremental = update.state.parse;
    const full = fullRslParse(nextText);
    const fullModel = createRslModelState(nextText, full).model;

    assertSameSignature(
        treeSignature(incremental.root),
        treeSignature(full.root),
        "дерево"
    );
    assertSameSignature(
        tokenSignature(incremental.tokens),
        tokenSignature(full.tokens),
        "токены"
    );
    assert.deepStrictEqual(
        incremental.diagnostics,
        full.diagnostics,
        "диагностики разбора обязаны совпасть"
    );
    assertSameSignature(
        declarationSignature(nextText, incremental),
        declarationSignature(nextText, full),
        "объявления"
    );
    assertSameSignature(
        symbolSignature(update.model),
        symbolSignature(fullModel),
        "дерево символов"
    );

    return { decision, applied: true };
}

/*
 * Перенос хвоста обязан прерываться внутри поддерева процедуры.
 *
 * Порция кончалась на границе единицы верхнего уровня, а единица в настоящем
 * проекте — это процедура на 238-424 КБ: перенос её поддерева шёл одним куском
 * и держал поток пятнадцать миллисекунд подряд, каким бы малым ни был бюджет
 * порции. Здесь проверяется и прерываемость, и то, что от неё не меняется
 * ответ.
 */

/**
 * Файл из нескольких огромных процедур.
 *
 * Правка идёт в первой, а переносятся поддеревья остальных: именно так устроен
 * настоящий крупный файл, где на 705 КБ приходится два десятка процедур, и
 * самая большая из них — 238 КБ.
 */
function hugeMacros(count, statements) {
    const lines = ["Import common;", ""];

    for (let macro = 0; macro < count; macro++) {
        lines.push("Macro Huge" + macro + "(document, options)");

        for (let index = 0; index < statements; index++) {
            lines.push(
                "  if (options == " + index + ")",
                "    document.Value" + index + " = " + index + ";",
                "    total = total + document.Value" + index + ";",
                "  end;"
            );
        }

        lines.push("  return total;", "End;", "");
    }

    return lines.join("\n");
}

test("перенос хвоста прерывается внутри поддерева процедуры", () => {
    const previousText = hugeMacros(4, 1500);

    assert.ok(
        previousText.length > 200_000,
        "образец обязан быть сравним с настоящей процедурой: " +
            previousText.length
    );

    /* Правка в самом начале огромной процедуры: хвост переносится весь. */
    const at = previousText.indexOf("document.Value0");
    const nextText = previousText.slice(0, at) +
        "document.Other" + previousText.slice(at + 14);
    const previousParse = fullRslParse(previousText);
    const nextLex = lexRsl(nextText, { includeTrivia: true });
    const build = beginIncrementalRslParse(
        previousText,
        previousParse,
        nextText,
        nextLex
    );

    assert.ok(build, "правка внутри процедуры обязана идти точечно");

    /* Порция в одну миллисекунду: перенос обязан пройти много шагов. */
    let steps = 0;

    while (build.step(1)) {
        steps++;

        assert.ok(
            steps < 100_000,
            "перенос обязан продвигаться, а не топтаться на месте"
        );
    }

    assert.ok(
        steps > 1,
        "перенос обязан прерываться, а не идти одним куском: шагов " + steps
    );

    const incremental = build.result();

    assert.ok(incremental, "точечный разбор обязан завершиться");

    const full = fullRslParse(nextText);

    assertSameSignature(
        treeSignature(incremental.parse.root),
        treeSignature(full.root),
        "дерево после порционного переноса"
    );
    assertSameSignature(
        tokenSignature(incremental.parse.tokens),
        tokenSignature(full.tokens),
        "токены после порционного переноса"
    );
    assert.deepStrictEqual(
        incremental.parse.diagnostics,
        full.diagnostics,
        "диагностики после порционного переноса"
    );
});

test("порционный и сплошной перенос дают одно и то же дерево", () => {
    const previousText = hugeMacros(3, 600);
    const at = previousText.indexOf("document.Value0");
    const nextText = previousText.slice(0, at) +
        "document.Other" + previousText.slice(at + 14);
    const previousParse = fullRslParse(previousText);
    const nextLex = lexRsl(nextText, { includeTrivia: true });

    /* Один и тот же перенос: порциями по миллисекунде и без пауз. */
    const sliced = beginIncrementalRslParse(
        previousText,
        previousParse,
        nextText,
        nextLex
    );

    while (sliced.step(1)) {
        /* Пустое тело: шаг сам двигает перенос. */
    }

    const whole = beginIncrementalRslParse(
        previousText,
        previousParse,
        nextText,
        nextLex
    );

    assertSameSignature(
        treeSignature(sliced.result().parse.root),
        treeSignature(whole.result().parse.root),
        "порционный перенос против сплошного"
    );
});

const BASE = sample(400);

test("правка внутри тела процедуры разбирается точечно", () => {
    const at = BASE.indexOf("  total = total + position;", BASE.length / 2);
    const next = BASE.slice(0, at) +
        "  total = total + position + 1;" +
        BASE.slice(at + "  total = total + position;".length);
    const result = compare(BASE, next);

    assert.ok(result.applied, "путь обязан примениться: " + result.decision?.reason);
    assert.strictEqual(result.decision.reason, "incremental");
    assert.strictEqual(result.decision.unitKind, "MacroDeclaration");
});

test("вставка строки в тело процедуры сдвигает хвост правильно", () => {
    const at = BASE.indexOf("  return result;", BASE.length / 3);
    const next = BASE.slice(0, at) +
        "  Var extra = 1;\n" +
        BASE.slice(at);
    const result = compare(BASE, next);

    assert.ok(result.applied, "путь обязан примениться: " + result.decision?.reason);
});

test("лишний End между процедурами остаётся в дереве", () => {
    /* End вне процедуры завершает файл: правка обязана стоять до него. */
    const source = sample(300)
        .replace("Macro Process200(", "End;\nMacro Process200(");
    const at = source.indexOf("result = 0", source.indexOf("Process100("));
    const next = source.slice(0, at) + "\n  " + source.slice(at);
    const update = tryUpdateRslModelState(
        createRslModelState(source, fullRslParse(source)).state,
        next,
        lexRsl(next, { includeTrivia: true })
    );
    const positions = parse => parse.root.tokens.map(token =>
        token.raw + "@" + token.start + "/" + token.line);

    assert.ok(update, "правка должна разобраться точечно");
    assert.ok(update.state.parse.root.tokens.length > 0);
    assert.deepStrictEqual(
        positions(update.state.parse),
        positions(fullRslParse(next))
    );
});

test("удаление строки внутри процедуры тоже точечное", () => {
    const at = BASE.indexOf("  Var total = 0;\n", BASE.length / 2);
    const next = BASE.slice(0, at) +
        BASE.slice(at + "  Var total = 0;\n".length);
    const result = compare(BASE, next);

    assert.ok(result.applied, "путь обязан примениться: " + result.decision?.reason);
});

test("правка Import уходит на полный разбор", () => {
    const next = BASE.replace("Import common;", "Import commonInter;");
    const result = compare(BASE, next);

    assert.strictEqual(result.applied, false);
    assert.ok(
        ["importTouched", "noUnit", "multipleUnits", "unsupportedUnit"]
            .includes(result.decision.reason),
        "причина: " + result.decision.reason
    );
});

test("незакрытый блок уходит на полный разбор", () => {
    const at = BASE.indexOf("  end;\n", BASE.length / 2);
    const next = BASE.slice(0, at) + BASE.slice(at + "  end;\n".length);
    const result = compare(BASE, next);

    assert.strictEqual(
        result.applied,
        false,
        "потеря END меняет деление файла на единицы"
    );
});

test("правка на границе процедуры уходит на полный разбор", () => {
    const at = BASE.indexOf("End;\n", BASE.length / 2);
    const next = BASE.slice(0, at) + "End;;\n" + BASE.slice(at + "End;\n".length);
    const result = compare(BASE, next);

    assert.strictEqual(result.applied, false);
});

test("маленький файл идёт полным путём", () => {
    const small = sample(3);
    const next = small.replace("Var result = 0;", "Var result = 1;");
    const result = compare(small, next);

    assert.strictEqual(result.applied, false);
    assert.strictEqual(result.decision.reason, "smallFile");
});

/*
 * Направленные мутации: правки в разные места файла. Каждая, если пошла
 * точечным путём, обязана дать в точности то же, что полный разбор.
 *
 * В полном наборе их сто, в быстром двадцать: каждая сверка — это разбор
 * файла на 400 процедур дважды и сравнение четырёх подписей, и сто таких
 * сверок занимают больше времени, чем весь остальной быстрый набор.
 */
test("направленные мутации совпадают с полным разбором", () => {
    let applied = 0;
    let refused = 0;
    const inserts = [" ", "\n", "  Var extra = 1;\n", "+ 1", "0", "  "];
    /* Своя «случайность»: тест обязан быть повторяемым. */
    const random = randomFrom(12345);

    const attempts = isFullTestRun() ? 100 : 20;

    for (let attempt = 0; attempt < attempts; attempt++) {
        const at = Math.floor(
            BASE.length * 0.2 + random() * BASE.length * 0.7
        );
        const insert = inserts[Math.floor(random() * inserts.length)];
        const removeCount = Math.floor(random() * 6);
        const next = BASE.slice(0, at) + insert +
            BASE.slice(at + removeCount);
        const result = compare(BASE, next);

        if (result.applied) {
            applied++;
        } else {
            refused++;
        }
    }

    console.log(
        `[METRIC] мутации: точечно ${applied}, полным путём ${refused}`
    );
    assert.ok(
        applied > 0,
        "хотя бы часть правок обязана идти точечным путём"
    );
});
