import { CompletionItemKind } from "vscode-languageserver";

import { uriKey } from "../core/identity/uriKey";
import { isRslStepEntry, STEP_ENTRY_NOTE } from "../language/operationSteps";
import { isAfterDot, normalizeIdentifier } from "../parsing/lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";
import type { RslProjectLinks } from "./projectLinks";

/**
 * Сколько раз используют каждое объявление файла и какие — ни разу.
 *
 * Один ответ на двоих: его показывают строка над объявлением в редакторе и
 * запрос «что в файле не используется».
 */
export interface IRslUsage {
    symbol: RslSymbol;
    uses: number;
    /** В скольких процедурах этого файла. */
    callers: number;
    /** В скольких файлах проекта; undefined — считали только свой. */
    files?: number;
    /** Вызовов нет: что об этом сказать. */
    unused?: string;
    /** Имени нет больше нигде, даже в строках. */
    certain?: boolean;
}

const USAGE_KINDS = new Set<number>([
    CompletionItemKind.Function,
    CompletionItemKind.Method,
    CompletionItemKind.Class
]);

export function findRslUsages(
    module: IIndexedModule,
    /** Ссылки проекта, если граф сверен. */
    links?: RslProjectLinks,
    /**
     * Свой файл считать по графу, а не по вхождениям имени: `Save` в
     * классе One — не вызов Two.Save. Годится, когда граф построен по тому
     * же тексту файла: так у запроса «что не используется».
     */
    exact = false
): IRslUsage[] {
    const targets = usageTargets(module);

    if (targets.length === 0) {
        return [];
    }

    /* Двоичный поиск владельца требует порядка по началу области. */
    const procedures = targets
        .filter(item => item.kind !== CompletionItemKind.Class)
        .sort((left, right) => left.range.start - right.range.start);
    const occurrences = occurrencesByName(module, targets);
    const result = targets.map((symbol): IRslUsage => {
        const inFile = countInFile(symbol, occurrences, procedures);

        return {
            symbol,
            ...inFile,
            ...links && countInProject(
                module, symbol, inFile.uses, links, exact
            )
        };
    });

    if (links) {
        explainUnused(module, result.filter(item => item.uses === 0), links);
    }

    return result;
}

/**
 * Точку входа зовёт само ядро RS-Bank, и по проекту этого не видно.
 * Имя может стоять и там, где вызов не распознать: в строке, в Exec или
 * после точки у объекта неизвестного типа.
 */
function explainUnused(
    module: IIndexedModule,
    unused: readonly IRslUsage[],
    links: RslProjectLinks
): void {
    if (unused.length === 0) {
        return;
    }

    const names = unused.map(({ symbol }) => normalizeIdentifier(symbol.name));
    const elsewhere = links.graph.mentionsElsewhere(module.uri, names);
    const here = hiddenNames(module, new Set(names));

    unused.forEach((item, at) => {
        const { isPrivate, kind } = item.symbol;

        if (
            kind === CompletionItemKind.Function && !isPrivate &&
            isRslStepEntry(item.symbol.name)
        ) {
            item.unused = "вызовов не найдено; " + STEP_ENTRY_NOTE;
            return;
        }

        /* Приватный метод зовут и наследники из других файлов. */
        const files = isPrivate && kind !== CompletionItemKind.Method
            ? 0 : elsewhere?.[at];

        if (files === undefined) {
            item.unused = "вызовов не найдено";
        } else if (files > 0) {
            item.unused = "вызовов не найдено, имя есть ещё в файлах: " + files;
        } else if (here.has(names[at])) {
            item.unused = "вызовов не найдено, имя есть в этом файле " +
                "в строке или после точки";
        } else {
            item.unused = "из проекта не вызывается";
            item.certain = true;
        }
    });
}

const WORD = /[\p{L}\p{N}_]+/gu;

/** Имена, которые стоят в строке или после точки. */
function hiddenNames(
    module: IIndexedModule,
    names: ReadonlySet<string>
): Set<string> {
    const { tokens } = module.syntax;
    const result = new Set<string>();

    tokens.forEach((token, at) => {
        const words = token.kind === "string"
            ? token.value.match(WORD) || []
            : token.kind === "identifier" && isAfterDot(tokens, at)
                ? [token.value]
                : [];

        for (const word of words) {
            const name = normalizeIdentifier(word);

            if (names.has(name)) {
                result.add(name);
            }
        }
    });

    return result;
}

/** Процедуры, методы и классы файла. */
function usageTargets(module: IIndexedModule): RslSymbol[] {
    const result: RslSymbol[] = [];

    const visit = (symbol: RslSymbol): void => {
        for (const child of symbol.children) {
            if (USAGE_KINDS.has(child.kind)) {
                result.push(child);
            }

            visit(child);
        }
    };

    visit(module.symbolTree);

    return result;
}

/**
 * Вхождения каждого имени — одним проходом по файлу.
 *
 * Считать их отдельно для каждого объявления значит пройти файл столько раз,
 * сколько в нём объявлений. На printdog.mac — 443 КБ, 141 объявление — это
 * было 134 мс непрерывной занятости потока на одну строку состояния.
 * Обращение к члену объекта сюда не попадает: `doc.Handle` и процедура
 * `Handle` этого файла — разные имена. Само объявление — не использование, в
 * том числе одноимённого метода соседнего класса.
 */
function occurrencesByName(
    module: IIndexedModule,
    targets: readonly RslSymbol[]
): Map<string, number[]> {
    const declared = new Set(targets.map(item => item.selectionRange.start));
    const tokens = module.syntax.tokens;
    const result = new Map<string, number[]>();

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "identifier") {
            continue;
        }

        if (isAfterDot(tokens, index) || declared.has(token.start)) {
            continue;
        }

        const name = normalizeIdentifier(token.value);
        const found = result.get(name);

        if (found) {
            found.push(token.start);
        } else {
            result.set(name, [token.start]);
        }
    }

    return result;
}

/** Процедура, внутри которой лежит смещение; двоичный поиск по началам. */
function ownerAt(
    procedures: readonly RslSymbol[],
    offset: number
): RslSymbol | undefined {
    let left = 0;
    let right = procedures.length - 1;
    let found: RslSymbol | undefined;

    while (left <= right) {
        const middle = (left + right) >>> 1;

        if (procedures[middle].range.start <= offset) {
            found = procedures[middle];
            left = middle + 1;
        } else {
            right = middle - 1;
        }
    }

    return found && offset <= found.range.end ? found : undefined;
}

const LOCAL_KINDS = new Set<number>([
    CompletionItemKind.Variable,
    CompletionItemKind.Constant
]);

/** Объявляет ли процедура своё имя с таким же написанием. */
function shadows(procedure: RslSymbol, name: string): boolean {
    return procedure.children.some(child =>
        LOCAL_KINDS.has(child.kind) &&
        normalizeIdentifier(child.name) === name);
}

/**
 * Сколько раз имя встречается в файле и в скольких процедурах.
 *
 * Вхождения в процедурах, объявивших своё имя с тем же написанием, не
 * считаются: там это имя значит переменную, а не процедуру. Без этого
 * `Var Foo = 1; Foo = 2; return Foo;` внутри чужой процедуры показывалось
 * как три использования процедуры Foo.
 *
 * Разрешать каждое вхождение резолвером было бы точнее, но именно этого
 * строка над объявлением позволить себе не может: точный проектный ответ на одно объявление
 * стоит от 40 мс до 3,4 с, а строка запрашивается сразу для всех видимых.
 * Поэтому и в заголовке написано «вхождений», а не «ссылок».
 */
function countInFile(
    symbol: RslSymbol,
    occurrences: ReadonlyMap<string, number[]>,
    procedures: readonly RslSymbol[]
): { uses: number; callers: number } {
    const name = normalizeIdentifier(symbol.name);
    const found = occurrences.get(name) || [];
    const owners = new Set<RslSymbol>();
    let uses = 0;

    for (const offset of found) {
        const owner = ownerAt(procedures, offset);

        if (owner && owner !== symbol && shadows(owner, name)) {
            continue;
        }

        uses++;

        if (owner && owner !== symbol) {
            owners.add(owner);
        }
    }

    return { uses, callers: owners.size };
}

/**
 * Использования по всему проекту.
 *
 * Свой файл берётся из открытой модели: в нём могут быть несохранённые
 * правки. Методы по имени в тексте не сосчитать, за них отвечает граф.
 */
function countInProject(
    module: IIndexedModule,
    symbol: RslSymbol,
    inFile: number,
    links: RslProjectLinks,
    exact: boolean
): { uses: number; files: number } {
    const own = uriKey(module.uri);
    const files = new Set<string>();
    let outside = 0;
    let inside = 0;

    for (const link of links.to(module.uri, symbol.id)) {
        const key = uriKey(link.uri);

        if (key === own) {
            inside++;
        } else {
            outside++;
            files.add(key);
        }
    }

    /*
     * Вхождения имени — оценка сверху: одноимённый метод другого класса и
     * переменная тоже в них попадают. Строке над объявлением её хватает,
     * запросу «что не используется» — нет.
     */
    const ownUses = exact ? inside : Math.max(inFile, inside);

    return {
        uses: outside + ownUses,
        files: files.size + (ownUses > 0 ? 1 : 0)
    };
}
