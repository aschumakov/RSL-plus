import type {
    IRslSemanticDependencies
} from "../analysis/semanticState";

/**
 * Реестр проверок: что за проверка, когда её результат устаревает и что нужно
 * посчитать до неё.
 *
 * Раньше это знание было размазано по плану: включённость — в таблице этапов,
 * кэшируемость — в отдельном множестве имён, отпечаток настроек — в выписанном
 * вручную списке полей, порядок — в порядке строк таблицы. Списки расходились с
 * таблицей молча: добавленная проверка не попадала в отпечаток, и снятая
 * галочка не пересчитывала ничего.
 *
 * Теперь описание одно, а производные считаются из него: множество кэшируемых
 * проверок, отпечаток настроек кэша, зависимость фазы от Import и каталога.
 * Тест сверяет реестр с фактической таблицей этапов — иначе реестр стал бы
 * документацией, которая врёт.
 */

export type RslDiagnosticPhase = "local" | "workspace";

/**
 * Граница переиспользования результата.
 *
 * "unit" — результат зависит ровно от своей единицы документа (тело Macro,
 * поле класса) и переносится на новую версию сдвигом смещений.
 * "file" — зависит от всего файла: правка в любом месте требует пересчёта.
 * "none" — результат не запоминается вовсе: этап ничего не находит, а готовит.
 */
export type RslDiagnosticCacheBoundary = "unit" | "file" | "none";

export interface IRslDiagnosticRule {
    /** Имя этапа в плане: по нему же идут замеры длительности порций. */
    id: string;
    phase: RslDiagnosticPhase;
    /**
     * Настройки, от которых зависит результат.
     *
     * Из них складывается отпечаток кэша: при смене любой из них прошлая
     * запись не годится.
     */
    settings: readonly string[];
    /** Этапы, которые обязаны отработать раньше. */
    requires: readonly string[];
    /** Из чего складывается ключ переиспользования. */
    depends: IRslSemanticDependencies;
    cache: RslDiagnosticCacheBoundary;
    /**
     * Отдаёт ли этап управление внутри себя.
     *
     * Непрерываемый этап на большом файле занимает поток целиком: между этапами
     * управление возвращается, внутри — нет.
     */
    resumable: boolean;
    /**
     * Находит ли этап что-нибудь.
     *
     * Подготовительные этапы — индекс идентификаторов, прогрев резолвера —
     * ничего не сообщают пользователю, но без них не работают те, кто сообщает.
     * Отличие нужно частичному пересчёту: пропускать можно только то, что
     * находит, и только вместе с ненужной ему подготовкой.
     */
    produces: boolean;
}

/** Зависимость только от текста и настроек. */
const TEXT_ONLY: IRslSemanticDependencies = { text: true, settings: true };
/**
 * Текст и замыкание Import: проверка читает импортированные модули.
 *
 * Написанные Import и интерфейсы замыкания — отдельные состояния:
 * `Import notyet`, который пока никуда не ведёт, замыкание не меняет, а
 * смысл файла меняет. Каталог платформы тоже здесь: прикладной модуль
 * приносит имена так же, как импортированный файл.
 */
const WITH_IMPORTS: IRslSemanticDependencies = {
    text: true,
    imports: true,
    closure: true,
    platform: true,
    settings: true
};
/**
 * Ещё и состав проекта: проверка отвечает про проект, а не про импорты.
 *
 * Состав файлов — отдельно от каталога символов: от него зависит, найдётся
 * ли файл по имени и не стало ли имя неоднозначным, и меняется он при
 * обходе проекта, а не при чтении модуля.
 */
const WITH_CATALOG: IRslSemanticDependencies = {
    text: true,
    imports: true,
    closure: true,
    platform: true,
    catalog: true,
    workspace: true,
    settings: true
};

export const RSL_DIAGNOSTIC_RULES: readonly IRslDiagnosticRule[] = [
    {
        id: "parser",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /* Кодировка файла: UTF-8 без BOM или с двумя. Только текст. */
        id: "encoding",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        /*
         * Строки в апострофах: RSL их не принимает.
         *
         * Сразу после разбора: ошибка синтаксическая, и знать о ней надо
         * не позже прочих ошибок разбора. Зависит только от текста.
         */
        id: "stringQuotes",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        /*
         * Присваивание в условии: описка `if (i = 0)`.
         *
         * Зависит только от текста и стоит рядом с разбором: ошибка
         * эта синтаксическая по своей природе, хотя язык её и
         * допускает — потому предупреждение, а не ошибка.
         */
        id: "conditionAssignment",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        /*
         * Параметры SQL: нехватка, сдвиг, лишние.
         *
         * Текст и параметры собираются внутри одной процедуры, а
         * запускает ли запрос ExecSql, говорит её объявление: оно бывает
         * и в подключённом файле.
         */
        id: "sqlParameters",
        phase: "local",
        settings: [],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "none",
        resumable: true,
        produces: true
    },
    {
        /* BeginTrans без CommitTrans на одном из путей макроса. */
        id: "transactions",
        phase: "local",
        settings: [],
        requires: [],
        /* Exit подключённого модуля из макроса не выводит. */
        depends: WITH_IMPORTS,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        id: "hardcodedPasswords",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        /* `var log` в файле: имя занято встроенной процедурой. */
        id: "builtinNames",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: false,
        produces: true
    },
    {
        id: "limits",
        phase: "local",
        settings: [],
        requires: [],
        depends: TEXT_ONLY,
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        id: "unterminated",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        id: "brackets",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "end",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "unreachable",
        phase: "local",
        settings: ["structure"],
        requires: [],
        /* RunError и Exit подключённого модуля — его процедуры. */
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "duplicates",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "significantTokens",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: false
    },
    {
        id: "importReferences",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: false
    },
    {
        id: "imports",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "importPlacement",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "resolverWarmup",
        phase: "local",
        settings: ["structure"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "none",
        resumable: false,
        produces: false
    },
    {
        id: "constantAssignment",
        phase: "local",
        settings: ["structure"],
        requires: ["resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "localVisibility",
        phase: "local",
        settings: ["structure"],
        requires: ["resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "scalarMembers",
        phase: "local",
        settings: ["structure"],
        requires: ["resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        /*
         * Число аргументов сверяется с однозначно разрешённой сигнатурой,
         * поэтому проверка зависит от импортов и не кэшируется по единицам:
         * сигнатура может прийти из другого файла.
         */
        id: "argumentCount",
        phase: "local",
        settings: ["argumentCount"],
        requires: ["resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "incompatibleOverride",
        phase: "local",
        settings: ["incompatibleOverride"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "shadowedDeclaration",
        phase: "local",
        settings: ["shadowedDeclaration"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "coreDialect",
        phase: "local",
        settings: ["structure", "dialect"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "identifierIndex",
        phase: "local",
        settings: ["useBeforeDeclaration", "unusedVariables"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: false
    },
    {
        id: "declarationFacts",
        phase: "local",
        settings: ["useBeforeDeclaration", "unusedVariables"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: false
    },
    {
        id: "useBeforeDeclaration",
        phase: "local",
        settings: ["useBeforeDeclaration"],
        requires: ["identifierIndex", "declarationFacts"],
        depends: TEXT_ONLY,
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        /*
         * Пять проверок одного оператора: присваивание самому себе,
         * сравнение с самим собой, постоянное условие, повторное условие
         * ветки, выражение без эффекта. Настройки у них разные, обход
         * общий — поэтому в плане это один этап.
         */
        id: "statements",
        phase: "local",
        settings: [
            "selfAssignment",
            "selfComparison",
            "constantCondition",
            "duplicateBranchCondition",
            "unusedExpression",
            "overwrittenValue"
        ],
        requires: [],
        depends: TEXT_ONLY,
        /*
         * Оператор и цепочка if/elif целиком лежат в своей единице, и
         * ответ правил зависит ровно от её текста: правка в одной
         * процедуре не меняет находок в остальных.
         */
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        id: "deprecated",
        phase: "local",
        settings: ["deprecatedDeclarations"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        id: "debugBreak",
        phase: "local",
        settings: ["debugBreak"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        id: "unused",
        phase: "local",
        settings: ["unusedVariables"],
        requires: ["identifierIndex", "declarationFacts", "resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /*
         * Присваивание необъявленной переменной.
         *
         * Единственная кэшируемая по единицам проверка, которая читает импорты:
         * переменную может объявлять импортированный модуль. Поэтому её лента
         * кэша отдельная — дочитанный Import обнуляет её, но не трогает
         * проверки, зависящие только от текста.
         *
         * До конца обхода проекта проверка молчит, а пересчёт после него
         * просит сервер: см. DiagnosticsCoordinator.workspaceReady.
         */
        id: "undeclaredAssignments",
        phase: "local",
        settings: [
            "unknownVariables",
            "unknownVariablesAuditFile",
            "unknownVariablesKnownGlobalsFile"
        ],
        requires: ["resolverWarmup"],
        depends: WITH_IMPORTS,
        cache: "unit",
        resumable: true,
        produces: true
    },
    {
        /* Один макрос целиком; последним, чтобы не вытеснять предупреждения. */
        id: "sqlValues",
        phase: "local",
        settings: [],
        requires: ["sqlParameters"],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: true
    },
    {
        id: "importReferences",
        phase: "workspace",
        settings: ["structure", "unusedImports"],
        requires: [],
        depends: TEXT_ONLY,
        cache: "none",
        resumable: true,
        produces: false
    },
    {
        id: "selfImport",
        phase: "workspace",
        settings: ["structure"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /* `Import osfile, "osfile.d32"`: повтор или два разных модуля. */
        id: "libraryImports",
        phase: "workspace",
        settings: ["structure"],
        requires: [],
        depends: WITH_CATALOG,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "ambiguousReferences",
        phase: "workspace",
        settings: ["ambiguousReferences"],
        requires: [],
        depends: WITH_CATALOG,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /*
         * Одноимённые функции из двух Import: настройка общая с
         * неоднозначными ссылками — вопрос тот же, только вызывает имя
         * не этот файл, а один из подключённых.
         */
        id: "conflictingImports",
        phase: "workspace",
        settings: ["ambiguousReferences"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /*
         * Import бывает нужен не самому файлу, а тем, кто его подключает.
         * Весь каталог для этого брать нельзя: он меняется всё время, пока
         * идёт фоновая индексация, и находка мигала бы вместе с ним.
         */
        id: "unusedImports",
        phase: "workspace",
        settings: ["unusedImports"],
        requires: ["importReferences"],
        depends: { ...WITH_IMPORTS, importers: true },
        cache: "file",
        resumable: true,
        produces: true
    },
    {
        id: "redundantImports",
        phase: "workspace",
        settings: ["redundantImports"],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        /* ExecMacroFile с процедурой, которой в файле нет. */
        id: "macroFileTargets",
        phase: "workspace",
        settings: [],
        requires: [],
        depends: WITH_CATALOG,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "platformModules",
        phase: "workspace",
        settings: ["unknownVariables"],
        requires: [],
        depends: WITH_CATALOG,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "specialVariables",
        phase: "workspace",
        settings: [
            "unknownSpecialVariables",
            "unknownVariablesKnownGlobalsFile"
        ],
        requires: [],
        depends: WITH_IMPORTS,
        cache: "file",
        resumable: false,
        produces: true
    },
    {
        id: "unknownVariables",
        phase: "workspace",
        settings: [
            "unknownVariables",
            "unknownMembers",
            "unknownVariablesAuditFile",
            "unknownVariablesKnownGlobalsFile"
        ],
        requires: [],
        depends: WITH_CATALOG,
        cache: "file",
        resumable: false,
        produces: true
    }
];

/** Описание проверки по имени этапа: имена уникальны внутри фазы. */
export function rslDiagnosticRule(
    phase: RslDiagnosticPhase,
    id: string
): IRslDiagnosticRule | undefined {
    return RSL_DIAGNOSTIC_RULES.find(
        rule => rule.phase === phase && rule.id === id
    );
}

export function rslDiagnosticRules(
    phase: RslDiagnosticPhase
): readonly IRslDiagnosticRule[] {
    return RSL_DIAGNOSTIC_RULES.filter(rule => rule.phase === phase);
}

/**
 * Лента кэша по единицам.
 *
 * Проверки, кэшируемые по единицам, делятся на две ленты: одни зависят только
 * от текста, другие ещё и от импортов. Ленты хранятся отдельно, поэтому
 * дочитанный импорт обнуляет вторую и не трогает первую.
 */
export type RslUnitCacheLane = "text" | "imports";

export function rslUnitCacheLane(rule: IRslDiagnosticRule): RslUnitCacheLane {
    return rule.depends.imports || rule.depends.closure
        ? "imports"
        : "text";
}

/** Проверки одной ленты: по ним же считается её отпечаток настроек. */
export function rslUnitCacheLaneRules(
    lane: RslUnitCacheLane
): readonly IRslDiagnosticRule[] {
    return RSL_DIAGNOSTIC_RULES.filter(
        rule => rule.cache === "unit" && rslUnitCacheLane(rule) === lane
    );
}

/**
 * Отпечаток настроек ленты.
 *
 * В него входят настройки её проверок, общий выключатель и лимит Problems:
 * выключенная проверка не даёт находок, а не «те же находки, что и раньше».
 */
export function rslUnitCacheFingerprint(
    lane: RslUnitCacheLane,
    options: Record<string, unknown>
): string {
    const names = new Set<string>(["enabled", "maxProblems"]);

    for (const rule of rslUnitCacheLaneRules(lane)) {
        for (const name of rule.settings) {
            names.add(name);
        }
    }

    return [...names]
        .sort()
        .map(name => name + "=" + String(options[name]))
        .join("|");
}

/**
 * Замыкание подготовки.
 *
 * Частичный пересчёт запускает выбранные проверки и ровно ту подготовку,
 * которая им нужна, — а не всю таблицу и не выбранные проверки без подготовки.
 */
export function rslRequiredStageIds(
    phase: RslDiagnosticPhase,
    selected: Iterable<string>
): Set<string> {
    const result = new Set<string>();
    const queue = [...selected];

    while (queue.length > 0) {
        const id = queue.pop() as string;

        if (result.has(id)) {
            continue;
        }

        result.add(id);

        for (const required of rslDiagnosticRule(phase, id)?.requires || []) {
            queue.push(required);
        }
    }

    return result;
}

/**
 * Лента межфайловой фазы: проверки с одинаковыми зависимостями.
 *
 * Считаются и запоминаются ленты по отдельности. Объединять зависимости
 * всей фазы в один ключ значит пересчитывать заведомо независимые
 * правила: у `unknownVariables` и `ambiguousReferences` в зависимостях
 * каталог проекта, а он меняется на каждую запись модуля — то есть всё
 * время, пока идёт фоновая индексация.
 */
export interface IRslWorkspaceLane {
    /** Имя ленты: по нему она запоминается. */
    id: string;
    depends: IRslSemanticDependencies;
    /** Какие проверки в неё входят, вместе с их подготовкой. */
    rules: readonly string[];
}

/**
 * Ленты межфайловой фазы.
 *
 * Группировка — по слепку зависимостей: у проверок с одинаковым набором
 * одна судьба, и держать их порознь незачем. Подготовительные проверки
 * (`produces: false`) попадают в каждую ленту, которая их требует: сами
 * они ничего не сообщают, но без них не работают те, кто сообщает.
 */
export function rslWorkspaceLanes(): IRslWorkspaceLane[] {
    const rules = rslDiagnosticRules("workspace");
    const byId = new Map(rules.map(rule => [rule.id, rule]));
    const lanes = new Map<string, IRslWorkspaceLane>();

    for (const rule of rules) {
        if (!rule.produces) {
            continue;
        }

        const id = laneId(rule.depends);
        const lane = lanes.get(id) ||
            { id, depends: rule.depends, rules: [] as string[] };
        const members = lane.rules as string[];

        for (const required of rule.requires) {
            if (byId.has(required) && !members.includes(required)) {
                members.push(required);
            }
        }

        members.push(rule.id);
        lanes.set(id, lane);
    }

    return [...lanes.values()];
}

/** Имя ленты: слепок набора зависимостей, а не выдуманная метка. */
function laneId(depends: IRslSemanticDependencies): string {
    const parts: string[] = [];

    for (const name of [
        "text",
        "imports",
        "closure",
        "catalog",
        "importers",
        "workspace",
        "platform",
        "semantic",
        "settings"
    ] as const) {
        if (depends[name]) {
            parts.push(name);
        }
    }

    return parts.join("+") || "нет";
}
