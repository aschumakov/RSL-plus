import {
    CodeActionKind,
    CompletionItemKind,
    type WorkspaceEdit
} from "vscode-languageserver";

import {
    BLOCK_BOUNDARY_KEYWORDS,
    BLOCK_START_KEYWORDS
} from "../language/rslLanguageReference";
import {
    type IRslToken,
    isAfterDot,
    isSymbolToken,
    lowerBoundTokenIndex,
    normalizeIdentifier
} from "../lexer";
import { SQL_COMMANDS, SQL_RUNNERS } from "../analysis/sql/sqlCalls";
import {
    referenceParameterIndexes
} from "../core/language/argumentList";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";
import {
    freeRslName,
    keyword,
    lineIndent,
    singleFileEdit,
    type IRslRefactor,
    type IRslRefactorContext
} from "./refactorRegistry";
import {
    enclosingRslProcedure,
    isRslProcedure,
    RSL_RESERVED_WORDS,
    rslNamesInScope,
    rslTokensIn,
    startsRslLine
} from "./refactorScope";

import { rangeInModule } from "../core/documentPosition";
/**
 * Вынести выделенные операторы в отдельную процедуру.
 *
 * Действие предлагается только там, где перенос доказуемо ничего не меняет.
 * Отказы важнее самой правки, поэтому они перечислены здесь целиком:
 *
 *   выделение не совпадает с целыми операторами или разрезает блок;
 *   в выделении есть RETURN, BREAK, CONTINUE или EXIT — управление ушло бы из
 *   новой процедуры, а не из старой;
 *   переменная, объявленная внутри выделения, встречается и вне его: её
 *   объявление уехало бы вместе с текстом;
 *   переменная без объявления нужна и в выделении, и вне его, а
 *   присваивают ей в самой процедуре: в новой она была бы уже другой;
 *   в выделении есть GetParm, SetParm или ParmCount: они работают с
 *   параметрами той процедуры, в которой стоят;
 *   выделение не начинается со своей строки.
 *
 * Переменные, которые выделение читает, становятся параметрами. Если оно
 * пишет в переменную, нужную дальше, эта переменная возвращается:
 * `total = Extracted(a, total);`. Двух таких сразу быть не может — тогда
 * действие не предлагается.
 *
 * Записью считается и передача переменной в вызов: `Fill(a)` через SetParm
 * меняет её у вызывающего. Не считается, только если это заведомо не так:
 * встроенная функция из списка либо процедура этого файла без SetParm и
 * ссылочных параметров.
 *
 * Передачей по ссылке это не делается, и вот почему. В RSL ссылочный параметр
 * объявляется как `имя:@тип`, а тип обязателен: `Macro Extracted(@total)` —
 * синтаксическая ошибка, и на проекте нет ни одного объявления без типа.
 * Подставить тип за автора можно только угадав его, а угаданный тип в
 * сигнатуре хуже отсутствующего действия.
 */

const BLOCK_START = new Set<string>(BLOCK_START_KEYWORDS);
const BLOCK_END = new Set<string>(BLOCK_BOUNDARY_KEYWORDS);

/** Слова, уводящие управление за пределы выделения. */
const CONTROL_WORDS = new Set(["return", "break", "continue", "exit"]);

/** Работают с параметрами той процедуры, в которой стоят. */
const OWN_PARAMETER_WORDS = new Set(["getparm", "setparm", "parmcount"]);

/**
 * Вызовы, которые не меняют переданных им переменных.
 *
 * Процедура из другого файла сюда не входит: что она делает с параметром,
 * отсюда не видно, и лишний возврат переменной безопаснее потерянного.
 */
const READING_CALLS = new Set([
    /* Строки, числа, даты. */
    "string", "mkstr", "strlen", "substr", "strset", "strupr", "strlwr",
    "strsubst", "strbrk", "strisnumber", "index", "trim", "ltrim", "rtrim",
    "codefor", "numtostr", "monname", "int", "double", "money", "numeric",
    "decimal", "floor", "abs", "round", "pow", "min", "max", "mod",
    "makedouble", "makemoney", "checkbits", "date", "time", "dttm",
    "dateshift", "valtype", "zerovalue", "ifthenelse", "asize",
    /* Сообщения. */
    "print", "println", "message", "msgbox", "msgboxex", "confwin", "errbox",
    "trace", "runerror", "exit",
    /* SQL и коллекции. */
    ...SQL_RUNNERS, ...SQL_COMMANDS, "sqlparam", "loanssqlparam",
    "makearray", "rsdrecordset", "trsbdataset", "tarray", "existfile",
    "getenv"
]);
/** Методы, чьи аргументы — номер, имя поля или добавляемое значение. */
const READING_METHODS = new Set([
    "value", "execute", "addparam", "additem", "item", "field"
]);

/**
 * Объявления, которые нельзя переносить.
 *
 * VAR сюда не входит: перенос локальной переменной разбирается отдельно, по
 * тому, читают ли её после выделения. Остальное меняет область видимости само
 * по себе — `private array ar1name;` в LN_UNIFORM.mac объявляет модульный
 * массив, и в процедуре он значит уже не то.
 */
const FORBIDDEN_DECLARATIONS = new Set([
    "macro",
    "class",
    "const",
    "file",
    "record",
    "array",
    "local",
    "private"
]);

const LOCAL_KINDS = new Set<number>([
    CompletionItemKind.Variable,
    CompletionItemKind.Constant
]);

export interface IExtractMacroPlan {
    start: number;
    end: number;
    indent: string;
    procedure: RslSymbol;
    /** Параметры в порядке первого появления. */
    parameters: string[];
    /** Переменная, которую процедура возвращает; её может и не быть. */
    returned?: string;
}

export const extractMacroRefactor: IRslRefactor = {
    id: "extract.macro",
    kind: CodeActionKind.RefactorExtract,
    applies: context => prepareExtractMacro(context)
        ? [{ title: "RSL: вынести операторы в процедуру" }]
        : [],
    resolve: context => buildExtractMacro(context)
};

function buildExtractMacro(
    context: IRslRefactorContext
): WorkspaceEdit | undefined {
    const plan = prepareExtractMacro(context);

    if (!plan) {
        return undefined;
    }

    const { module } = context;
    const name = freeRslName(
        "Extracted",
        rslNamesInScope(module, plan.procedure)
    );
    const eol = module.lex.eol || "\n";
    const parameters = plan.parameters.join(", ");
    /*
     * Тело берётся с начала строки, а не с первого токена: иначе первая
     * строка приезжает без отступа, а остальные — со своим.
     */
    const body = module.source.slice(
        plan.start - plan.indent.length,
        plan.end
    );
    const outerIndent = lineIndent(module, plan.procedure.range.start);
    const inner = outerIndent + (context.options.indent || "    ");
    const after = tailOffset(module, plan.procedure);
    const lines = [
        "",
        outerIndent + keyword("Macro", context.options) + " " + name +
            "(" + parameters + ")",
        reindent(body, plan.indent, inner, eol)
    ];

    if (plan.returned) {
        lines.push(
            inner + keyword("return", context.options) + " " +
                plan.returned + ";"
        );
    }

    lines.push(outerIndent + keyword("End", context.options) + ";");

    const call = name + "(" + parameters + ");";

    return singleFileEdit(module, [
        {
            range: rangeInModule(module, plan.start, plan.end),
            newText: plan.returned ? plan.returned + " = " + call : call
        },
        {
            range: rangeInModule(module, after, after),
            newText: lines.join(eol) + eol
        }
    ]);
}

/** Смещение сразу за END процедуры, с начала следующей строки. */
function tailOffset(module: IIndexedModule, procedure: RslSymbol): number {
    const lineBreak = module.source.indexOf("\n", procedure.range.end);

    return lineBreak < 0 ? module.source.length : lineBreak + 1;
}

/** Тот же текст с другим отступом первого уровня. */
function reindent(
    body: string,
    from: string,
    to: string,
    eol: string
): string {
    return body
        .split(/\r?\n/u)
        .map(line => line.startsWith(from) ? to + line.slice(from.length) : line)
        .join(eol);
}

/** Можно ли вынести участок и что для этого передать; иначе undefined. */
export function prepareExtractMacro(
    context: Pick<IRslRefactorContext, "module" | "start" | "end">
): IExtractMacroPlan | undefined {
    const { module } = context;
    const procedure = enclosingRslProcedure(module, context.start);

    if (!procedure || context.end <= context.start) {
        return undefined;
    }

    const bounds = constructSpan(module, context.start, context.end);

    if (
        !bounds ||
        !startsRslLine(module, bounds.start) ||
        /* Выделение обязано лежать в теле процедуры целиком. */
        bounds.start <= procedure.range.start ||
        bounds.end >= procedure.range.end
    ) {
        return undefined;
    }

    const tokens = rslTokensIn(module.syntax.tokens, bounds.start, bounds.end);

    if (tokens.length === 0 || !blocksBalanced(tokens)) {
        return undefined;
    }

    if (tokens.some(token => {
        if (token.kind !== "identifier") {
            return false;
        }

        const word = normalizeIdentifier(token.value);

        return CONTROL_WORDS.has(word) || OWN_PARAMETER_WORDS.has(word) ||
            FORBIDDEN_DECLARATIONS.has(word);
    })) {
        return undefined;
    }

    const locals = localsOf(procedure);
    const declared = new Set(procedure.children
        .filter(child => LOCAL_KINDS.has(child.kind) &&
            child.range.start >= bounds.start && child.range.end <= bounds.end)
        .map(child => normalizeIdentifier(child.name)));
    const inside = classify(tokens, locals, readingProcedures(module));
    const outside = usesOutside(module, procedure, bounds);

    /* Объявленное внутри и читаемое снаружи уехало бы вместе с текстом. */
    for (const name of declared) {
        if (outside.names.has(name)) {
            return undefined;
        }
    }

    const lost = inside.others.filter(({ name, written }) =>
        outside.names.has(name) && (written || outside.assigned.has(name)));

    if (lost.length > 0) {
        const known = namesAround(module, procedure);

        if (lost.some(({ name }) => !known.has(name))) {
            return undefined;
        }
    }

    const parameters: string[] = [];
    let returned: string | undefined;

    for (const name of inside.used) {
        if (declared.has(name)) {
            continue;
        }

        const local = locals.get(name);

        if (!local || local.range.start > bounds.start) {
            /* Не локальная переменная процедуры: глобальное имя видно и там. */
            continue;
        }

        parameters.push(local.name);

        if (!inside.written.has(name) || !outside.needed.has(name)) {
            continue;
        }

        if (returned) {
            /*
             * Двух возвращаемых значений у процедуры не бывает, а ссылочный
             * параметр требует типа, которого здесь взять негде.
             */
            return undefined;
        }

        returned = local.name;
    }

    return {
        start: bounds.start,
        end: bounds.end,
        indent: lineIndent(module, bounds.start),
        procedure,
        parameters,
        returned
    };
}

/** Объявления процедуры по нормализованному имени. */
function localsOf(procedure: RslSymbol): Map<string, RslSymbol> {
    const result = new Map<string, RslSymbol>();

    for (const child of procedure.children) {
        if (LOCAL_KINDS.has(child.kind)) {
            result.set(normalizeIdentifier(child.name), child);
        }
    }

    return result;
}

/**
 * Границы целых конструкций, покрывающих выделение.
 *
 * Конструкция — это оператор или блок целиком: выносить `if` вместе с его
 * телом и `end;` можно, половину `if` — нельзя. Отсюда четыре требования:
 * выделение начинается именем, стоит в начале своей строки, идёт сразу за
 * границей предыдущей конструкции и кончается точкой с запятой.
 *
 * Последние два не формальность. Без них выделение второй строки в
 * `total = a +` / `  b;` прошло бы все прочие проверки и вынесло бы в
 * процедуру огрызок выражения.
 */
function constructSpan(
    module: IIndexedModule,
    start: number,
    end: number
): { start: number; end: number } | undefined {
    const tokens = module.syntax.tokens;
    /* Нижняя граница участка бинарным поиском, а не проходом с начала. */
    const firstIndex = lowerBoundTokenIndex(tokens, start);

    if (firstIndex >= tokens.length) {
        return undefined;
    }

    if (firstIndex < 0) {
        return undefined;
    }

    let lastIndex = -1;

    for (let index = firstIndex; index < tokens.length; index++) {
        if (tokens[index].end <= end) {
            lastIndex = index;
        } else {
            break;
        }
    }

    if (lastIndex < firstIndex) {
        return undefined;
    }

    /* Точка с запятой в выделение могла не попасть: дотянем до неё. */
    while (isSemicolon(tokens[lastIndex + 1])) {
        lastIndex++;
    }

    if (
        tokens[firstIndex].kind !== "identifier" ||
        !isSemicolon(tokens[lastIndex]) ||
        !opensConstruct(tokens[firstIndex - 1])
    ) {
        return undefined;
    }

    return { start: tokens[firstIndex].start, end: tokens[lastIndex].end };
}

function isSemicolon(token: IRslToken | undefined): boolean {
    return !!token && token.kind === "symbol" && token.raw === ";";
}

/** Кончилась ли предыдущая конструкция на этом токене. */
function opensConstruct(token: IRslToken | undefined): boolean {
    if (!token) {
        return true;
    }

    if (token.kind === "symbol") {
        /* `;` завершает оператор, `)` — заголовок блока. */
        return token.raw === ";" || token.raw === ")";
    }

    return token.kind === "identifier" &&
        BLOCK_END.has(normalizeIdentifier(token.value));
}

/** Блоки внутри выделения открыты и закрыты в нём же. */
function blocksBalanced(tokens: readonly IRslToken[]): boolean {
    let depth = 0;

    for (const token of tokens) {
        if (token.kind !== "identifier") {
            continue;
        }

        const word = normalizeIdentifier(token.value);

        if (BLOCK_START.has(word)) {
            depth++;
        } else if (word === "end") {
            depth--;

            if (depth < 0) {
                return false;
            }
        } else if (BLOCK_END.has(word) && depth === 0) {
            /* ELSE или ELIF без своего IF: выделение разрезало ветвление. */
            return false;
        }
    }

    return depth === 0;
}

interface IUsedNames {
    /** Локальные переменные в порядке появления. */
    used: string[];
    /** Те из них, что могли измениться. */
    written: Set<string>;
    /** Имена без объявления в процедуре. */
    others: Array<{ name: string; written: boolean }>;
}

/** Что выделение читает и во что пишет. */
function classify(
    tokens: readonly IRslToken[],
    locals: ReadonlyMap<string, RslSymbol>,
    reading: (name: string, isMember: boolean) => boolean
): IUsedNames {
    const written = new Set<string>();
    const others: IUsedNames["others"] = [];
    const used: string[] = [];
    const seen = new Set<string>();
    /** Для каждой открытой скобки: может ли вызов изменить аргументы. */
    const calls: boolean[] = [];

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const previous = tokens[index - 1];
        const next = tokens[index + 1];

        if (isSymbolToken(token, "(")) {
            calls.push(
                previous?.kind === "identifier"
                    ? !RSL_RESERVED_WORDS.has(
                        normalizeIdentifier(previous.value)
                    ) && !reading(
                        normalizeIdentifier(previous.value),
                        isAfterDot(tokens, index - 1)
                    )
                    : isSymbolToken(previous, ")")
            );
            continue;
        }

        if (isSymbolToken(token, ")")) {
            calls.pop();
            continue;
        }

        if (token.kind !== "identifier" || isAfterDot(tokens, index)) {
            /* Член объекта — другое имя. */
            continue;
        }

        const word = normalizeIdentifier(token.value);
        const assigned = isSymbolToken(next, "=") ||
            isSymbolToken(previous, "@");

        if (!locals.has(word)) {
            others.push({ name: word, written: assigned });
            continue;
        }

        /*
         * Измениться может только переменная, переданная целиком: у
         * `Fill(a + 1)` менять нечего.
         */
        if (assigned || (calls[calls.length - 1] &&
            (isSymbolToken(previous, "(") || isSymbolToken(previous, ",")) &&
            (isSymbolToken(next, ")") || isSymbolToken(next, ",")))) {
            written.add(word);
        }

        if (!seen.has(word)) {
            seen.add(word);
            used.push(word);
        }
    }

    return { used, written, others };
}

const readingByTokens = new WeakMap<
    readonly IRslToken[],
    (name: string, isMember: boolean) => boolean
>();

/**
 * Не меняет ли вызов переданных переменных.
 *
 * Процедуры файла просматриваются один раз: отчёт о качестве примеряет
 * вынос к десяткам блоков.
 */
function readingProcedures(
    module: IIndexedModule
): (name: string, isMember: boolean) => boolean {
    const { tokens } = module.syntax;
    let reading = readingByTokens.get(tokens);

    if (!reading) {
        const changing = new Set<string>();
        const own = new Set<string>();

        for (const child of module.symbolTree.children) {
            if (isRslProcedure(child)) {
                const name = normalizeIdentifier(child.name);

                own.add(name);

                if (referenceParameterIndexes(child.parameterText).size > 0) {
                    changing.add(name);
                }
            }
        }

        for (const token of tokens) {
            const name = token.kind === "identifier" &&
                normalizeIdentifier(token.value) === "setparm" &&
                enclosingRslProcedure(module, token.start)?.name;

            if (name) {
                changing.add(normalizeIdentifier(name));
            }
        }

        reading = (name, isMember) => isMember
            /* Чей это метод, по имени не узнать. */
            ? READING_METHODS.has(name) && !changing.has(name)
            : own.has(name)
                ? !changing.has(name)
                : READING_CALLS.has(name);
        readingByTokens.set(tokens, reading);
    }

    return reading;
}

/** Имена файла и классов вокруг процедуры: видны и из новой процедуры. */
function namesAround(
    module: IIndexedModule,
    procedure: RslSymbol
): Set<string> {
    const result = new Set<string>();
    let scope: RslSymbol | undefined = module.symbolTree;

    while (scope && scope !== procedure) {
        scope.children.forEach(child =>
            result.add(normalizeIdentifier(child.name)));
        scope = scope.children.find(child =>
            child.children.length > 0 &&
            child.range.start <= procedure.range.start &&
            child.range.end >= procedure.range.end);
    }

    return result;
}

interface IOutsideNames {
    /** Встречаются вне выделения. */
    names: Set<string>;
    /** Им там присваивают. */
    assigned: Set<string>;
    /** Их значение ещё понадобится после выделения. */
    needed: Set<string>;
}

/** Имена процедуры вне выделения. */
function usesOutside(
    module: IIndexedModule,
    procedure: RslSymbol,
    bounds: { start: number; end: number }
): IOutsideNames {
    const names = new Set<string>();
    const assigned = new Set<string>();
    const needed = new Set<string>();
    const { tokens } = module.syntax;
    const from = neededFrom(module, procedure, bounds);

    for (
        let at = lowerBoundTokenIndex(tokens, procedure.range.start);
        at < tokens.length && tokens[at].end <= procedure.range.end;
        at++
    ) {
        const token = tokens[at];

        if (
            token.kind !== "identifier" ||
            (token.start >= bounds.start && token.end <= bounds.end)
        ) {
            continue;
        }

        const name = normalizeIdentifier(token.value);

        names.add(name);

        if (isAfterDot(tokens, at)) {
            continue;
        }

        if (isSymbolToken(tokens[at + 1], "=")) {
            assigned.add(name);
        }

        if (token.start >= from) {
            needed.add(name);
        }
    }

    /* Ссылочный параметр виден вызывающему и после возврата. */
    const references = referenceParameterIndexes(procedure.parameterText);

    procedure.children.filter(child => child.isParameter)
        .forEach((child, at) => {
            if (references.has(at)) {
                needed.add(normalizeIdentifier(child.name));
            }
        });

    return { names, assigned, needed };
}

/**
 * С какого места процедуры имя ещё нужно после выделения.
 *
 * Обычно — сразу за ним. Из цикла выполнение возвращается к его началу, а
 * вложенный макрос и GetParm читают переменные не там, где написаны: тогда
 * нужной считается вся процедура.
 */
function neededFrom(
    module: IIndexedModule,
    procedure: RslSymbol,
    bounds: { start: number; end: number }
): number {
    const { tokens } = module.syntax;

    if (procedure.children.some(isRslProcedure) || rslTokensIn(
        tokens, procedure.range.start, procedure.range.end
    ).some(token => token.kind === "identifier" &&
        normalizeIdentifier(token.value) === "getparm")) {
        return procedure.range.start;
    }

    let from = bounds.end;
    let nodes = module.syntax.root.children;

    for (;;) {
        const node = nodes.find(({ start, end }) =>
            start <= bounds.start && bounds.end <= end);

        if (!node || node.start === bounds.start) {
            return from;
        }

        if (node.start >= procedure.range.start && from === bounds.end &&
            (node.kind === "WhileStatement" || node.kind === "ForStatement")) {
            from = node.start;
        }

        nodes = node.children;
    }
}
