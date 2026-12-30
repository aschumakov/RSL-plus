"use strict";

/**
 * Четыре рефакторинга: Extract Variable, Extract Macro, Inline Variable и
 * заготовка переопределения.
 *
 * Формат один на все: в исходном тексте маркерами «[» и «]» отмечено
 * выделение, а ожидается либо получившийся текст, либо `null` — «действие не
 * предлагается». Половина случаев здесь именно про отказ, и это не перекос:
 * рефакторинг, который иногда портит код, хуже отсутствующего. За отсутствующим
 * человек идёт править руками, а испорченное находит на рабочем месте.
 */

const assert = require("assert");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const {
    createRslRefactorRegistry,
    keepsRslSyntax
} = require("../server/out/features/codeActions/refactorRegistry");
const {
    extractVariableRefactor,
    inlineVariableRefactor
} = require("../server/out/features/codeActions/extractRefactors");
const {
    extractMacroRefactor
} = require("../server/out/features/codeActions/extractMacro");
const {
    generateOverrideRefactor
} = require("../server/out/features/codeActions/generateOverride");
const { test } = require("./helpers/suite");
const { assertRatio } = require("./measure");

const MAIN = "file:///d:/ref/main.mac";

const REFACTORS = {
    extractVariable: extractVariableRefactor,
    extractMacro: extractMacroRefactor,
    inlineVariable: inlineVariableRefactor,
    generateOverride: generateOverrideRefactor
};

/**
 * Применить действие к размеченному тексту.
 *
 * Возвращает получившийся текст или undefined, если действие не предложено.
 */
function apply(refactorId, marked, options = {}) {
    const start = marked.indexOf("[");
    const withoutStart = marked.replace("[", "");
    const end = withoutStart.indexOf("]");
    /* ‹ › — квадратные скобки самой программы: [ ] заняты выделением. */
    const source = withoutStart.replace("]", "")
        .replace(/‹/gu, "[").replace(/›/gu, "]");

    assert.ok(start >= 0 && end >= 0, "выделение обязано быть размечено");

    const index = new WorkspaceIndex();
    const library = options.library || {};

    index.registerWorkspaceFiles([MAIN, ...Object.keys(library)]);

    for (const [uri, text] of Object.entries(library)) {
        index.updateOpenModule(uri, text, 1);
    }

    const module = index.updateOpenModule(MAIN, source, 1);
    const registry = createRslRefactorRegistry([REFACTORS[refactorId]]);
    const settings = { indent: "  ", keywordCase: options.keywordCase };
    const actions = registry.build({
        module,
        index,
        start,
        end,
        options: settings,
        isCancelled: () => false
    });

    if (actions.length === 0) {
        return undefined;
    }

    const chosen = options.pick ? actions[options.pick] : actions[0];
    const resolved = registry.resolve(chosen, () => module, index, settings);
    const edits = resolved.edit?.changes?.[MAIN] || [];
    const offsetAt = position =>
        module.lex.lineStarts[position.line] + position.character;
    const ordered = [...edits].sort((left, right) =>
        offsetAt(right.range.start) - offsetAt(left.range.start));
    let result = source;

    for (const edit of ordered) {
        result = result.slice(0, offsetAt(edit.range.start)) +
            edit.newText +
            result.slice(offsetAt(edit.range.end));
    }

    return { text: result, title: chosen.title, count: actions.length };
}

/** Один случай таблицы. */
function check(name, refactorId, marked, expected, options) {
    test(name, () => {
        const result = apply(refactorId, marked, options);

        if (expected === null) {
            assert.strictEqual(
                result,
                undefined,
                "действие не должно предлагаться, а оно дало:\n" +
                    (result && result.text)
            );

            return;
        }

        assert.ok(result, "действие обязано предлагаться");
        assert.strictEqual(result.text, expected);
    });
}

/* ── Extract Variable ───────────────────────────────────────────────────── */

check(
    "первая строка ELSE: объявление остаётся в своей ветке",
    "extractVariable",
    "Macro Run(a, b)\n  If (a)\n    Return 1;\n  Else\n    x = ([a + b]) * 2;\n" +
        "  End;\n  Return x;\nEnd;\n",
    "Macro Run(a, b)\n  If (a)\n    Return 1;\n  Else\n    Var value = a + b;\n" +
        "    x = (value) * 2;\n  End;\n  Return x;\nEnd;\n"
);

check(
    "после END без точки с запятой объявление встаёт за END",
    "extractVariable",
    "Macro Run(a, b)\n  If (a)\n    Return 1;\n  End\n  x = ([a + b]) * 2;\n" +
        "  Return x;\nEnd;\n",
    "Macro Run(a, b)\n  If (a)\n    Return 1;\n  End\n  Var value = a + b;\n" +
        "  x = (value) * 2;\n  Return x;\nEnd;\n"
);

check(
    "ELSE и оператор в одной строке: объявление ставить некуда",
    "extractVariable",
    "Macro Run(a, b)\n  If (a)\n    x = 1;\n  Else x = ([a + b]) * 2;\n  End;\n" +
        "  Return x;\nEnd;\n",
    null
);

check(
    "выражение выносится в переменную",
    "extractVariable",
    "Macro Run(a, b)\n  total = ([a + b]) * 2;\n  Log(total);\nEnd;\n",
    "Macro Run(a, b)\n  Var value = a + b;\n  total = (value) * 2;\n  Log(total);\nEnd;\n"
);

check(
    "вызов выносится вместе со скобками",
    "extractVariable",
    "Macro Run(a)\n  total = [Calc(a)] + 1;\n  Log(total);\nEnd;\n",
    "Macro Run(a)\n  Var value = Calc(a);\n  total = value + 1;\n  Log(total);\nEnd;\n"
);

check(
    "занятое имя обходится",
    "extractVariable",
    "Macro Run(a, b)\n  Var value = 1;\n  total = [a + b];\n  Log(total);\nEnd;\n",
    "Macro Run(a, b)\n  Var value = 1;\n  Var value2 = a + b;\n  total = value2;\n  Log(total);\nEnd;\n"
);

check(
    "одно имя выносить незачем",
    "extractVariable",
    "Macro Run(a)\n  total = [a];\n  Log(total);\nEnd;\n",
    null
);

check(
    "передача по ссылке — не значение",
    "extractVariable",
    "Macro Run(a)\n  Fill([@a]);\n  Log(a);\nEnd;\n",
    null
);

check(
    "оператор не со своей строки",
    "extractVariable",
    "Macro Run(a, b)\n  if (a > 0) total = [a + b];\n  Log(1);\nEnd;\n",
    null,
    undefined
);

check(
    "выделение разрезает токен",
    "extractVariable",
    "Macro Run(a, b)\n  total = [a + b] + c;\n  Log(total);\nEnd;\n".replace(
        "[a + b]",
        "a [+ b]"
    ),
    null
);

check(
    "регистр ключевого слова берётся из настроек",
    "extractVariable",
    "Macro Run(a, b)\n  total = ([a + b]) * 2;\n  Log(total);\nEnd;\n",
    "Macro Run(a, b)\n  VAR value = a + b;\n  total = (value) * 2;\n  Log(total);\nEnd;\n",
    { keywordCase: "upper" }
);

check(
    "CRLF сохраняется",
    "extractVariable",
    "Macro Run(a, b)\r\n  total = ([a + b]) * 2;\r\n  Log(total);\r\nEnd;\r\n",
    "Macro Run(a, b)\r\n  Var value = a + b;\r\n  total = (value) * 2;\r\n  Log(total);\r\nEnd;\r\n"
);

/* ── Inline Variable ────────────────────────────────────────────────────── */

check(
    "значение подставляется в скобках",
    "inlineVariable",
    "Macro Run(a)\n  Var [sum] = a + 1;\n  Log(sum * 2);\nEnd;\n",
    "Macro Run(a)\n  Log((a + 1) * 2);\nEnd;\n"
);

check(
    "второй аргумент метода по ссылке не подставляется",
    "inlineVariable",
    "Class Doc()\n  Macro Execute(p, z:@Integer)\n    z = 7;\n  End;\nEnd;\n" +
        "Macro T(a)\n  Var d = Doc();\n  Var [x] = 10;\n  d.Execute(a, x);\n" +
        "  Return a;\nEnd;\n",
    null
);

for (const method of ["Execute", "Value", "AddItem"]) {
    const text = (before, value) =>
        `Macro T(a)\n  Class Doc()\n    Macro ${method}(z:@Integer)\n` +
        "      z = 7;\n      Return z;\n    End;\n  End;\n" +
        `  Var d = Doc();\n${before}  d.${method}(${value});\n  Return a;\nEnd;\n`;

    check(
        `параметр по ссылке у метода ${method} класса внутри процедуры`,
        "inlineVariable", text("  Var [x] = a;\n", "x"), null
    );
}

check(
    "соседний аргумент меняет переменную до чтения",
    "inlineVariable",
    "Macro Change(p:@Integer)\n  p = 7;\n  Return 4;\nEnd;\nMacro Look(p, q)\n  Return p * 10 + q;\nEnd;\n" +
        "Macro T(a)\n  Var [x] = a;\n  Return Look(x, Change(a));\nEnd;\n",
    null
);

check(
    "соседний аргумент без вызова подстановке не мешает",
    "inlineVariable",
    "Macro Look(p, q)\n  Return p * 10 + q;\nEnd;\nMacro T(a)\n  Var [x] = a;\n  Return Look(x, a + 1);\nEnd;\n",
    "Macro Look(p, q)\n  Return p * 10 + q;\nEnd;\nMacro T(a)\n  Return Look(a, a + 1);\nEnd;\n"
);

for (const name of ["Trim", "Abs", "ExecSql", "Message"]) {
    check(
        `свой метод ${name} без точки — не встроенная функция`,
        "inlineVariable",
        `Class Tdoc()\n  Macro ${name}(x:@Integer)\n    x = 7;\n    Return x;\n  End;\n` +
            `  Macro T(a)\n    Var [saved] = a;\n    ${name}(saved);\n    Return a;\n  End;\nEnd;\n`,
        null
    );
}

check(
    "действие работает и от места чтения",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = a + 1;\n  Log([sum] * 2);\nEnd;\n",
    "Macro Run(a)\n  Log((a + 1) * 2);\nEnd;\n"
);

check(
    "член объекта с новой строки не подставляется",
    "inlineVariable",
    "Macro Run(obj)\n  Var [saved] = 10;\n  return saved + obj.\n    saved;\nEnd;\n",
    "Macro Run(obj)\n  return 10 + obj.\n    saved;\nEnd;\n"
);

check(
    "два чтения простого значения",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = a + 1;\n  Log([sum] + sum);\nEnd;\n",
    "Macro Run(a)\n  Log((a + 1) + (a + 1));\nEnd;\n"
);

check(
    "два чтения значения с вызовом — побочное действие повторилось бы",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = Calc(a);\n  Log([sum] + sum);\nEnd;\n",
    null
);

check(
    "переприсваивание делает подстановку неверной",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = a + 1;\n  sum = 2;\n  Log([sum]);\nEnd;\n",
    null
);

check(
    "передача по ссылке пишет в переменную мимо нас",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = a + 1;\n  Fill(@sum);\n  Log([sum]);\nEnd;\n",
    null
);

check(
    "два объявления одного имени",
    "inlineVariable",
    "Macro Run(a)\n  Var sum = a + 1;\n  if (a > 0)\n    Var sum = 2;\n  end;\n  Log([sum]);\nEnd;\n",
    null
);

check(
    "объявление без значения подставлять нечем",
    "inlineVariable",
    "Macro Run(a)\n  Var sum;\n  Log([sum]);\nEnd;\n",
    null
);

/* Значение обязано остаться тем же: иначе подстановка меняет расчёт. */

for (const [name, body] of [
    ["переменную из значения изменили", "  Var [saved] = a;\n  a = 0;\n  return saved + 1;\n"],
    ["переменную передали по ссылке", "  Var [saved] = a;\n  Fill(@a);\n  return saved + 1;\n"],
    ["переменную прочитали с экрана", "  Var [saved] = a;\n  GetInt(a, \"Сумма\");\n  return saved + 1;\n"],
    ["переменная — счётчик цикла", "  Var [saved] = a;\n  for (a, 1, 3)\n    Log(saved + 1);\n  end;\n"],
    ["изменение ниже чтения, но в цикле", "  Var [saved] = a;\n  while (b)\n    Log(saved + 1);\n    a = a + 1;\n  end;\n"],
    ["чтение вне блока, где переменная объявлена", "  if (b)\n    Var [saved] = a;\n  end;\n  return saved + 1;\n"],
    ["чтение в другой ветке", "  if (b)\n    Var [saved] = a;\n  else\n    Log(saved + 1);\n  end;\n"],
    ["вызов мог изменить общую переменную", "  Var [saved] = common;\n  Reset();\n  return saved + 1;\n"],
    ["вызов переехал бы через другой оператор", "  Var [saved] = Calc(a);\n  Reset();\n  return saved + 1;\n"],
    ["вызов переехал бы за другой вызов", "  Var [saved] = Calc(a);\n  Log(Reset(), saved + 1);\n"],
    ["вызов повторялся бы в цикле", "  Var [saved] = Calc(a);\n  while (saved > b)\n    b = b + 1;\n  end;\n"],
    ["вызов выполнялся бы не всегда", "  Var [saved] = Calc(a);\n  if (b and saved)\n    Log(1);\n  end;\n"],
    ["список переменных", "  Var [saved] = a, other;\n  Log(saved + 1);\n"]
]) {
    check(
        "подстановка не предлагается: " + name,
        "inlineVariable",
        "Var common = 1;\nMacro Run(a, b)\n" + body + "End;\n",
        null
    );
}

check(
    "вызов подставляется в следующий оператор",
    "inlineVariable",
    "Macro Run(a)\n  Var [sum] = Calc(a);\n  Log(sum, 1);\nEnd;\n",
    "Macro Run(a)\n  Log(Calc(a), 1);\nEnd;\n"
);

check(
    "местное значение переживает чужие вызовы и цикл",
    "inlineVariable",
    "Macro Run(a, b)\n  Var [sum] = a + 1;\n  Reset(b);\n" +
        "  while (b)\n    Message(sum);\n    b = b - 1;\n  end;\nEnd;\n",
    "Macro Run(a, b)\n  Reset(b);\n" +
        "  while (b)\n    Message((a + 1));\n    b = b - 1;\n  end;\nEnd;\n"
);

/* Процедура меняет переданную переменную, вызов бывает и без скобок. */
for (const [name, head, body, expected] of [
    ["SetParm меняет переменную", "Macro Fill(p)\n  SetParm(0, 7);\nEnd;\n",
        "  Var [x] = 1;\n  Fill(x);\n  Return x;\n", null],
    ["параметр по ссылке", "Macro Fill(p:@Integer)\n  p = 7;\nEnd;\n",
        "  Var [x] = 1;\n  Fill(x);\n  Return x;\n", null],
    ["неизвестная процедура", "",
        "  Var [x] = 1;\n  Alien(x);\n  Return x;\n", null],
    ["последнее чтение, но изменится другая переменная",
        "Macro Fill(p)\n  SetParm(0, 7);\nEnd;\n",
        "  Var [x] = b;\n  Fill(x);\n  Return b;\n", null],
    ["неизвестная процедура и чужая переменная", "",
        "  Var [x] = b;\n  Alien(x);\n  Return b;\n", null],
    ["последнее чтение, меняет наверняка",
        "Macro Fill(p:@Integer)\n  p = 7;\nEnd;\n",
        "  Var [x] = 1;\n  Fill(x);\n", null],
    ["последнее чтение, значение не переменная", "",
        "  Var [x] = \"id = \" + b;\n  Alien(x);\n",
        "  Alien((\"id = \" + b));\n"],
    ["деление через вызов", "",
        "  Var [x] = 100 / b;\n  Alien();\n  Return x;\n", null],
    ["деление через выход", "",
        "  Var [x] = 100 / b;\n  If (b)\n    Return 1;\n  End;\n  Return x;\n",
        null],
    ["деление за and", "",
        "  Var [x] = 100 / b;\n  Return b and x;\n", null],
    ["деление через запись", "",
        "  Var [x] = 100 / b;\n  common = 5;\n  Return x;\n", null],
    ["деление в соседний оператор", "",
        "  Var [x] = 100 / b;\n  Return x + 1;\n",
        "  Return (100 / b) + 1;\n"],
    ["деление на число не падает", "",
        "  Var [x] = b / 100;\n  Alien();\n  Return x;\n",
        "  Alien();\n  Return (b / 100);\n"],
    ["вызов встал бы за деление", "",
        "  Var [x] = Alien(1);\n  Return 1 / b + x;\n", null],
    ["процедура только читает", "Macro Look(p)\n  Message(p);\nEnd;\n",
        "  Var [x] = 1;\n  Look(x);\n  Return x;\n",
        "  Look(1);\n  Return 1;\n"],
    ["вызов без скобок дважды", "Macro Create\n  Return 1;\nEnd;\n",
        "  Var [x] = Create;\n  Return x + x;\n", null],
    ["вызов без скобок один раз", "Macro Create\n  Return 1;\nEnd;\n",
        "  Var [x] = Create;\n  Return x;\n", "  Return Create;\n"],
    ["индекс посчитают после значения: вызов", "Var common;\n",
        "  Var [x] = Alien(1);\n  b‹x› = common;\n", null],
    ["индекс посчитают после значения: переменная", "",
        "  Var [x] = b;\n  b‹x› = Alien(@b);\n", null],
    ["индекс от значения не зависит", "",
        "  Var [x] = b + 1;\n  b‹x› = Alien(2);\n",
        "  b[(b + 1)] = Alien(2);\n"],
    ["вызов без скобок меняет общую", "Var common;\nMacro Reset\n" +
        "  common = 2;\nEnd;\n",
    "  Var [x] = common, y;\n  y = Reset;\n  Return x;\n", null]
]) {
    check(
        "подстановка: " + name,
        "inlineVariable",
        head + "Macro Run(b)\n" + body + "End;\n",
        expected && head + "Macro Run(b)\n" + expected + "End;\n"
    );
}

/* Выражение переезжает вперёд оператора: не всегда это то же самое. */
for (const [name, body, expected] of [
    ["нужна переменная того же объявления",
        "  Var tmp = 1, other = [tmp + b];\n", null],
    ["соседи по объявлению не нужны", "  Var tmp = 1, other = ([b + 1]) * 2;\n",
        "  Var value = b + 1;\n  Var tmp = 1, other = (value) * 2;\n"],
    ["раньше стоит чужой вызов", "  b = Alien(1) + [common * 2];\n", null],
    ["раньше стоит читающий вызов", "  b = Abs(1) + [common * 2];\n",
        "  Var value = common * 2;\n  b = Abs(1) + value;\n"],
    ["вызовы слева от присваивания",
        "  b.Cells(1, 2).Value = [Alien(1)] + 1;\n",
        "  Var value = Alien(1);\n  b.Cells(1, 2).Value = value + 1;\n"],
    ["вызов в индексе слева и вызов справа",
        "  b‹Alien(1)› = [Alien(2)] + 1;\n",
        "  Var value = Alien(2);\n  b[Alien(1)] = value + 1;\n"],
    ["вызов в аргументе слева и вызов справа",
        "  b.Cells(Alien(1), 2).Value = [Alien(2)] + 1;\n", null],
    ["вызов справа меняет индекс слева",
        "  b‹common› = [Alien(2)] + 1;\n",
        "  Var value = Alien(2);\n  b[common] = value + 1;\n"],
    /* RSL считает сначала значение справа, потом индекс слева. */
    ["индекс обогнал бы вызов справа",
        "  b‹[1 / b] + 1› = Alien(1);\n", null],
    ["индекс обогнал бы вызов, который его меняет",
        "  b‹([common + 1]) * 2› = Alien(1);\n", null],
    ["индекс от значения не зависит",
        "  b‹([b + 1]) * 2› = Alien(1);\n",
        "  Var value = b + 1;\n  b[(value) * 2] = Alien(1);\n"],
    ["and в значении на индекс не влияет",
        "  b‹([b + 1]) * 2› = b and 1;\n",
        "  Var value = b + 1;\n  b[(value) * 2] = b and 1;\n"],
    ["индекс слева местный", "  b‹b› = [Alien(2)] + 1;\n",
        "  Var value = Alien(2);\n  b[b] = value + 1;\n"],
    ["вызов слева, а справа только чтение",
        "  b‹Alien(1)› = ([b + 1]) * 2;\n",
        "  Var value = b + 1;\n  b[Alien(1)] = (value) * 2;\n"],
    ["вызов ради действия", "  [Print(a)];\n", null],
    ["вызов ради действия в скобках", "  ([Print(a)]);\n", null],
    ["часть вызова ради действия", "  Print([a + 1]);\n",
        "  Var value = a + 1;\n  Print(value);\n"],
    ["внутри With", "  With (b)\n    x = [Field + 1] * 2;\n  End;\n", null],
    ["объект With", "  With (Get([a + 1]))\n    x = 1;\n  End;\n", null],
    ["метод чужого объекта", "  b.Find(1).Add([String(common)] + \"\");\n",
        "  Var value = String(common);\n  b.Find(1).Add(value + \"\");\n"],
    ["кусок чужого произведения", "  b = 2 * [3 + 4];\n", null],
    ["кусок чужой суммы", "  b = [2 + 3] * 4;\n", null],
    ["кусок цепочки вычитаний", "  b = 10 - [3 - 2];\n", null],
    ["начало цепочки вычитаний", "  b = [10 - 3] - 2;\n",
        "  Var value = 10 - 3;\n  b = value - 2;\n"],
    ["скобки вызова", "  b = Alien[(b + 1)];\n", null],
    ["место, куда присваивают", "  [b.Items(1)] = 2;\n", null],
    ["формат вывода", "  b = String([b:10:2]);\n", null],
    ["вызов меняет прочитанное раньше", "  b = common + [Alien(1)];\n", null],
    ["поле, в которое запишет вызов", "  Alien([b.Field]);\n", null],
    ["переменная в скобках", "  Alien([(common)]);\n", null],
    ["скобки вплотную к RETURN", "  Return[(b + 1)];\n",
        "  Var value = (b + 1);\n  Return value;\n"],
    ["скобки вплотную к NOT и AND", "  Return not[(b == 1)]and b;\n",
        "  Var value = (b == 1);\n  Return not value and b;\n"],
    ["имя уже встречается без объявления", "  value = 3;\n  b = value + [b * 2];\n",
        "  value = 3;\n  Var value2 = b * 2;\n  b = value + value2;\n"],
    ["член объекта имени не занимает", "  b = b.Value + [b * 2];\n",
        "  Var value = b * 2;\n  b = b.Value + value;\n"],
    ["деление обогнало бы вызов", "  b = Alien(1) + [100 / b];\n", null],
    ["вызов обогнал бы деление", "  b = 100 / b + [Alien(1)];\n", null],
    ["вызов за and", "  b = b != 0 and [Mod(1, b)] > 1;\n", null],
    ["деление за and", "  b = b != 0 and [1 / b] > 1;\n", null]
]) {
    check(
        "вынос: " + name,
        "extractVariable",
        "Var common = 1;\nMacro Run(b)\n" + body + "End;\n",
        expected && "Var common = 1;\nMacro Run(b)\n" + expected + "End;\n"
    );
}

/* Внутри With имя бывает членом объекта: через его границу не переносят. */
for (const [name, refactor, body, expected] of [
    ["процедура из With", "extractMacro",
        "  With (b)\n[    Old = 1;\n    Print(Old);]\n  End;\n", null],
    ["процедура из блока внутри With", "extractMacro",
        "  With (b)\n    If (Old)\n[      Old = 1;]\n    End;\n  End;\n", null],
    ["With целиком", "extractMacro",
        "[  With (b)\n    Old = 1;\n  End;]\n",
        "  Extracted(b);\nEnd;\n\nPrivate Macro Extracted(b)\n" +
            "  With (b)\n    Old = 1;\n  End;\n"],
    ["подстановка внутрь With", "inlineVariable",
        "  Var [x] = b;\n  With (Doc())\n    Print(x);\n  End;\n", null],
    ["подстановка числа внутрь With", "inlineVariable",
        "  Var [x] = 5;\n  With (Doc())\n    Print(x);\n  End;\n",
        "  With (Doc())\n    Print(5);\n  End;\n"],
    ["подстановка внутри одного With", "inlineVariable",
        "  With (b)\n    Var [x] = b;\n    Print(x);\n  End;\n",
        "  With (b)\n    Print(b);\n  End;\n"]
]) {
    check(
        "With: " + name, refactor, "Macro Run(b)\n" + body + "End;\n",
        expected && "Macro Run(b)\n" + expected + "End;\n"
    );
}

for (const [name, head, tail] of [
    ["поле класса", "Class Doc()\n  Var value = 12;\n", "End;\n"],
    ["переменная внешней процедуры", "Macro Outer()\n  Var value = 12;\n",
        "  Return Run(1);\nEnd;\n"],
    ["переменная из Import", "Import tools;\n", ""]
]) {
    check(
        "вынос: имя занято — " + name,
        "extractVariable",
        head + "Macro Run(b)\n  Return value + [b * 2];\nEnd;\n" + tail,
        head + "Macro Run(b)\n  Var value2 = b * 2;\n" +
            "  Return value + value2;\nEnd;\n" + tail,
        { library: { "file:///d:/ref/tools.mac": "Var value = 5;\n" } }
    );
}

test("правка, от которой слова срастаются, не отдаётся", () => {
    const source = "Macro Run(b)\n  Return(b + 1);\nEnd;\n";
    const index = new WorkspaceIndex();
    const module = index.updateOpenModule(MAIN, source, 1);
    const place = { line: 1, character: 8 };
    const edited = (newText, length) => {
        const registry = createRslRefactorRegistry([{
            id: "test", kind: "refactor",
            applies: () => [{ title: "замена" }],
            resolve: () => ({ changes: { [MAIN]: [{
                range: {
                    start: place,
                    end: { line: 1, character: place.character + length }
                },
                newText
            }] } })
        }]);
        const [action] = registry.build({
            module, index, start: 0, end: 0, options: {},
            isCancelled: () => false
        });

        return registry.resolve(action, () => module, index, {}).edit;
    };

    assert.strictEqual(edited("value", 7), undefined, "Returnvalue");
    assert.strictEqual(edited("((b + ", 5), undefined, "ошибка разбора");
    assert.ok(edited(" value", 7), "верная правка проходит");
});

test("проверка правки: новая ошибка не прячется за исправленной", () => {
    /* Недостающий операнд появился, зато пропал END. */
    const source = "Macro Run(b)\n  b = b + ;\nEnd;\n";
    const module = new WorkspaceIndex().updateOpenModule(MAIN, source, 1);
    const line = (from, to) => ({
        start: { line: from, character: 0 }, end: { line: to, character: 0 }
    });
    const keeps = (range, newText) =>
        keepsRslSyntax(module, { changes: { [MAIN]: [{ range, newText }] } });

    assert.strictEqual(module.syntax.diagnostics.length, 1);
    assert.ok(keeps(line(1, 2), "  b = b + 1;\n"), "ошибка исправлена");
    assert.ok(!keeps(line(1, 3), "  b = b + 1;\n"), "вместо неё другая");
});

test("проверка правки не зависит от числа подстановок", () => {
    const source = "Macro Run(b)\n" + "  b = b + 1;\n".repeat(4000) + "End;\n";
    const module = new WorkspaceIndex().updateOpenModule(MAIN, source, 1);
    const editsOf = count => ({ changes: { [MAIN]: Array.from(
        { length: count }, (_item, at) => ({
            range: {
                start: { line: at + 1, character: 6 },
                end: { line: at + 1, character: 7 }
            },
            newText: "(b * 2)"
        })
    ) } });
    const edits = new Map([1, 2000].map(count => [count, editsOf(count)]));

    assert.ok(keepsRslSyntax(module, edits.get(2000)));

    const check = count => () => keepsRslSyntax(module, edits.get(count));

    /* Полный перебор токенов на каждую правку давал здесь ×20. */
    assertRatio(assert, check(1), check(2000), 6, "2000 подстановок");
});

/* ── Extract Macro ──────────────────────────────────────────────────────── */

check(
    "ссылочный параметр и читаемая глобальная могут быть одной переменной",
    "extractMacro",
    "Var common = 2;\nMacro Change(a:@Integer)\n[  a = 7;\n  a = a + common;]\n  Return a;\nEnd;\n",
    null
);

check(
    "ошибка после записи: значение не дошло бы до ONERROR",
    "extractMacro",
    "Macro Change(b)\n  Var a = 1;\n[  a = 7;\n  a = a / b;]\n  Return a;\n  OnError\n  Return a;\nEnd;\n",
    null
);

check(
    "переменная с типом, читаемая после записи, не выносится",
    "extractMacro",
    "Macro T(a)\n  Var x:Integer;\n[  x = a / 2;\n  x = x * 2;]\n  Return x;\nEnd;\n",
    null
);

check(
    "счётчик FOR возвращается",
    "extractMacro",
    "Macro T()\n  Var i = 1;\n[  For (i, 1, 5)\n    Message(i);\n  End;]\n  Return i;\nEnd;\n",
    "Macro T()\n  Var i = 1;\n  i = Extracted(i);\n  Return i;\nEnd;\n" +
    "\nPrivate Macro Extracted(i)\n  For (i, 1, 5)\n    Message(i);\n  End;\n  return i;\nEnd;\n"
);

check(
    "продолжение строки после \\ сохраняет свои пробелы",
    "extractMacro",
    "Macro T(a)\n  Var s;\n    [If (a)\n      s = \"before\\\n      after\";\n    End;]\n  Return s;\nEnd;\n",
    "Macro T(a)\n  Var s;\n    s = Extracted(a, s);\n  Return s;\nEnd;\n" +
    "\nPrivate Macro Extracted(a, s)\n  If (a)\n    s = \"before\\\n      after\";\n  End;\n  return s;\nEnd;\n"
);

check(
    "END метода и END класса на одной строке: процедура остаётся в классе",
    "extractMacro",
    "Class (Base) Child()\n  Macro Own(a)\n[    a = a + 1;]\n    Return a;\n  End; End;\n",
    "Class (Base) Child()\n  Macro Own(a)\n    a = Extracted(a);\n    Return a;\n  End;\n" +
    "  Macro Extracted(a)\n    a = a + 1;\n    return a;\n  End;\n End;\n"
);

check(
    "переопределение сохраняет тип результата",
    "generateOverride",
    "Class Base()\n  Macro Foo(z:Integer):Integer\n  End;\nEnd;\nClass (Base) Child()\n  Macro Own()\n    [Return 1];\n  End;\nEnd;\n",
    "Class Base()\n  Macro Foo(z:Integer):Integer\n  End;\nEnd;\nClass (Base) Child()\n  Macro Own()\n    Return 1;\n  End;\n" +
        "\n  Macro Foo(z:Integer):Integer\n    \n  End;\nEnd;\n"
);

for (const [name, header, expected = header] of [
    ["в несколько строк", "(a,\n    b:Integer): Integer"],
    ["с комментарием", "(a) /* ) итог */ : Integer", "(a): Integer"],
    ["со скобкой в комментарии", "(a, /* ) */ b) : Integer"]
]) {
    check(
        "переопределение сохраняет тип результата: " + name,
        "generateOverride",
        `Class Base()\n  Macro Foo${header}\n  End;\nEnd;\n` +
            "Class (Base) Child()\n  Macro Own()\n    [Return 1];\n  End;\nEnd;\n",
        `Class Base()\n  Macro Foo${header}\n  End;\nEnd;\n` +
            "Class (Base) Child()\n  Macro Own()\n    Return 1;\n  End;\n\n" +
            `  Macro Foo${expected.replace(") :", "):")}\n    \n  End;\nEnd;\n`
    );
}

const PAY = "Class Base()\n  Macro Pay(x)\n  End;\nEnd;\n";

for (const [name, before, after] of [
    [
        "в пустом классе",
        "Class (Base) Chi[l]d()\nEnd;\n",
        "Class (Base) Child()\n  Macro Pay(x)\n    \n  End;\nEnd;\n"
    ],
    [
        "в пустом классе на одной строке",
        "Class (Base) Chi[l]d() End;\n",
        "Class (Base) Child() \n  Macro Pay(x)\n    \n  End;\nEnd;\n"
    ],
    [
        "в классе из одних полей",
        "Class (Base) Child()\n  Var [a], b;\n  a = 1;\nEnd;\n",
        "Class (Base) Child()\n  Var a, b;\n  a = 1;\n\n" +
            "  Macro Pay(x)\n    \n  End;\nEnd;\n"
    ]
]) {
    check("переопределение " + name, "generateOverride",
        PAY + before, PAY + after);
}

check(
    "база — ближайший класс с этим именем, а не первый по тексту",
    "generateOverride",
    "Class Other()\n  Class Base()\n    Macro Wrong()\n    End;\n  End;\nEnd;\n" +
        "Class Outer()\n  " + PAY.trimEnd().replace(/\n/gu, "\n  ") +
        "\n  Class (Base) Chi[l]d()\n  End;\nEnd;\n",
    "Class Other()\n  Class Base()\n    Macro Wrong()\n    End;\n  End;\nEnd;\n" +
        "Class Outer()\n  " + PAY.trimEnd().replace(/\n/gu, "\n  ") +
        "\n  Class (Base) Child()\n    Macro Pay(x)\n      \n    End;\n" +
        "  End;\nEnd;\n"
);

/* Свойства вызова — у того объявления, которое вызвано. */
for (const [name, tools, main] of [
    [
        "одноимённый метод постороннего класса не закрывает процедуру",
        "Macro Change(z:@Integer)\n  z = 7;\nEnd;\n",
        "Class Other()\n  Macro Change(z)\n    Return z;\n  End;\nEnd;\n" +
            "Macro T(a)\n  Var sa[]ved = a;\n  Change(saved);\n  Return a;\nEnd;\n"
    ],
    [
        "унаследованный Trim — не встроенный",
        "Class Base()\n  Macro Trim(z:@Integer)\n    z = 7;\n  End;\nEnd;\n",
        "Class (Base) Doc()\n  Macro T(a)\n    Var sa[]ved = a;\n" +
            "    Trim(saved);\n    Return a;\n  End;\nEnd;\n"
    ],
    [
        "процедура файла не закрывает метод подключённого класса",
        "Class Doc()\n  Macro Execute(p, z:@Integer)\n    z = 7;\n  End;\nEnd;\n",
        "Macro Execute(p)\n  Return p;\nEnd;\n" +
            "Macro T(a, d)\n  Var sa[]ved = 10;\n  d.Execute(a, saved);\n" +
            "  Return a;\nEnd;\n"
    ],
    ...["d.ChangeIt()", "d.ChangeIt", "d.ChangeIt() + 1"].map(call => [
        "метод рядом меняет переменную файла: " + call,
        "Var common = 2;\nClass Doc()\n  Macro ChangeIt()\n    common = 7;\n" +
            "    Return 4;\n  End;\nEnd;\n",
        "Macro Look(p, q)\n  Return p * 10 + q;\nEnd;\n" +
            "Macro T(d)\n  Var sa[]ved = common;\n" +
            `  Return Look(saved, ${call});\nEnd;\n`
    ])
]) {
    check("подстановка: " + name, "inlineVariable",
        "Import tools;\n" + main, null,
        { library: { "file:///d:/ref/tools.mac": tools } });
}

check(
    "поле наследника занимает имя метода",
    "generateOverride",
    "Class Base()\n  Macro Foo()\n  End;\nEnd;\nClass (Base) Child()\n  Var Foo = 1;\n  Macro Own()\n    [Return 1];\n  End;\nEnd;\n",
    null
);

check(
    "вложенный наследник получает переопределение своей базы",
    "generateOverride",
    "Class Base()\n  Macro Foo()\n  End;\nEnd;\nClass Outer()\n  Macro Baz()\n  End;\n  Class (Base) Inner()\n" +
        "    Macro Own()\n      [Return 1];\n    End;\n  End;\nEnd;\n",
    "Class Base()\n  Macro Foo()\n  End;\nEnd;\nClass Outer()\n  Macro Baz()\n  End;\n  Class (Base) Inner()\n" +
        "    Macro Own()\n      Return 1;\n    End;\n\n    Macro Foo()\n      \n    End;\n  End;\nEnd;\n"
);

check(
    "во вложенном классе не предлагается метод базы внешнего",
    "generateOverride",
    "Class Base()\n  Macro Foo()\n  End;\nEnd;\nClass (Base) Outer()\n  Class Inner()\n    Macro Own()\n" +
        "      [Return 1];\n    End;\n  End;\nEnd;\n",
    null
);

check(
    "переопределение встаёт до END класса на той же строке",
    "generateOverride",
    "Class Base()\n  Macro Pay(x)\n  End;\nEnd;\nClass (Base) Child()\n  Macro Own(a)\n    Return [a];\n  End; End;\n",
    "Class Base()\n  Macro Pay(x)\n  End;\nEnd;\nClass (Base) Child()\n  Macro Own(a)\n    Return a;\n  End;\n" +
    "  Macro Pay(x)\n    \n  End;\n End;\n"
);

check(
    "операторы выносятся в процедуру",
    "extractMacro",
    "Macro Run(a, b)\n  Var total = 0;\n[  total = a + b;\n  total = total * 2;]\n  Log(total);\nEnd;\n",
    "Macro Run(a, b)\n  Var total = 0;\n  total = Extracted(total, a, b);\n  Log(total);\nEnd;\n" +
    "\nPrivate Macro Extracted(total, a, b)\n  total = a + b;\n  total = total * 2;\n  return total;\nEnd;\n"
);

check(
    "переменная, читаемая дальше, возвращается",
    "extractMacro",
    "Macro Run(a)\n  Var total = 0;\n[  total = a + 1;]\n  Log(total);\nEnd;\n",
    "Macro Run(a)\n  Var total = 0;\n  total = Extracted(total, a);\n  Log(total);\nEnd;\n" +
    "\nPrivate Macro Extracted(total, a)\n  total = a + 1;\n  return total;\nEnd;\n"
);

check(
    "две переменные, читаемые дальше, вернуть нечем",
    "extractMacro",
    "Macro Run(a)\n  Var one = 0;\n  Var two = 0;\n[  one = a + 1;\n  two = a + 2;]\n  Log(one + two);\nEnd;\n",
    null
);

check(
    "объявление уровня модуля не переносится",
    "extractMacro",
    "Macro Run(a)\n  Var total = 0;\n[  private array names;]\n  Log(total);\nEnd;\n",
    null
);

check(
    "блок IF выносится целиком",
    "extractMacro",
    "Macro Run(a)\n  Var total = 0;\n[  if (a > 0)\n    Log(a);\n  end;]\n  Log(total);\nEnd;\n",
    "Macro Run(a)\n  Var total = 0;\n  Extracted(a);\n  Log(total);\nEnd;\n" +
    "\nPrivate Macro Extracted(a)\n  if (a > 0)\n    Log(a);\n  end;\nEnd;\n"
);

check(
    "разрезанный блок не выносится",
    "extractMacro",
    "Macro Run(a)\n  if (a > 0)\n[    Log(a);\n  end;]\n  Log(1);\nEnd;\n",
    null
);

check(
    "RETURN увёл бы управление из новой процедуры",
    "extractMacro",
    "Macro Run(a)\n[  if (a > 0)\n    return 1;\n  end;]\n  Log(a);\nEnd;\n",
    null
);

check(
    "объявление, читаемое после выделения, уехало бы вместе с ним",
    "extractMacro",
    "Macro Run(a)\n[  Var total = a + 1;]\n  Log(total);\nEnd;\n",
    null
);

check(
    "огрызок продолженного выражения не выносится",
    "extractMacro",
    "Macro Run(a, b)\n  Var total = 0;\n  total = a +\n[    b;]\n  Log(total);\nEnd;\n",
    null
);

check(
    "вторая переменная того же VAR тоже объявлена внутри",
    "extractMacro",
    "Macro Run(x)\n[  Var a = 1, b = 2;\n  MsgBox(a);]\n  return b;\nEnd;\n",
    null
);

check(
    "весь VAR нужен только внутри",
    "extractMacro",
    "Macro Run(x)\n[  Var a = Max(x, 1), b = 2;\n  MsgBox(a, b);]\n  return x;\nEnd;\n",
    "Macro Run(x)\n  Extracted(x);\n  return x;\nEnd;\n" +
    "\nPrivate Macro Extracted(x)\n  Var a = Max(x, 1), b = 2;\n  MsgBox(a, b);\nEnd;\n"
);

/* Что процедура делает с переданной переменной, видно не всегда. */
for (const [call, own, returned] of [
    ["Fill(a);", "Import helper;\n", true],
    ["Fill(a);", "Macro Fill(v)\n  SetParm(0, 5);\nEnd;\n", true],
    ["Fill(a);", "Macro Fill()\n  SetParm(0, 5);\nEnd;\n", true],
    ["Fill(1, a);", "Macro Fill(v)\n  SetParm(1, 5);\nEnd;\n", true],
    ["Fill(a, 1);", "Macro Fill(v, w)\n  SetParm(1, 5);\nEnd;\n", false],
    ["Fill(a);", "Macro Fill(v: @Integer)\n  v = 5;\nEnd;\n", true],
    ["Fill(a);", "Macro Fill(v)\n  Log(v);\nEnd;\n", false],
    ["obj.Fill(a);", "Var obj;\n", true],
    ["list.value(a);", "Var list;\n", false],
    ["Fill(a + 1);", "Import helper;\n", false],
    ["MsgBox(a);", "", false]
]) {
    check(
        `вызов ${call} ${returned ? "мог изменить" : "не меняет"} a: ` +
            (own.split("\n")[0] || "встроенный"),
        "extractMacro",
        `${own}Macro Run()\n  Var a = 1;\n[  ${call}]\n  return a;\nEnd;\n`,
        `${own}Macro Run()\n  Var a = 1;\n  ${returned ? "a = " : ""}` +
            "Extracted(a);\n  return a;\nEnd;\n" +
            `\nPrivate Macro Extracted(a)\n  ${call}\n` +
            `${returned ? "  return a;\n" : ""}End;\n`
    );
}

check(
    "изменённые вызовом две переменные не вернуть",
    "extractMacro",
    "Macro Run()\n  Var a, b;\n[  Fill(a, b);]\n  return a + b;\nEnd;\n",
    null
);

check(
    "значение нужно в начале следующего витка",
    "extractMacro",
    "Macro Run(a)\n  while (a)\n    Log(1);\n[    Fill(a);]\n  end;\nEnd;\n",
    "Macro Run(a)\n  while (a)\n    Log(1);\n    a = Extracted(a);\n  end;\nEnd;\n" +
    "\nPrivate Macro Extracted(a)\n  Fill(a);\n  return a;\nEnd;\n"
);

check(
    "ссылочный параметр виден вызывающему",
    "extractMacro",
    "Macro Run(a: @Integer)\n  Log(1);\n[  a = 5;]\nEnd;\n",
    "Macro Run(a: @Integer)\n  Log(1);\n  a = Extracted(a);\nEnd;\n" +
    "\nPrivate Macro Extracted(a)\n  a = 5;\n  return a;\nEnd;\n"
);

for (const line of ["GetParm(0, x);", "SetParm(0, 5);", "x = Parmcount();"]) {
    check(
        "параметры своей процедуры: " + line,
        "extractMacro",
        `Macro Run(x)\n  Log(1);\n[  ${line}]\n  Log(x);\nEnd;\n`,
        null
    );
}

check(
    "переменная без объявления, которую читают дальше",
    "extractMacro",
    "Macro Run(x)\n[  total = x + 1;]\n  Log(total);\nEnd;\n",
    null
);

check(
    "переменная файла видна и из новой процедуры",
    "extractMacro",
    "Var total;\nMacro Run(x)\n[  total = x + 1;]\n  Log(total);\nEnd;\n",
    "Var total;\nMacro Run(x)\n  Extracted(x);\n  Log(total);\nEnd;\n" +
    "\nPrivate Macro Extracted(x)\n  total = x + 1;\nEnd;\n"
);

check(
    "SetParm в вызванной процедуре меняет переданную переменную",
    "extractMacro",
    "Macro Fill(v)\n  SetParm(0, 5);\nEnd;\nMacro Run()\n  Var a = 1;\n[  Fill(a);]\n  Log(a);\nEnd;\n",
    "Macro Fill(v)\n  SetParm(0, 5);\nEnd;\nMacro Run()\n  Var a = 1;\n  a = Extracted(a);\n  Log(a);\nEnd;\n" +
    "\nPrivate Macro Extracted(a)\n  Fill(a);\n  return a;\nEnd;\n"
);

/* ── Generate Override ──────────────────────────────────────────────────── */

const BASE = [
    "Class Base",
    "  Macro Handle(document, options:@string)",
    "    return document;",
    "  End;",
    "  Macro Same(one)",
    "    return one;",
    "  End;",
    "End;",
    ""
].join("\n");

check(
    "заготовка переносит список параметров как есть",
    "generateOverride",
    BASE + "\nClass(Base) Child\n  Macro Same(one)\n[]    return one;\n  End;\nEnd;\n",
    BASE + "\nClass(Base) Child\n  Macro Same(one)\n    return one;\n  End;\n" +
    "\n  Macro Handle(document, options:@string)\n    \n  End;\nEnd;\n"
);

test("предлагается по одному действию на недостающий метод", () => {
    const result = apply(
        "generateOverride",
        "Class Base\n  Macro First(a)\n    return a;\n  End;\n  Macro Second(b)\n    return b;\n  End;\nEnd;\n" +
        "\nClass(Base) Child\n  Macro Own()\n[]    return 1;\n  End;\nEnd;\n"
    );

    assert.ok(result, "действия обязаны быть");
    assert.strictEqual(result.count, 2, "по одному на каждый метод базы");
});

check(
    "уже переопределённый метод не предлагается",
    "generateOverride",
    "Class Base\n  Macro Handle(a)\n    return a;\n  End;\nEnd;\n" +
    "\nClass(Base) Child\n  Macro Handle(a)\n[]    return a;\n  End;\nEnd;\n",
    null
);

check(
    "без базового класса предлагать нечего",
    "generateOverride",
    "Class Alone\n  Macro Own()\n[]    return 1;\n  End;\nEnd;\n",
    null
);

check(
    "неразрешённый базовый класс — молчание",
    "generateOverride",
    "Class(Unknown) Child\n  Macro Own()\n[]    return 1;\n  End;\nEnd;\n",
    null
);

check(
    "базовый класс из подключённого модуля",
    "generateOverride",
    "Import library;\n\nClass(Base) Child\n  Macro Own()\n[]    return 1;\n  End;\nEnd;\n",
    "Import library;\n\nClass(Base) Child\n  Macro Own()\n    return 1;\n  End;\n" +
    "\n  Macro Handle(document)\n    \n  End;\nEnd;\n",
    {
        library: {
            "file:///d:/ref/library.mac":
                "Class Base\n  Macro Handle(document)\n    return document;\n  End;\nEnd;\n"
        }
    }
);

/* ── Чей вызов и чья переменная ─────────────────────────────────────────── */

const WRITER = "(z:@Integer)\n  z = 7;\n  Return z;\nEnd;\n";
const TOOLS = {
    library: {
        "file:///d:/ref/tools.mac": "Macro Trim" + WRITER +
            "Macro ExecSqlSelect" + WRITER +
            "Class Doc()\nMacro Execute" + WRITER + "End;\n"
    }
};

for (const call of ["Trim", "ExecSqlSelect", "d.Execute"]) {
    check(
        "подстановка: у " + call + " из Import параметр по ссылке",
        "inlineVariable",
        `Import tools;\nMacro Run(a, d)\n  Var [x] = a;\n  ${call}(x);\n` +
            "  Return a;\nEnd;\n",
        null,
        TOOLS
    );
}

check(
    "вынос: CRsdCommand сразу выполняет запрос и раньше Int не встанет",
    "extractVariable",
    "Macro Run(a)\n  Return Int(a) + [CRsdCommand(\"delete from t\")];\nEnd;\n",
    null
);

check(
    "подстановка: встроенная Trim переменную не меняет",
    "inlineVariable",
    "Macro Run(a)\n  Var [x] = a;\n  Trim(x);\n  Return a;\nEnd;\n",
    "Macro Run(a)\n  Trim(a);\n  Return a;\nEnd;\n"
);

for (const [name, second, expected] of [
    ["по ссылке: Run(p, p) — одна переменная", "a:@Integer, b:@Integer", null],
    ["a — копия", "a, b:@Integer",
        "Macro Run(a, b:@Integer)\n  b = 7;\n  Return a;\nEnd;\n"]
]) {
    check(
        "подстановка: параметры " + name,
        "inlineVariable",
        `Macro Run(${second})\n  Var [x] = a;\n  b = 7;\n  Return x;\nEnd;\n`,
        expected
    );
}

for (const call of ["d.Execute()", "d.PostPayment()", "MsgBox(b)",
    "ExecSql(\"q\")"]) {
    check(
        `вынос: деление не обгоняет ${call}`,
        "extractVariable",
        `Macro Run(d, b)\n  Return ${call} + [100 / b];\nEnd;\n`,
        null
    );
    check(
        `вынос: ${call} не обгоняет деление`,
        "extractVariable",
        `Macro Run(d, b)\n  Return 100 / b + [${call}];\nEnd;\n`,
        null
    );
}

check(
    "вынос: Abs и деление переставить можно",
    "extractVariable",
    "Macro Run(b)\n  Return Abs(b) + [100 / b];\nEnd;\n",
    "Macro Run(b)\n  Var value = 100 / b;\n  Return Abs(b) + value;\nEnd;\n"
);

for (const [name, source] of [
    ["зовёт вложенную процедуру", "Macro Run(a)\n  Macro Inner(p)\n" +
        "    Return p;\n  End;\n  [a = Inner(1);]\n  Return a;\nEnd;\n"],
    ["меняет одну переменную под двумя именами",
        "Macro Run(a:@Integer, b:@Integer)\n  Var c;\n" +
        "  [b = 7;\n  c = a;]\n  Return c;\nEnd;\n"],
    ["в цикле читает две переменные с прошлого круга",
        "Macro Run(a, k)\n  While (k < 3)\n    [a = a + 1;\n" +
        "    k = k + a;]\n  End;\nEnd;\n"]
]) {
    check("вынос в процедуру: блок " + name, "extractMacro", source, null);
}

/* ── Общее ──────────────────────────────────────────────────────────────── */

test("один и тот же вход даёт один и тот же результат", () => {
    /*
     * Идемпотентности здесь и не должно быть: вынести выражение из уже
     * вынесенного — законное действие. Проверяется другое — что результат не
     * зависит от порядка обхода и повторный расчёт даёт то же самое.
     */
    const cases = [
        ["extractVariable", "Macro Run(a, b)\n  total = ([a + b]) * 2;\n  Log(total);\nEnd;\n"],
        ["extractMacro", "Macro Run(a, b)\n  Var total = 0;\n[  total = a + b;]\n  Log(total);\nEnd;\n"],
        ["inlineVariable", "Macro Run(a)\n  Var [sum] = a + 1;\n  Log(sum * 2);\nEnd;\n"]
    ];

    for (const [refactorId, marked] of cases) {
        const first = apply(refactorId, marked);
        const second = apply(refactorId, marked);

        assert.ok(first, refactorId + ": действие обязано сработать");
        assert.strictEqual(second.text, first.text, refactorId);
    }
});

test("действие не считает правку, пока его не выбрали", () => {
    const source = "Macro Run(a, b)\n  total = a + b * 2;\n  Log(total);\nEnd;\n";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    const module = index.updateOpenModule(MAIN, source, 1);
    const registry = createRslRefactorRegistry(Object.values(REFACTORS));
    const actions = registry.build({
        module,
        index,
        start: source.indexOf("a + b"),
        end: source.indexOf(";"),
        options: {},
        isCancelled: () => false
    });

    assert.ok(actions.length > 0, "хотя бы одно действие");
    assert.ok(
        actions.every(action => action.edit === undefined),
        "правка считается в codeAction/resolve"
    );
});

test("отменённый запрос действий не даёт", () => {
    const source = "Macro Run(a, b)\n  total = a + b * 2;\n  Log(total);\nEnd;\n";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN]);

    const module = index.updateOpenModule(MAIN, source, 1);
    const registry = createRslRefactorRegistry(Object.values(REFACTORS));

    assert.deepStrictEqual(
        registry.build({
            module,
            index,
            start: source.indexOf("a + b"),
            end: source.indexOf("a + b") + 5,
            options: {},
            isCancelled: () => true
        }),
        []
    );
});

for (const [name, value, use, expected] of [
    ["вызов по цепочке — без скобок", "fso.Open(\"a\" + b)", "[f].Read();",
        "fso.Open(\"a\" + b).Read();"],
    ["сумма — в скобках", "b + 1", "x = [f] * 2;", "x = (b + 1) * 2;"],
    ["AND — в скобках", "b and fso", "x = [f] or b;", "x = (b and fso) or b;"]
]) {
    check(
        "подстановка значения: " + name,
        "inlineVariable",
        `Macro Run(b, fso, x)\n  Var f = ${value};\n  ${use}\nEnd;\n`,
        `Macro Run(b, fso, x)\n  ${expected}\nEnd;\n`
    );
}

check(
    "подстановка убирает объявление вместе с лишней «;»",
    "inlineVariable",
    "Macro Run(x)\n  Var f = 1;;\n  x = [f];\nEnd;\n",
    "Macro Run(x)\n  x = 1;\nEnd;\n"
);
