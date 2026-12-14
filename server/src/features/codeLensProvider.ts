import { CompletionItemKind, type CodeLens, type Command } from "vscode-languageserver";

import { normalizeIdentifier } from "../lexer";
import type { RslSymbol } from "../symbols/rslSymbol";
import type { IIndexedModule } from "../workspaceIndex";
import type { RslReferenceGraph } from "../analysis/referenceGraph";
import { positionAtOffset } from "../core/documentPosition";
import { uriKey } from "../core/identity/uriKey";

/**
 * Строка над объявлением: сколько раз его используют.
 *
 * По всему проекту — из графа ссылок, который сервер считает в фоне. Обычный
 * поиск здесь не годится: одно объявление стоит ему от 40 мс до 3,4 с, а
 * редактор спрашивает сразу все объявления файла. Пока граф не посчитан,
 * счёт идёт по одному файлу, и строка так и говорит.
 *
 * Сама строка выключена по умолчанию: постоянный текст над каждым Macro мешает
 * читать код тем, кто его не просил.
 */

const LENS_KINDS = new Set<number>([
    CompletionItemKind.Function,
    CompletionItemKind.Method,
    CompletionItemKind.Class
]);

export const RSL_SHOW_REFERENCES_COMMAND = "rsl.showReferences";
export const RSL_SHOW_CALL_HIERARCHY_COMMAND = "rsl.showCallHierarchy";

/** Объявления, над которыми имеет смысл строка. */
function lensTargets(module: IIndexedModule): RslSymbol[] {
    const result: RslSymbol[] = [];

    const visit = (symbol: RslSymbol): void => {
        for (const child of symbol.children) {
            if (LENS_KINDS.has(child.kind)) {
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
 * `Handle` этого файла — разные имена.
 */
function occurrencesByName(
    module: IIndexedModule
): Map<string, number[]> {
    const tokens = module.syntax.tokens;
    const result = new Map<string, number[]>();

    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];

        if (token.kind !== "identifier") {
            continue;
        }

        const previous = tokens[index - 1];

        if (
            previous &&
            previous.kind === "symbol" &&
            previous.raw === "." &&
            previous.end === token.start
        ) {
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
 * строка позволить себе не может: точный проектный ответ на одно объявление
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
        if (
            offset >= symbol.selectionRange.start &&
            offset < symbol.selectionRange.end
        ) {
            /* Само объявление использованием не считается. */
            continue;
        }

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
 * Использования по всему проекту; undefined — не найдено ни одного.
 *
 * Свой файл берётся из открытой модели: в нём могут быть несохранённые
 * правки. Методы по имени в тексте не сосчитать, за них отвечает граф.
 */
function projectTitle(
    module: IIndexedModule,
    symbol: RslSymbol,
    inFile: number,
    graph: RslReferenceGraph
): string | undefined {
    const own = uriKey(module.uri);
    const files = new Set<string>();
    let outside = 0;
    let inside = 0;

    for (const link of graph.linksTo(module.uri, symbol.id)) {
        const key = uriKey(link.uri);

        if (key === own) {
            inside++;
        } else {
            outside++;
            files.add(key);
        }
    }

    const ownUses = Math.max(inFile, inside);
    const uses = outside + ownUses;

    return uses > 0
        ? "использований в проекте: " + uses + ", файлов: " +
            (files.size + (ownUses > 0 ? 1 : 0))
        : undefined;
}

/**
 * Точку входа зовёт само ядро RS-Bank, и по проекту этого не видно.
 * Имя может стоять и там, где вызов не распознать: в строке или в Exec.
 */
function unusedTitle(mentions: number | undefined): string {
    if (mentions === undefined) {
        return "вызовов не найдено";
    }

    return mentions === 0
        ? "из проекта не вызывается"
        : "вызовов не найдено, имя есть ещё в файлах: " + mentions;
}

export function buildRslCodeLenses(
    module: IIndexedModule,
    /** Сверенный граф ссылок, если он есть. */
    graph?: RslReferenceGraph
): CodeLens[] {
    const targets = lensTargets(module);

    if (targets.length === 0) {
        return [];
    }

    /* Двоичный поиск владельца требует порядка по началу области. */
    const procedures = targets
        .filter(item => item.kind !== CompletionItemKind.Class)
        .sort((left, right) => left.range.start - right.range.start);
    const occurrences = occurrencesByName(module);
    const result: CodeLens[] = [];
    const unused: { name: string; command: Command }[] = [];

    for (const symbol of targets) {
        const position = positionAtOffset(
            module.lex.lineStarts,
            symbol.selectionRange.start
        );
        const range = { start: position, end: position };
        const counts = countInFile(symbol, occurrences, procedures);
        const argument = [module.uri, position];

        const inProject = graph &&
            projectTitle(module, symbol, counts.uses, graph);
        const command: Command = {
            title: inProject ?? (graph
                ? unusedTitle(0)
                : counts.uses === 0
                    ? "в этом файле не встречается"
                    : "вхождений в файле: " + counts.uses +
                        (counts.callers > 0
                            ? ", процедур: " + counts.callers
                            : "")),
            command: RSL_SHOW_REFERENCES_COMMAND,
            arguments: argument
        };

        if (graph && !inProject && !symbol.isPrivate) {
            unused.push({ name: symbol.name, command });
        }

        result.push({ range, command });
        result.push({
            range,
            command: {
                title: "кто вызывает",
                command: RSL_SHOW_CALL_HIERARCHY_COMMAND,
                arguments: argument
            }
        });
    }

    const mentions = graph?.mentionsElsewhere(
        module.uri, unused.map(item => normalizeIdentifier(item.name))
    );

    unused.forEach((item, at) => {
        item.command.title = unusedTitle(mentions?.[at]);
    });

    return result;
}
