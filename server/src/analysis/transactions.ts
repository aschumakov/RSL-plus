import { CompletionItemKind } from "vscode-languageserver";

import {
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../parsing/lexer";
import {
    collectCodeUnits,
    declaredNames,
    openBracketBefore,
    wordOf,
    type ICodeUnit
} from "./codeUnits";
import { RslExecutionFlow } from "./flow/executionFlow";
import { ownNamesOf } from "./flow/ownNames";
import { isCallAt } from "./flow/wordUse";
import { isCallableKind } from "../symbols/rslSymbol";
import type { IIndexedModule, WorkspaceIndex } from "../workspaceIndex";

/**
 * Что происходит с транзакцией внутри макроса.
 *
 * Макрос проходится по порядку выполнения, и для каждой точки известно, какой
 * может быть транзакция. Открытой она считается, только если открыта на любом
 * пути. Если макрос сам ничего не закрывает, это делает вызывающий, и
 * судить не о чем; неизвестна она и после вызова, который мог закрыть
 * транзакцию за макрос.
 */

/* Какой может быть транзакция: набор битов. */
const CLOSED = 1;
const OPEN = 2;
const UNKNOWN = 4;

const BEGIN = "begintrans";
const FINISH = new Set(["committrans", "rollbacktrans"]);
/** Вызов с таким именем мог закончить транзакцию. */
const FINISHING_NAME = /commit|rollback/iu;
/**
 * То же о строке: команда SQL, вызов процедуры базы либо имя макроса целиком.
 * Сообщение `"commit later"` транзакцию не закроет.
 * Строка, которую показывают или сравнивают, не выполняется вовсе: см.
 * isExecutedText.
 */
const FINISHING_TEXT = new RegExp(
    [
        "(?:^|;|\\b(?:begin|then|else|loop)\\b)\\s*(?:commit|rollback)" +
            "(?:\\s+(?:work|to)\\b[^;]*)?\\s*(?:;|$)",
        "^[\\w.:]*(?:commit|rollback)\\w*$",
        "(?:commit|rollback)\\w*\\s*\\("
    ].join("|"),
    "iu"
);
/** Эти вызовы только показывают свой текст. */
const SHOWS_TEXT = new Set([
    "msgbox", "msgboxex", "confwin", "errbox", "errprint", "message", "print",
    "println", "trace", "initprogress", "useprogress", "begaction",
    "changeaction", "runerror"
]);
/** Спросили, открыта ли транзакция: в ветке «нет» она уже закрыта. */
const ASKS = "isintrans";
/** Показывают окно и ждут человека либо другую программу. */
const WAITS = new Set([
    "msgbox", "msgboxex", "confwin", "errbox", "showrscomerror",
    "getint", "getdouble", "getmoney", "getnumeric", "getstring",
    "getstringr", "gettime", "getdate", "gettrue",
    "rundialog", "runscroll", "runmenu", "menu", "selectfile", "selectfolder",
    "viewfile", "run"
]);

/** Выход из макроса с открытой транзакцией. */
export interface IRslTransactionLeak {
    /** RETURN, EXIT или END макроса. */
    token: IRslToken;
    /** Её BeginTrans. */
    began: IRslToken;
}

export function findTransactionLeaks(
    module: IIndexedModule,
    /** Без него `Exit` из подключённого модуля считается встроенным. */
    index?: WorkspaceIndex
): IRslTransactionLeak[] {
    const { tokens, root } = module.syntax;

    /* Транзакции открывают в четырёх файлах из ста. */
    if (!tokens.some(token => wordOf(token) === BEGIN)) {
        return [];
    }

    const units = collectCodeUnits(module, root)
        .filter(unit => unit.kind === "macro");
    const fields = fieldNamesOf(module);
    const finishing = finishingMacros(units, fields);

    const begins = ({ tokens: own }: ICodeUnit): boolean =>
        own.some((token, at) => wordOf(token) === BEGIN && isCallAt(own, at));
    const finishes = ({ tokens: own }: ICodeUnit): boolean =>
        own.some((token, at) => FINISH.has(wordOf(token)) && isCallAt(own, at));
    /*
     * Lock открыл транзакцию и вернулся, закроет её UnLock того же класса:
     * кто кого позовёт, решает вызывающий. У такого Lock своё закрытие —
     * только на случай ошибки.
     */
    const opensOnly = ({ tokens: own }: ICodeUnit): boolean => {
        const failure = own.findIndex(token => wordOf(token) === "onerror");

        return failure >= 0 && !own.some((token, at) => at < failure &&
            FINISH.has(wordOf(token)) && isCallAt(own, at));
    };
    const paired = new Set(units
        .filter(unit => finishes(unit) && !begins(unit))
        .map(classOf));

    paired.delete("");

    return units
        .filter(unit => begins(unit) && finishes(unit) &&
            !(paired.has(classOf(unit)) && opensOnly(unit)))
        .flatMap(unit => new TransactionFlow(
            module, unit, withoutVariables(finishing, unit), fields,
            undefined, undefined, index
        ).leaks());
}

/** `Класс` у метода `Класс.Метод`; у обычного макроса пусто. */
function classOf({ name }: ICodeUnit): string {
    return name.slice(0, Math.max(0, name.lastIndexOf(".")));
}

/** Ожидание внутри открытой транзакции. */
export interface IRslTransactionWait {
    /** Вызов, который ждёт сам либо через другие макросы файла. */
    token: IRslToken;
    direct: boolean;
}

/**
 * Где макрос ждёт человека, не закрыв транзакцию.
 *
 * Пока окно открыто, изменённые строки заблокированы для остальных. Это
 * вопрос качества, а не ошибка, поэтому в Problems его нет.
 */
export function findTransactionWaits(
    module: IIndexedModule,
    index?: WorkspaceIndex
): (unit: ICodeUnit) => IRslTransactionWait[] {
    let macros: {
        fields: ReadonlySet<string>;
        finishing: Set<string>;
        windows: Set<string>;
        waiting: Set<string>;
    } | undefined;

    return unit => {
        if (
            unit.kind !== "macro" ||
            !unit.tokens.some(token => wordOf(token) === BEGIN)
        ) {
            return [];
        }

        if (!macros) {
            const units = collectCodeUnits(module, module.syntax.root)
                .filter(({ kind }) => kind === "macro");

            /* Свой макрос Run или GetDate закрывает встроенный. */
            const windows = new Set(WAITS);

            units.forEach(({ node }) =>
                windows.delete(normalizeIdentifier(node.name || "")));
            const fields = fieldNamesOf(module);

            macros = {
                fields,
                finishing: finishingMacros(units, fields),
                windows,
                waiting: callersOf(units, tokens =>
                    tokens.some((_, at) => isCallOf(windows, tokens, at)))
            };
        }

        const flow = new TransactionFlow(
            module,
            unit,
            withoutVariables(macros.finishing, unit),
            macros.fields,
            macros.windows,
            macros.waiting,
            index
        );

        flow.leaks();
        return [...flow.waits.values()];
    };
}

function isCallOf(
    names: ReadonlySet<string>,
    tokens: readonly IRslToken[],
    at: number
): boolean {
    return names.has(wordOf(tokens[at])) &&
        isSymbolToken(tokens[at + 1], "(") && !isAfterDot(tokens, at);
}

/** Макросы файла, которые закрывают транзакцию сами или через другие. */
function finishingMacros(
    units: readonly ICodeUnit[],
    fields: ReadonlySet<string>
): Set<string> {
    return callersOf(units, tokens =>
        tokens.some((_, at) => mayFinish(tokens, at, fields)));
}

/**
 * Поля классов файла: `doc.CommitDate` с ними транзакцию не закрывает.
 *
 * Имя, которое есть и у метода, полем не считается: чей это член, по одному
 * имени не узнать.
 */
function fieldNamesOf(module: IIndexedModule): ReadonlySet<string> {
    const members = module.symbolTree.children
        .filter(({ kind }) => kind === CompletionItemKind.Class)
        .flatMap(({ children }) => children);
    const methods = new Set(members
        .filter(({ kind }) => isCallableKind(kind))
        .map(({ name }) => normalizeIdentifier(name)));

    return new Set(members
        .filter(({ isParameter }) => !isParameter)
        .map(({ name }) => normalizeIdentifier(name))
        .filter(name => !methods.has(name)));
}

/** Член объекта, который здесь пишут или который заведомо не метод. */
function isFieldAt(
    tokens: readonly IRslToken[],
    at: number,
    fields: ReadonlySet<string>
): boolean {
    return isAfterDot(tokens, at) && !isSymbolToken(tokens[at + 1], "(") &&
        (isSymbolToken(tokens[at + 1], "=") || fields.has(wordOf(tokens[at])));
}

/**
 * Имена макросов с этим признаком и всех, кто их вызывает.
 *
 * Сначала строится «кого кто вызывает», затем признак расходится по этим
 * связям: каждая проходится один раз, в каком бы порядке ни стояли макросы.
 */
function callersOf(
    units: readonly ICodeUnit[],
    matches: (tokens: readonly IRslToken[]) => boolean
): Set<string> {
    const nameOf = ({ node }: ICodeUnit): string =>
        normalizeIdentifier(node.name || "");
    const callers = new Map<string, Set<string>>(
        units.map(unit => [nameOf(unit), new Set()])
    );
    const found = new Set<string>();

    for (const unit of units) {
        const name = nameOf(unit);

        if (matches(unit.tokens)) {
            found.add(name);
        }

        let variables: ReadonlySet<string> | undefined;

        for (const token of unit.tokens) {
            const word = wordOf(token);
            const known = callers.get(word);

            if (known && !known.has(name)) {
                variables = variables || declaredNames(unit.node);

                if (!variables.has(word)) {
                    known.add(name);
                }
            }
        }
    }

    /* Set обходит и то, что добавлено по ходу. */
    for (const name of found) {
        callers.get(name)?.forEach(caller => found.add(caller));
    }

    return found;
}

function mayFinish(
    tokens: readonly IRslToken[],
    at: number,
    fields: ReadonlySet<string>
): boolean {
    const token = tokens[at];

    return token.kind === "string"
        ? FINISHING_TEXT.test(token.raw.slice(1, -1)) &&
            isExecutedText(tokens, at)
        : token.kind === "identifier" && FINISHING_NAME.test(token.raw) &&
            !isFieldAt(tokens, at, fields) &&
            /* `commitDate` — просто переменная. */
            (isSymbolToken(tokens[at + 1], "(") || isAfterDot(tokens, at) ||
                isSymbolToken(tokens[at - 1], "@"));
}

/** Может ли эта строка попасть в базу, а не только на экран. */
function isExecutedText(tokens: readonly IRslToken[], at: number): boolean {
    if (isComparison(tokens[at - 1]) || isComparison(tokens[at + 1])) {
        return false;
    }

    for (
        let open = openBracketBefore(tokens, at);
        open >= 0;
        open = openBracketBefore(tokens, open)
    ) {
        if (SHOWS_TEXT.has(wordOf(tokens[open - 1])) &&
            !isAfterDot(tokens, open - 1)) {
            return false;
        }
    }

    return true;
}

function isComparison(token: IRslToken | undefined): boolean {
    return isSymbolToken(token, "==") || isSymbolToken(token, "!=");
}

/** Без переменных с такими же именами: `done = 1` ничего не вызывает. */
function withoutVariables(
    names: ReadonlySet<string>,
    { node, tokens }: ICodeUnit
): ReadonlySet<string> {
    if (!tokens.some(token => names.has(wordOf(token)))) {
        return names;
    }

    const variables = declaredNames(node);

    return new Set([...names].filter(name => !variables.has(name)));
}

class TransactionFlow extends RslExecutionFlow<number> {
    readonly waits = new Map<IRslToken, IRslTransactionWait>();
    private result = new Map<IRslToken, IRslTransactionLeak>();
    private began: IRslToken | undefined;

    constructor(
        module: IIndexedModule,
        unit: ICodeUnit,
        private readonly finishing: ReadonlySet<string>,
        private readonly fields: ReadonlySet<string>,
        private readonly windows: ReadonlySet<string> = new Set(),
        private readonly waiting: ReadonlySet<string> = new Set(),
        index?: WorkspaceIndex
    ) {
        super(unit.tokens, ownNamesOf(module, unit, index));
    }

    leaks(): IRslTransactionLeak[] {
        /*
         * Что открыто до вызова, макросу неизвестно, но и не его забота. В
         * ONERROR попадают из любого места: там судить не о чем.
         */
        this.run(CLOSED);

        return [...this.result.values()];
    }

    protected join(left: number, right: number): number {
        return left | right;
    }

    protected same(left: number, right: number): boolean {
        return left === right;
    }

    protected attempt(): () => void {
        const known = new Map(this.result);

        return () => {
            this.result = known;
        };
    }

    /** Что стало с транзакцией после текущего слова. */
    protected word(state: number, token: IRslToken): number {
        const word = this.wordHere();

        if (isFieldAt(this.tokens, this.at, this.fields)) {
            return state;
        }

        if (state === OPEN && this.windows.size > 0) {
            const direct = isCallOf(this.windows, this.tokens, this.at);

            if (direct || isCallOf(this.waiting, this.tokens, this.at)) {
                this.waits.set(token, { token, direct });
            }
        }

        const called = (word === BEGIN || FINISH.has(word)) &&
            isCallAt(this.tokens, this.at);

        if (called && word === BEGIN) {
            this.began = token;
            return OPEN;
        }

        return called
            ? CLOSED
            : word === ASKS ||
                mayFinish(this.tokens, this.at, this.fields) ||
                (this.finishing.has(word) &&
                    /* Необъявленная переменная с именем макроса. */
                    !isSymbolToken(this.tokens[this.at + 1], "="))
                ? UNKNOWN
                : state;
    }

    protected leave(state: number, token: IRslToken): void {
        if (state === OPEN && this.began) {
            this.result.set(token, { token, began: this.began });
        }
    }
}
