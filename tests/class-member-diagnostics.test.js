"use strict";

/*
 * Проверка состава класса и правила пропущенной «;».
 *
 * Обе проверки легко сделать слишком громкими: у прикладных классов состав
 * известен из документации, а она неполна; «;» перед END не обязательна. Здесь
 * закреплено, где проверки говорят и где обязаны молчать.
 */

const assert = require("assert");
const { assertLinearGrowth } = require("./measure");
const { isFullTestRun } = require("./test-mode");

const { WorkspaceIndex } = require("../server/out/workspaceIndex");
const { buildRslDiagnostics } = require("../server/out/diagnostics");
const { RslScopeResolver } = require("../server/out/scopeResolver");
const { rslOwnClassLine } = require("../server/out/resolver/codePlaces");
const { lexRsl } = require("../server/out/parsing/lexer");
const {
    findRslMemberSetMember,
    getRslMemberSet,
    isProvenRslMemberSet,
    rslMemberSetCompletions
} = require("../server/out/analysis/memberSet");
const {
    chainOptions
} = require("../server/out/features/interactiveReferenceResolver");
const {
    getFastCompletionIndex
} = require("../server/out/analysis/fastCompletionIndex");
const {
    buildEnhancedRslCodeActions
} = require("../server/out/features/codeActions/enhancedCodeActions");
const { test } = require("./helpers/suite");

const MAIN = "file:///d:/members/main.mac";
const LIB = "file:///d:/members/lib.mac";
const LIB_SOURCE = [
    "Class TLibBase()",
    "  Var BaseField;",
    "End;",
    ""
].join("\n");

/** Диагностики файла; вторым файлом всегда идёт lib.mac. */
function diagnose(source, settings) {
    const index = new WorkspaceIndex();
    index.registerWorkspaceFiles([MAIN, LIB]);
    index.updateExternalModule(LIB, LIB_SOURCE, 1);
    const module = index.updateOpenModule(MAIN, source, 1);

    return {
        module,
        diagnostics: buildRslDiagnostics(module, index, settings)
    };
}

/**
 * Стенд набора членов в точке запроса.
 *
 * Опции строит общий chainOptions — тот же, каким пользуются подсказка,
 * Hover и переход. Свой набор опций проверял бы не то, что работает.
 */
function memberStand(source, offset) {
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, LIB]);
    index.updateExternalModule(LIB, LIB_SOURCE, 1);

    const module = index.updateOpenModule(MAIN, source, 1);
    const resolver = new RslScopeResolver(index);
    const fastIndex = getFastCompletionIndex({
        uri: MAIN,
        version: 1,
        createdAtMs: Date.now(),
        text: source,
        lex: lexRsl(source)
    });

    return {
        module,
        options: chainOptions({
            uri: MAIN,
            module,
            imports: module.imports,
            fastIndex,
            offset
        }, resolver)
    };
}

function codes(diagnostics, code) {
    return diagnostics
        .filter(item => item.code === code)
        .map(item => item.message);
}

const WITH_CLASS = [
    "Import lib;",
    "Class (TLibBase) TLocal()",
    "  Var Field: String;",
    "  Macro Open(alpha)",
    "    return alpha;",
    "  End;",
    "End;",
    "Macro Test()",
    "  Var thing: TLocal = TLocal();",
    "  Var a = thing.Field;",
    "  Var b = thing.BaseField;",
    "  Var c = thing.Open(1);",
    "  Var d = thing.Missing;",
    "  return a + b + c + d;",
    "End;",
    ""
].join("\n");

test("отсутствующий член полностью известного класса находится", () => {
    const found = codes(diagnose(WITH_CLASS).diagnostics, "unknown-member");

    assert.deepStrictEqual(found, ["У TLocal нет члена Missing"]);
});

test("член наследника и класс, который выясняет сам файл, — не ошибка", () => {
    const source = lines => [
        "Class TBase2()",
        "  Var Field;",
        "End;",
        "Class (TBase2) TAdd()",
        "  Var Owner;",
        "End;",
        "Macro Test()",
        "  Var r = TBase2();",
        ...lines,
        "End;",
        ""
    ].join("\n");
    const run = (...lines) =>
        codes(diagnose(source(lines)).diagnostics, "unknown-member");

    assert.deepStrictEqual(run("  return r.Owner;"), []);
    assert.deepStrictEqual(run("  return r.Ownr;"), ["У TBase2 нет члена Ownr"]);
    assert.deepStrictEqual(run(
        "  if (genClassName(r) == \"TOTHER\") return r.Remote; end;"
    ), []);
});

test("существующий, унаследованный и метод не считаются ошибкой", () => {
    const messages = codes(diagnose(WITH_CLASS).diagnostics, "unknown-member");

    for (const name of ["Field", "BaseField", "Open"]) {
        assert.ok(
            !messages.some(message => message.includes(name)),
            name + " у класса есть: " + messages.join("; ")
        );
    }
});

/*
 * Наследник и способ, которым получен тип получателя, — разные вопросы.
 *
 * Само существование наследника состав класса не меняет: у TBase он
 * известен целиком и тогда, когда рядом объявлен TChild. Меняет оно
 * другое — что лежит в переменной. Поэтому решает не набор членов, а
 * происхождение типа: у параметра `value: TBase` объект действительно
 * может оказаться наследником, а у результата `Make(): TBase` контрактом
 * служит объявленный возвращаемый тип — тот же, по которому работает
 * подсказка. Пока наследник обнулял полноту набора, второй случай молчал
 * вместе с первым и обычные опечатки не находились.
 */
const WITH_DERIVED = [
    "Class TBase",
    "  Var BaseValue;",
    "End;",
    "Class (TBase) TChild",
    "  Var ChildValue;",
    "End;",
    ""
].join(String.fromCharCode(10));

test("объявленный базовый тип: член наследника ошибкой не считается", () => {
    const found = codes(
        diagnose(WITH_DERIVED + [
            "Macro Test(value: TBase)",
            "  return value.ChildValue;",
            "End;",
            ""
        ].join(String.fromCharCode(10))).diagnostics,
        "unknown-member"
    );

    assert.deepStrictEqual(
        found,
        [],
        "в параметре базового типа может лежать наследник"
    );
});

test("тип из результата функции: опечатка в члене находится", () => {
    const found = codes(
        diagnose(WITH_DERIVED + [
            "Macro Make(): TBase",
            "  return TBase();",
            "End;",
            "Macro Test()",
            "  value = Make();",
            "  return value.Typpo;",
            "End;",
            ""
        ].join(String.fromCharCode(10))).diagnostics,
        "unknown-member"
    );

    assert.deepStrictEqual(found, ["У TBase нет члена Typpo"]);
});

/*
 * Приватный член базы виден наследнику: справка называет этот модификатор
 * protected. Признак дружбы считает общий обход иерархии, и спросить его
 * обязаны все трое — подсказка, поиск члена и проверка. Пока подсказка
 * строила список сама, она теряла ровно эти члены: список после точки и
 * ответ «есть ли такой член» расходились на одном и том же поле.
 */
test("приватное поле базы: подсказка, член и Problems отвечают одно", () => {
    const source = [
        "Class TBase",
        "  Private Var InternalValue;",
        "  Var OpenValue;",
        "End;",
        "Class (TBase) TChild",
        "  Macro GetSelf(): TChild",
        "    return this;",
        "  End;",
        "  Macro Test()",
        "    return GetSelf().InternalValue;",
        "  End;",
        "End;",
        ""
    ].join(String.fromCharCode(10));
    const inside = memberStand(source, source.indexOf("InternalValue;"));
    const set = getRslMemberSet("TChild", inside.options);

    assert.strictEqual(
        set.completeness,
        "complete",
        "наследник рядом с базой полноту состава не отменяет"
    );

    const names = rslMemberSetCompletions(set, inside.options)
        .map(item => String(item.label));

    assert.ok(
        names.includes("InternalValue"),
        "подсказка внутри наследника обязана видеть приватное поле базы: " +
            names.join(", ")
    );
    assert.ok(
        findRslMemberSetMember(set, "InternalValue", inside.options),
        "и поиск члена обязан отвечать так же"
    );
    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        [],
        "и Problems не должны считать это ошибкой"
    );

    /* Снаружи класса приватное поле по-прежнему закрыто. */
    const outer = [
        "Class TBase",
        "  Private Var InternalValue;",
        "  Var OpenValue;",
        "End;",
        "Macro Test()",
        "  Var a: TBase;",
        "  return a.InternalValue;",
        "End;",
        ""
    ].join(String.fromCharCode(10));
    const outside = memberStand(outer, outer.indexOf("a.InternalValue") + 2);
    const outsideSet = getRslMemberSet("TBase", outside.options);

    assert.deepStrictEqual(
        rslMemberSetCompletions(outsideSet, outside.options)
            .map(item => String(item.label)),
        ["OpenValue"]
    );
    assert.ok(
        !findRslMemberSetMember(outsideSet, "InternalValue", outside.options)
    );
    assert.deepStrictEqual(
        codes(diagnose(outer).diagnostics, "unknown-member"),
        ["У TBase нет члена InternalValue"]
    );
});

/*
 * Оба обращения в одном файле.
 *
 * Состав класса проход запоминает — иначе на каждое имя после точки шёл бы
 * заново весь обход иерархии. Но приватное поле базы видно внутри
 * наследника и не видно снаружи, поэтому запоминать один состав на имя
 * класса нельзя: первое встреченное обращение начинало отвечать за все
 * остальные, и ответ зависел от порядка строк в файле.
 *
 * Прежние проверки этого не ловили: внутреннее и наружное обращение стояли
 * в разных файлах, и запомненное между ними не переиспользовалось.
 */
test("приватное базы: место обращения решает, а не порядок в файле", () => {
    const inside = [
        "  Macro Inside()",
        "    Var a: TChild;",
        "    return a.Secret;",
        "  End;"
    ];
    const outside = [
        "Macro Outside()",
        "  Var b: TChild;",
        "  return b.Secret;",
        "End;"
    ];
    const base = ["Class TBase", "  Private Var Secret;", "End;"];
    const child = ["Class (TBase) TChild", ...inside, "End;"];

    /** Находки как «строка: сообщение»: важно, на какое обращение. */
    const found = source => diagnose(source).diagnostics
        .filter(item => item.code === "unknown-member")
        .map(item => (item.range.start.line + 1) + ": " + item.message);

    const insideFirst = [...base, ...child, ...outside, ""]
        .join(String.fromCharCode(10));
    const outsideFirst = [...base, ...outside, ...child, ""]
        .join(String.fromCharCode(10));

    assert.deepStrictEqual(
        found(insideFirst),
        ["12: У TChild нет члена Secret"],
        "внутри наследника поле доступно, снаружи — нет"
    );
    assert.deepStrictEqual(
        found(outsideFirst),
        ["6: У TChild нет члена Secret"],
        "от перестановки обращений ответ не меняется"
    );
});

/*
 * Приватный член базы доступен наследнику и из другого файла, поэтому
 * сводка закрытого файла хранит и приватные члены классов. В корпусе 2517
 * наследований от базы с приватными членами из другого файла — без них
 * каждое рисковало получить ложное «нет члена».
 */
test("приватное базы из чужого файла ложной ошибки не даёт", () => {
    const index = new WorkspaceIndex();
    const source = [
        "Import lib;",
        "Class (TLibHidden) TChild",
        "  Macro Test()",
        "    return Secret;",
        "  End;",
        "End;",
        ""
    ].join(String.fromCharCode(10));

    index.registerWorkspaceFiles([MAIN, LIB]);
    index.updateExternalModule(LIB, [
        "Class TLibHidden",
        "  Private Var Secret;",
        "  Var Open;",
        "End;",
        ""
    ].join(String.fromCharCode(10)), 1);

    const module = index.updateOpenModule(MAIN, source, 1);
    const resolver = new RslScopeResolver(index);
    const fastIndex = getFastCompletionIndex({
        uri: MAIN,
        version: 1,
        createdAtMs: Date.now(),
        text: source,
        lex: lexRsl(source)
    });
    const options = chainOptions({
        uri: MAIN,
        module,
        imports: module.imports,
        fastIndex,
        offset: source.indexOf("Secret;")
    }, resolver);
    const set = getRslMemberSet("TChild", options);

    assert.strictEqual(
        set.completeness,
        "complete",
        "приватные члены чужой базы в её сводке есть"
    );
    assert.ok(isProvenRslMemberSet(set));
    assert.ok(
        findRslMemberSetMember(set, "Secret", options),
        "и наследник их видит"
    );
});

/*
 * Произвольные поля даёт Rec, а не сам объект таблицы.
 *
 * Свойство Rec — ссылка на объект типа RECORD, и его поля описаны во
 * внутреннем словаре: что за ними стоит, плагину неизвестно, и
 * `bf.Rec.ЧтоУгодно` он проверять не вправе. У самого TBFile состав
 * закрытый — это методы работы с таблицей плюс Item и Rec, — поэтому
 * описка в имени метода находится.
 *
 * Руководство про Item: «Объекты класса Tbfile имеют свойство по
 * умолчанию item. Параметр этого свойства указывает имя поля или номер
 * поля записи таблицы в соответствии со структурой, описанной во
 * внутреннем словаре».
 */
test("у TBFile открыт Rec, а не сам объект", () => {
    const source = [
        "Macro Test()",
        "  Var bf: TBFile;",
        "  bf.Rec.DealID = 1;",
        "  bf.Rec.Sub.Deep = 2;",
        "  bf.Next();",
        "  Return bf.Item(\"t_sum\");",
        "End;",
        ""
    ].join(String.fromCharCode(10));

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        [],
        "поля записи и свои методы таблицы жалоб не вызывают"
    );

    /* А состав самого объекта закрыт: описка в методе находится. */
    const typo = [
        "Macro Test()",
        "  Var bf: TBFile;",
        "  bf.Nexxt();",
        "  Return bf;",
        "End;",
        ""
    ].join(String.fromCharCode(10));

    assert.deepStrictEqual(
        codes(diagnose(typo).diagnostics, "unknown-member"),
        ["У TBFile нет члена Nexxt"]
    );
});

/*
 * Руководство перечисляет у ToolsDataAdapter только переопределяемые
 * RecordInsert, RecordUpdate и RecordDelete, а зовут в коде AddNew,
 * Update и Delete. Своих объявлений у них нет ни в одном из 26 файлов
 * корпуса, наследующих этот класс, — значит они базовые.
 */
test("у ToolsDataAdapter есть AddNew, Update и Delete", () => {
    const source = [
        "Class (ToolsDataAdapter) CDataSet",
        "  Macro Fill()",
        "    AddNew();",
        "    Update();",
        "    Delete();",
        "  End;",
        "End;",
        "Macro Test()",
        "  Var rSet: CDataSet;",
        "  rSet.AddNew();",
        "  rSet.Update();",
        "  rSet.Delete();",
        "  Return rSet.НетТакого;",
        "End;",
        ""
    ].join(String.fromCharCode(10));

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        ["У CDataSet нет члена НетТакого"],
        "три операции есть, а выдуманный член по-прежнему находится"
    );
});

test("объект без известного типа не проверяется", () => {
    /* Variant — это «тип неизвестен»: состав определится при исполнении. */
    const source = [
        "Macro Test()",
        "  Var thing;",
        "  return thing.Whatever;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        []
    );
});

test("класс с непрочитанной базой не проверяется", () => {
    /*
     * База не найдена ни в файле, ни в подключённых модулях: часть состава
     * сервер не видел, и «нет такого члена» было бы догадкой.
     */
    const source = [
        "Class (TUnknownBase) TLocal()",
        "  Var Field;",
        "End;",
        "Macro Test()",
        "  Var thing: TLocal = TLocal();",
        "  return thing.Missing;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        []
    );
});

test("одноимённые классы файла отключают проверку", () => {
    const source = [
        "Class TLocal()",
        "  Var First;",
        "End;",
        "Class TLocal()",
        "  Var Second;",
        "End;",
        "Macro Test()",
        "  Var thing: TLocal = TLocal();",
        "  return thing.Second;",
        "End;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "unknown-member"),
        []
    );
});

test("проверку членов можно выключить", () => {
    assert.deepStrictEqual(
        codes(
            diagnose(WITH_CLASS, { unknownMembers: false }).diagnostics,
            "unknown-member"
        ),
        []
    );
});

test("проверка цепочек обращений растёт линейно", () => {
    if (!isFullTestRun()) {
        /* Замер времени — в полном наборе: см. tests/test-mode.js. */
        return;
    }

    /*
     * Цепочка `a.b.c` — не то же самое, что `a.b`: у второго звена нет
     * имени в области видимости, и тип получателя даёт разбор цепочки.
     * Спрашивать его заново на каждое звено значит платить разрешением
     * первого звена и составом его класса столько раз, сколько в файле
     * обращений, — на настоящем файле это была четверть прохода.
     *
     * Замер сравнительный: удвоение обращений не имеет права удорожать
     * проверку больше чем в два с половиной раза.
     */
    const sample = count => {
        const lines = [
            "Class TInner()",
            "  Var Value;",
            "End;",
            "Class THolder()",
            "  Var Inner: TInner;",
            "End;",
            "Macro Make(): THolder",
            "End;",
            "Macro Test()",
            "  Var holder: THolder = THolder();",
            "  Var total = 0;"
        ];

        for (let index = 0; index < count; index++) {
            /*
             * Два вида цепочки, и оба дорогие по-своему: звено после
             * точки и звено после вызова. У второго получателя нет имени
             * вовсе, и тип его даёт только разбор цепочки.
             */
            lines.push("  total = total + holder.Inner.Value;");
            lines.push("  total = total + Make().Inner.Value;");
        }

        lines.push("  return total;", "End;", "");

        return lines.join(String.fromCharCode(10));
    };
    const prepared = new Map([1000, 2000].map(count => {
        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([MAIN]);

        return [count, {
            index,
            module: index.updateOpenModule(MAIN, sample(count), 1)
        }];
    }));
    const measure = count => {
        const context = prepared.get(count);

        buildRslDiagnostics(context.module, context.index);
    };

    /* Заодно ответ обязан быть верным: настоящие члены не жалоба. */
    assert.deepStrictEqual(
        codes(
            buildRslDiagnostics(
                prepared.get(1000).module,
                prepared.get(1000).index
            ),
            "unknown-member"
        ),
        [],
        "и Inner, и Value у своих классов есть"
    );
    assertLinearGrowth(
        assert,
        measure,
        1000,
        2000,
        "удвоение цепочек"
    );
});

test("проверка обращений через точку растёт линейно", () => {
    if (!isFullTestRun()) {
        /* Замер времени — в полном наборе: см. tests/test-mode.js. */
        return;
    }

    /*
     * Здесь был квадратичный рост: получатель перед точкой искался поиском
     * токена от начала файла, и на восьми тысячах обращений проверка
     * занимала 73 мс вместо шести. Правило теперь работает по индексам.
     *
     * Замер сравнительный: удвоение объектного кода не имеет права
     * удорожать проверку больше чем в два с половиной раза.
     */
    const sample = count => {
        const lines = [
            "Class TLocal()",
            "  Var Field;",
            "End;",
            "Macro Test()",
            "  Var thing: TLocal = TLocal();",
            "  Var total = 0;"
        ];

        for (let index = 0; index < count; index++) {
            lines.push("  total = total + thing.Field;");
        }

        lines.push("  return total;", "End;", "");

        return lines.join(String.fromCharCode(10));
    };
    /*
     * Контексты готовятся заранее: замер обязан мерить проверку, а не
     * постройку текста и разбор. Внутри цикла повторов большой файл даёт
     * вчетверо больше мусора, и уборка памяти — тоже процессорное время.
     */
    const prepared = new Map([2000, 4000].map(count => {
        const index = new WorkspaceIndex();
        index.registerWorkspaceFiles([MAIN]);

        return [count, {
            index,
            module: index.updateOpenModule(MAIN, sample(count), 1)
        }];
    }));
    const measure = count => {
        const context = prepared.get(count);

        buildRslDiagnostics(context.module, context.index);
    };
    assertLinearGrowth(
        assert,
        measure,
        2000,
        4000,
        "удвоение обращений"
    );
});

test("объявление модуля после первой процедуры тоже включает проверку", () => {
    /*
     * Первая Macro начинается с нулевого смещения — как и область файла. По
     * одному началу они склеивались в одну область, и объявление модуля
     * терялось вместе с проверкой.
     */
    const source = [
        "Macro First()",
        "    Var foo;",
        "    return foo;",
        "End;",
        "Var global;",
        "Typo = 1;",
        ""
    ].join(String.fromCharCode(10));

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "undeclared-variable"),
        ["Переменная Typo не объявлена в текущей области"]
    );
});

test("много областей с Var — рост линейный", () => {
    if (!isFullTestRun()) {
        /* Замер времени — в полном наборе: см. tests/test-mode.js. */
        return;
    }

    /*
     * Прежде каждый идентификатор сверялся со всеми областями, где есть Var:
     * на четырёх тысячах процедур проверка занимала 451 мс.
     */
    const sample = count => {
        const lines = [];

        for (let index = 0; index < count; index++) {
            lines.push(
                "Macro Proc" + index + "(argument)",
                "  Var local" + index + " = argument;",
                "  implicit" + index + " = local" + index + ";",
                "  return implicit" + index + ";",
                "End;",
                ""
            );
        }

        return lines.join(String.fromCharCode(10));
    };
    /*
     * Контексты готовятся заранее: замер обязан мерить проверку, а не
     * постройку текста и разбор. Внутри цикла повторов большой файл даёт
     * вчетверо больше мусора, и уборка памяти — тоже процессорное время.
     */
    const prepared = new Map([1000, 2000].map(count => {
        const index = new WorkspaceIndex();
        index.registerWorkspaceFiles([MAIN]);

        return [count, {
            index,
            module: index.updateOpenModule(MAIN, sample(count), 1)
        }];
    }));
    const measure = count => {
        const context = prepared.get(count);

        buildRslDiagnostics(context.module, context.index);
    };
    assertLinearGrowth(
        assert,
        measure,
        1000,
        2000,
        "удвоение областей"
    );
});

test("непустой OnError с «;» отмечается", () => {
    const source = [
        "Macro Test()",
        "  Var ok = 1;",
        "  return ok;",
        "onerror(err);",
        "  msgbox(err.Description);",
        "end;",
        ""
    ].join(String.fromCharCode(10));

    assert.strictEqual(
        codes(diagnose(source).diagnostics, "redundant-header-semicolon")
            .length,
        1,
        "у ONERROR тоже есть заголовок"
    );
});

/* --- Пропущенная «;» и лишняя «;» после заголовка --- */

const SAMPLE = [
    "Macro Test()",
    "  Var ok = 1;",
    '  sss = "ddfdf"',
    "  if (ok == 1);",
    '    MsgBox("1212")',
    "    return ok;",
    "  end;",
    "end;",
    ""
].join("\n");

test("пропущенная «;» находится между инструкциями", () => {
    const found = diagnose(SAMPLE).diagnostics
        .filter(item => item.code === "missing-semicolon")
        .map(item => item.range.start.line);

    assert.deepStrictEqual(
        found,
        [3, 5],
        "ожидались две находки: перед IF и перед RETURN"
    );
});

test("«;» перед END не требуется", () => {
    const source = [
        "Macro Test()",
        "  Var ok = 1;",
        "  if (ok == 1)",
        "    return ok",
        "  end;",
        "end;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "missing-semicolon"),
        [],
        "перед END, ELSE и ELIF точка с запятой необязательна"
    );
});

test("восстановление Public Var не даёт второй жалобы", () => {
    const source = [
        "Macro Test()",
        "  Public Var x;",
        "  return x;",
        "End;",
        ""
    ].join("\n");
    const found = diagnose(source).diagnostics;

    assert.deepStrictEqual(
        codes(found, "missing-semicolon"),
        [],
        "настоящая ошибка тут одна — неизвестное имя Public: " +
            found.map(item => item.code).join(", ")
    );
});

test("лишняя «;» после заголовка находится и убирается исправлением", () => {
    const { module, diagnostics } = diagnose(SAMPLE);
    const found = diagnostics.filter(item =>
        item.code === "redundant-header-semicolon"
    );

    assert.strictEqual(found.length, 1, "ожидалась одна находка");

    const actions = buildEnhancedRslCodeActions(module, {
        textDocument: { uri: MAIN },
        range: found[0].range,
        context: { diagnostics: [found[0]] }
    });
    const fix = actions.find(item => /Удалить лишнюю/.test(item.title));

    assert.ok(fix, "исправление обязано предлагаться");
    const edits = fix.edit.changes[MAIN];
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].newText, "");
});

test("«;» после заголовка процедуры и класса тоже отмечается", () => {
    /*
     * Синтаксис не зависит от того, как часто так пишут: в проверенном
     * репозитории это 229 случаев после MACRO, 20 после CLASS и 15 после
     * ONERROR — все они теперь видны в Problems, и у каждого есть
     * исправление.
     */
    for (const header of [
        "macro Border(y, x);",
        "class TBorder();"
    ]) {
        const source = [
            header,
            "  Var ok = 1;",
            "  return ok;",
            "end;",
            ""
        ].join(String.fromCharCode(10));

        assert.strictEqual(
            codes(diagnose(source).diagnostics, "redundant-header-semicolon")
                .length,
            1,
            header
        );
    }
});

test("пустая ветка с «;» предупреждения не даёт", () => {
    const source = [
        "Macro Test()",
        "  Var ok = 1;",
        "  if (ok == 1);",
        "  end;",
        "  return ok;",
        "end;",
        ""
    ].join("\n");

    assert.deepStrictEqual(
        codes(diagnose(source).diagnostics, "redundant-header-semicolon"),
        [],
        "пустая ветка — законная запись"
    );
});

/*
 * retail/inc_orders.mac: `Sums` заполняет предок, а в `Edit` наследник кладёт
 * туда объект своего класса. Порядок строк ничего не говорит о порядке вызовов.
 */
test("тип поля и переменной файла — по всем присваиваниям, а не по ближнему", () => {
    const classes = [
        "Class A()", "  Macro OnlyA()", "  End;", "End;",
        "Class B()", "  Macro OnlyB()", "  End;", "End;"
    ];
    const macro = (name, ...body) => [`Macro ${name}(c)`, ...body, "End;"];
    const base = ["Class Base()", "Var S;", ...macro("Init", "S = A();")];
    const kid = ["End;", "Class (Base) Kid()"];
    const cases = [
        ["наследник кладёт своё", 0, [...base, ...kid,
            ...macro("Run", "S.OnlyB();"),
            ...macro("Edit", "this.S = B();"), "End;"]],
        ["переменная файла", 0, ["Var S;", ...macro("Init", "S = A();"),
            ...macro("Run", "S.OnlyB();"), ...macro("Edit", "S = B();")]],
        ["начальное значение поля", 0, ["Class Base()", "Var S = A();",
            ...macro("Run", "S.OnlyB();"),
            ...macro("Edit", "S = B();"), "End;"]],
        ["второй круг цикла", 0, macro("Run", "Var x;", "x = A();",
            "While (c)", "x.OnlyB();", "x = B();", "End;")],
        ["условие ELIF", 0, macro("Run", "Var x = A();", "If (c)", "c = 1;",
            "Elif (x = B())", "c = 2;", "End;", "x.OnlyB();")],
        ["тип один", 1, [...base, ...kid, ...macro("Run", "S.OnlyB();"),
            ...macro("Done", "S = null;"), "End;"]],
        ["присвоено строкой выше", 1, ["Var S;", ...macro("Edit", "S = B();"),
            ...macro("Run", "S = A();", "S.OnlyB();")]],
        ["присвоено в начале круга", 1, macro("Run", "Var x;", "While (c)",
            "x = A();", "x.OnlyB();", "x = B();", "End;")],
        ["другая ветка сюда не доходит", 1, macro("Run", "Var x;", "If (c)",
            "x = B();", "Else", "x = A();", "x.OnlyB();", "End;")]
    ];

    for (const [label, expected, lines] of cases) {
        const { diagnostics } = diagnose([...classes, ...lines, ""].join("\n"));

        assert.strictEqual(
            codes(diagnostics, "unknown-member").length, expected, label
        );
    }
});

/** Сколько раз член назван неизвестным в main.mac; heir — ещё один файл. */
function unknownMembers(source, heir) {
    const KID = "file:///d:/members/kid.mac";
    const index = new WorkspaceIndex();

    index.registerWorkspaceFiles([MAIN, KID]);

    if (heir) {
        index.updateExternalModule(KID, heir, 1);
    }

    const module = index.updateOpenModule(MAIN, source, 1);

    return codes(buildRslDiagnostics(module, index), "unknown-member").length;
}

test("тип объекта: вызов, круг цикла и запись снаружи", () => {
    const classes = "Class A()\n Macro OnlyA()\n End;\nEnd;\n" +
        "Class B()\n Macro OnlyB()\n End;\nEnd;\n";
    const macro = (name, body, args = "") =>
        `Macro ${name}(${args})\n${body}\nEnd;\n`;
    const doc = (body, extra = "") => "Class Doc()\n Var S;\n" +
        macro("SetObject", "S = B();") + macro("Deep", "SetObject();") +
        macro("Clean", "return x;", "x") + extra + macro("Demo", body) + "End;\n";
    const field = "Class Doc()\n Var S;\n" + macro("Init", "S = A();") +
        macro("Go", "S.OnlyB();") + "End;\n";
    const global = "Var G;\n" + macro("SetG", "G = B();");
    const loop = branch => macro("Demo", "Var S = A(), i = 0;\nWhile (i < 2)\n" +
        `If (i == 0)\nS = B();\n${branch}\nS.OnlyB();\nEnd;\ni = i + 1;\nEnd;`);
    const cases = [
        /* Вызов меняет объект — или заведомо нет. */
        ["метод", 0, doc("S = A();\nSetObject();\nS.OnlyB();")],
        ["this", 0, doc("S = A();\nthis.SetObject();\nS.OnlyB();")],
        ["метод через метод", 0, doc("S = A();\nDeep();\nS.OnlyB();")],
        ["вызов в условии", 0,
            doc("S = A();\nIf (Clean(SetObject()))\nS.OnlyB();\nEnd;")],
        ["чистый метод", 1, doc("S = A();\nClean(1);\nS.OnlyB();")],
        ["встроенная", 1, doc("S = A();\nprintln(1);\nS.OnlyB();")],
        ["вызов до присваивания", 1, doc("SetObject();\nS = A();\nS.OnlyB();")],
        ["местная переменная", 1, doc("Var x = A();\nSetObject();\nx.OnlyB();")],
        ["глобальная", 0, global + macro("Go", "G = A();\nSetG();\nG.OnlyB();")],
        ["вызов по имени", 0,
            global + macro("Go", 'G = A();\nExecMacro("SetG");\nG.OnlyB();')],
        ["скобки", 0, global + macro("Go", "G = A();\nSetG();\n(G).OnlyB();")],
        ["две пары скобок", 0,
            global + macro("Go", "G = A();\nSetG();\n((G)).OnlyB();")],
        ["скобки, а вызова нет", 1, global + macro("Go", "G = A();\n(G).OnlyB();")],
        ["процедура отдаёт переменную", 0, global +
            macro("Give", "return G;") + macro("Go", "G = A();\nSetG();\n" +
                "Give().OnlyB();")],
        ["поле сомнительного объекта", 0, global + "Class C()\nVar f:A;\nEnd;\n" +
            macro("SetC", "G = C();") + macro("Go", "G = C();\nSetG();\nG.f.OnlyB();")],
        ["присвоено из сомнительного", 0, global +
            macro("Give", "return G;") + macro("Go", "Var t;\nG = A();\nSetG();\n" +
                "t = Give();\nt.OnlyB();")],

        /* Строка сама по себе ничего не запускает. */
        ["имя в сообщении", 1, global +
            macro("Go", 'G = A();\nprintln("SetG");\nG.OnlyB();')],
        ["имя в переменной", 1, global +
            macro("Go", 'Var t;\nG = A();\nt = "SetG";\nG.OnlyB();')],
        ["запуск другого макроса", 1, global + macro("Quiet", "") +
            macro("Go", 'G = A();\nExecMacro("Quiet");\nG.OnlyB();')],
        ["запуск через другой макрос", 0, global +
            macro("Deep", 'ExecMacro("SetG");') +
            macro("Go", 'G = A();\nExecMacro("Deep");\nG.OnlyB();')],
        ["имя собрано на ходу", 0, global +
            macro("Go", 'G = A();\nExecMacro("Set" + x);\nG.OnlyB();', "x")],
        ["ExecMacroFile", 0, global + macro("Go",
            'G = A();\nExecMacroFile("main.mac", "SetG");\nG.OnlyB();')],
        ["обработчик", 0, global +
            macro("Go", 'Var p;\nG = A();\nRunDialog(p, "SetG");\nG.OnlyB();')],
        ["R2M", 0, "Class Doc()\n Var S;\n" + macro("Set", "S = B();") +
            macro("Go", 'S = A();\nCallR2M(R2M(this, "Set"));\nS.OnlyB();') +
            "End;\n"],
        ["обращение — аргумент вызова", 1, global +
            macro("Go", "G = A();\nSetG(G.OnlyB());")],
        ["вызов в соседнем аргументе", 0, global +
            macro("Go", "G = A();\nPrint(SetG(), G.OnlyB());")],
        ["макрос в самом значении", 1, global + macro("Make", "SetG();\nreturn A();") +
            macro("Go", "G = Make();\nG.OnlyB();").replace("Make()", "A(SetG())")],
        ["по ссылке", 0, macro("Fill", "p = B();", "p:@Variant") +
            macro("Go", "Var x = A();\nFill(x);\nx.OnlyB();")],
        ["SetParm", 0, macro("Fill", "SetParm(0, B());", "p") +
            macro("Go", "Var x = A();\nFill(x);\nx.OnlyB();")],
        ["параметр только читают", 1, macro("Look", "return p;", "p") +
            macro("Go", "Var x = A();\nLook(x);\nx.OnlyB();")],
        ["вложенный макрос", 0, macro("Go",
            "Var x = A();\n" + macro("In", "x = B();") + "In();\nx.OnlyB();")],
        ["метод переопределён наследником", 0, "Class Base()\n Var S;\n" +
            macro("Hook", "") + macro("Go", "S = A();\nHook();\nS.OnlyB();") +
            "End;\nClass (Base) Kid()\n" + macro("Hook", "S = B();") + "End;\n"],

        /* Другая ветка на прошлом круге. */
        ["ELSE в цикле", 0, loop("Else")],
        ["ELIF в цикле", 0, loop("Elif (i == 1)")],
        ["вложенный цикл", 0, macro("Demo", "Var S = A(), i;\nFor (i, 0, 2)\n" +
            "While (c)\nIf (i == 0)\nS = B();\nElse\nS.OnlyB();\n" +
            "End;\nEnd;\nEnd;", "c")],
        ["перекрыто в начале круга", 1, macro("Demo", "Var S;\nWhile (c)\n" +
            "S = A();\nIf (c == 1)\nS = B();\nElse\nS.OnlyB();\nEnd;\nEnd;", "c")],
        ["IF вокруг цикла", 1, macro("Demo", "Var S;\nIf (c)\nS = B();\nElse\n" +
            "S = A();\nWhile (c)\nS.OnlyB();\nEnd;\nEnd;", "c")],

        /* Поле меняют не из своего класса. */
        ["запись через объект", 0,
            field + macro("Out", "Var d = Doc();\nd.S = B();\nd.Go();")],
        ["запись через With", 0, field +
            macro("Out", "Var d = Doc();\nWith (d)\nS = B();\nEnd;\nd.Go();")],
        ["поле чужого класса", 1, field + "Class Oth()\n Var S;\nEnd;\n" +
            macro("Out", "Var d = Oth();\nd.S = B();")]
    ];

    for (const [label, expected, source] of cases) {
        assert.strictEqual(unknownMembers(classes + source), expected, label);
    }

    /* Наследник в другом файле, в том числе через поколение. */
    const kid = base => `Class (${base}) Kid()\n` +
        macro("Edit", "S = B();") + "End;\n";

    assert.strictEqual(unknownMembers(classes + field), 1);
    assert.strictEqual(
        unknownMembers(classes + field, "Import main;\n" + kid("Doc")), 0);
    assert.strictEqual(unknownMembers(
        classes + field + "Class (Doc) Middle()\nEnd;\n",
        "Import main;\n" + kid("Middle")
    ), 0);
});

test("предки класса — по текущему тексту, а не по прежнему узлу", () => {
    /* При наборе узел Kid остаётся прежним, а Middle под ним уже другой. */
    const { module: { syntax: { root } } } = diagnose(
        "Class (Middle) Kid()\nEnd;\nClass (Base) Middle()\nEnd;\n" +
        "Class Base()\nEnd;\n"
    );
    const [kid, middle, base] = root.children;
    const line = children => rslOwnClassLine(
        { syntax: { root: { ...root, children } } }, kid
    ).map(({ name }) => name);

    assert.deepStrictEqual(line([kid, middle, base]), ["Kid", "Middle", "Base"]);
    assert.deepStrictEqual(
        line([kid, { ...middle, baseClassName: undefined }, base]),
        ["Kid", "Middle"]
    );
});

test("присваивание методу — ошибка: «присвоение методу объекта»", () => {
    const run = (line, extra = "") => codes(diagnose([
        "Class TProbe()",
        "  Var Size;",
        "  Macro Calc()",
        "    Return 1;",
        "  End;",
        "End;",
        extra,
        "Private Macro Test()",
        "  Var o = TProbe();",
        "  " + line,
        "End;",
        "Test();"
    ].join("\n")).diagnostics, "assignment-to-method");

    assert.deepStrictEqual(run("o.Calc = 5;"), [
        "Calc — метод TProbe, присвоить ему значение нельзя: " +
            "«присвоение методу объекта»"
    ]);
    /* Перенос строки у точки обращения не прерывает. */
    for (const line of ["o.\nCalc = 5;", "o\n.Calc = 5;", "o. // тут\n\nCalc = 5;"]) {
        assert.strictEqual(run(line).length, 1, line);
    }
    assert.deepStrictEqual(run("o.Size = 5;"), []);
    assert.deepStrictEqual(run("Println(o.Calc == 5);"), []);
    assert.deepStrictEqual(run("o.Calc();"), []);
    /* У наследника Calc — свойство, и в переменной может быть он. */
    assert.deepStrictEqual(run(
        "o.Calc = 5;",
        "Class (TProbe) TKid()\n  Var Calc;\nEnd;"
    ), []);
});

test("имя под точкой в конце строки: «члена нет» не говорим", () => {
    const run = (...lines) => codes(diagnose([
        "Class TProbe()",
        "  Macro Calc(): TProbe",
        "    Return TProbe();",
        "  End;",
        "End;",
        "Private Macro Test()",
        "  Var o = TProbe();",
        ...lines,
        "End;",
        "Test();"
    ].join("\n")).diagnostics, "unknown-member");

    /* Так выглядит незаконченная строка при наборе. */
    assert.deepStrictEqual(run("  o.", "  Println(1);"), []);
    assert.deepStrictEqual(run("  o."), []);
    /* Точка в начале строки незаконченной не бывает. */
    assert.deepStrictEqual(
        run("  o", "    .Calc()", "    .Absent();"), ["У TProbe нет члена Absent"]);
    /* `End.` с точкой встречается в рабочих макросах. */
    assert.deepStrictEqual(
        run("  If (true)", "    o = 1;", "  End.", "  Println(o);"), []);
});

test("неизвестный базовый класс — ошибка, только если ему неоткуда взяться", () => {
    const run = (
        source, { neighbour = "", pending = false, settings } = {}
    ) => {
        const index = new WorkspaceIndex();

        index.registerWorkspaceFiles([MAIN, LIB]);

        if (!pending) {
            index.updateExternalModule(LIB, neighbour, 1);
        }

        return codes(buildRslDiagnostics(
            index.updateOpenModule(MAIN, source, 1), index, settings
        ), "unknown-base-class");
    };
    const kid = "Class (TParent) TKid()\nEnd;\n";

    assert.deepStrictEqual(run(kid), [
        "Базовый класс TParent не найден: макрос не запустится, " +
            "«неверное имя базового класса»"
    ]);
    assert.deepStrictEqual(run(kid + "Class TParent()\nEnd;\n"), []);
    assert.deepStrictEqual(run("Class (TArray) TKid()\nEnd;\n"), []);
    assert.deepStrictEqual(run("Import absent;\n" + kid), [], "Import не найден");
    assert.deepStrictEqual(
        run(kid, { neighbour: "Class TParent()\nEnd;\n" }), [], "класс рядом"
    );
    assert.deepStrictEqual(
        run(kid, { neighbour: "Import main;\n" }), [], "файл подключают"
    );
    assert.deepStrictEqual(run(kid, { pending: true }), [], "проект не прочитан");

    /* Проверка членов ни при чём: решает настройка про неизвестные имена. */
    for (const [unknownVariables, count] of [["safe", 1], ["strict", 1], ["off", 0]]) {
        for (const unknownMembers of [true, false]) {
            assert.strictEqual(
                run(kid, { settings: { unknownVariables, unknownMembers } }).length,
                count,
                unknownVariables + " " + unknownMembers
            );
        }
    }
});

test("повтор имени в классе и в макросе — ошибка, непроверенное — предупреждение", () => {
    const levels = source => diagnose(source).diagnostics
        .filter(item => item.code === "duplicate-declaration")
        .map(item => item.severity);
    const inClass = (...lines) =>
        ["Class TDoc()", ...lines, "End;", ""].join("\n");
    const inMacro = (...lines) =>
        ["Private Macro Go(q)", ...lines, "End;", "Go(1);", ""].join("\n");
    const method = "  Macro Calc()\n    Return 1;\n  End;";

    /* Запущено на RS-Bank: «переопределение идентификатора». */
    for (const source of [
        "Private Macro Go(p, p)\n  Return p;\nEnd;\nGo(1, 2);\n",
        "Class TDoc(p, p)\nEnd;\n",
        inClass("  Var a = 1;", "  Var a = 2;"),
        inClass("  Private Var a;", "  Private Var a;"),
        inClass(method, method),
        inClass("  Private" + method, "  Private" + method),
        inClass("  Var Calc;", method),
        inMacro("  Var x;", "  Var x;", "  Return x;"),
        inMacro("  Var q;", "  Return q;"),
        /* Один и тот же блок — то же самое. */
        inMacro("  If (q)", "    Var x = 1;", "    Var x = 2;", "  End;")
    ]) {
        assert.deepStrictEqual(levels(source), [1], source);
    }

    assert.deepStrictEqual(
        levels(inClass("  Var Calc;", method, method)), [1, 1]);
    /* Сравнивать надо со всеми объявлениями выше, а не только с первым. */
    assert.deepStrictEqual(levels(inMacro(
        "  If (q)", "    Var x = 1;", "  End;", "  Var x = 2;", "  Var x = 3;"
    )), [1, 2]);

    /* На RS-Bank не проверено. */
    for (const source of [
        inMacro("  If (q)", "    Var x = 1;", "  Else", "    Var x = 2;", "  End;"),
        inMacro(
            "  For (Var i, 0, 3)", "  End;", "  For (Var i, 0, 3)", "  End;"),
        "Class TDoc(id)\n  Var Id = id;\nEnd;\n",
        "Private Var x = 1;\nPrivate Var x = 2;\n"
    ]) {
        assert.deepStrictEqual(levels(source), [2], source);
    }
});
