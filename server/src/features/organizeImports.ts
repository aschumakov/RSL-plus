import type { TextEdit } from "vscode-languageserver";

import type { IIndexedModule } from "../workspaceIndex";
import {
    collectRslImports,
    importKey,
    rslImportRuns,
    type IRslImportDeclaration,
    type IRslImportItem
} from "./importModel";

import { rangeInModule } from "../core/documentPosition";
/**
 * Перестройка секции Import.
 *
 * Четыре действия строятся одним и тем же способом: модель секции меняется в
 * памяти, а потом сравнивается с исходным текстом. Так «отсортировать»,
 * «удалить лишние» и «добавить недостающие» складываются в одну правку без
 * пересчёта смещений друг за другом.
 *
 * Чего действия не делают. Не переставляют объявление через комментарий или
 * пустую строку — автор поставил их осмысленно. Не переписывают элемент: как
 * записан путь, так он и остаётся. Не удаляют ничего, пока хоть один Import
 * файла не разрешился: неизвестный модуль мог объявлять как раз то имя, по
 * которому мы считаем соседний импорт лишним.
 */

/** Что делать с секцией. */
export interface IRslOrganizeImportsPlan {
    /** Отсортировать элементы и объявления, убрать повторы. */
    sort?: boolean;
    /** Только убрать повторы: порядок загрузки модулей от этого не меняется. */
    dedupe?: boolean;
    /** Убрать элементы этих модулей; ключи — importKey. */
    remove?: ReadonlySet<string>;
    /** Добавить эти модули; текст пишется как есть. */
    add?: readonly string[];
}

/** Рабочая копия объявления: список элементов можно менять. */
interface IWorkingDeclaration {
    items: IRslImportItem[];
    /** Синтезированное объявление: в исходном тексте его нет. */
    prefix: string;
    indent: string;
}

export function planRslImports(
    module: IIndexedModule,
    plan: IRslOrganizeImportsPlan
): TextEdit[] {
    const declarations = collectRslImports(module);

    if (declarations.length === 0) {
        return plan.add && plan.add.length > 0
            ? [insertFirstImports(module, plan.add)]
            : [];
    }

    const runs = rslImportRuns(module, declarations);
    const inRun = new Set(runs.flat());
    const edits: TextEdit[] = [];
    const seen = new Set<string>();

    /*
     * Повторы снимаются по всему файлу и в порядке чтения: первый остаётся.
     * Считать их внутри объявления значило бы оставить второй `Import utils;`
     * строкой ниже.
     */
    for (const declaration of declarations) {
        for (const item of declaration.items) {
            if ((plan.sort || plan.dedupe) && seen.has(item.key)) {
                item.key = DUPLICATE;
            } else {
                seen.add(item.key);
            }
        }
    }

    /* Объявления вне групп: у них правится только список элементов. */
    for (const declaration of declarations) {
        if (inRun.has(declaration)) {
            continue;
        }

        if (!declaration.rebuildable) {
            edits.push(...cutItems(module, declaration, plan));

            continue;
        }

        const edit = rewriteItems(module, declaration, plan);

        if (edit) {
            edits.push(edit);
        }
    }

    const additions = (plan.add || []).filter(
        name => !seen.has(importKey(name))
    );
    const lastRun = runs.length > 0 ? runs[runs.length - 1] : undefined;

    for (const run of runs) {
        const edit = rewriteRun(
            module,
            run,
            plan,
            run === lastRun ? additions : []
        );

        if (edit) {
            edits.push(edit);
        }
    }

    if (additions.length > 0 && !lastRun) {
        edits.push(insertAfter(module, declarations, additions));
    }

    return edits.sort((left, right) =>
        left.range.start.line - right.range.start.line ||
        left.range.start.character - right.range.start.character);
}

/** Ключ, который заведомо не совпадёт ни с одним модулем. */
const DUPLICATE = "\0duplicate";

/**
 * Объявление, которое нельзя собрать заново.
 *
 * Многострочное или с комментарием внутри: его порядок не меняется, а лишний
 * элемент вырезается вместе со своей запятой прямо в тексте. Так и разметка
 * автора остаётся на месте, и «удалить неиспользуемые» работает.
 */
function cutItems(
    module: IIndexedModule,
    declaration: IRslImportDeclaration,
    plan: IRslOrganizeImportsPlan
): TextEdit[] {
    const items = declaration.items;
    const dropped = items.map(item => !keptItems([item], plan).length);

    if (!dropped.includes(true)) {
        return [];
    }

    if (!dropped.includes(false)) {
        return declaration.semicolon < 0
            ? []
            : [{
                range: rangeInModule(
                    module,
                    declaration.start,
                    declaration.semicolon + 1
                ),
                newText: ""
            }];
    }

    const edits: TextEdit[] = [];

    const cut = (from: number, to: number): boolean => {
        if (hasComment(module, from, to)) {
            return false;
        }

        edits.push({ range: rangeInModule(module, from, to), newText: "" });

        return true;
    };

    /*
     * Соседние лишние элементы вырезаются одним куском: порознь последний
     * забирал бы запятую, которую уже забрал предпоследний, и редактор
     * отклонял бы пересекающиеся правки.
     */
    for (let first = 0; first < items.length; first++) {
        if (!dropped[first]) {
            continue;
        }

        let last = first;

        while (dropped[last + 1]) {
            last++;
        }

        const next = items[last + 1];

        /* Кусок уносит запятую за собой, а в конце списка — перед собой. */
        if (!cut(
            next ? items[first].start : items[first - 1].end,
            next ? next.start : items[last].end
        )) {
            /* Внутри комментарий: по одному, кроме последнего в списке. */
            for (let at = first; at <= last && items[at + 1]; at++) {
                cut(items[at].start, items[at + 1].start);
            }
        }

        first = last;
    }

    return edits;
}

function hasComment(
    module: IIndexedModule,
    from: number,
    to: number
): boolean {
    return module.lex.tokens.some(token =>
        token.kind === "comment" && token.start >= from && token.end <= to);
}

/** Список элементов одного объявления, стоящего не отдельной строкой. */
function rewriteItems(
    module: IIndexedModule,
    declaration: IRslImportDeclaration,
    plan: IRslOrganizeImportsPlan
): TextEdit | undefined {
    const kept = keptItems(declaration.items, plan);

    if (kept.length === 0) {
        /*
         * Единственное объявление на строке с чужим текстом. Убирается само
         * объявление вместе с точкой с запятой, остальное на строке остаётся.
         */
        if (declaration.semicolon < 0 || !removing(plan)) {
            return undefined;
        }

        return {
            range: rangeInModule(
                module,
                declaration.start,
                declaration.semicolon + 1
            ),
            newText: ""
        };
    }

    const ordered = plan.sort ? sortItems(kept) : kept;
    const text = ordered.map(item => item.text).join(", ");
    const from = declaration.items[0].start;
    const to = declaration.items[declaration.items.length - 1].end;

    return module.source.slice(from, to) === text
        ? undefined
        : { range: rangeInModule(module, from, to), newText: text };
}

/**
 * Целая группа объявлений: их можно и переставить, и удалить строкой.
 *
 * Группа переписывается целиком одной правкой — иначе удаление строки и
 * перестановка соседней спорили бы за одни и те же смещения.
 */
function rewriteRun(
    module: IIndexedModule,
    run: readonly IRslImportDeclaration[],
    plan: IRslOrganizeImportsPlan,
    additions: readonly string[]
): TextEdit | undefined {
    const working: IWorkingDeclaration[] = [];

    for (const declaration of run) {
        const kept = keptItems(declaration.items, plan);

        if (kept.length === 0) {
            continue;
        }

        working.push({
            items: plan.sort ? sortItems(kept) : kept,
            prefix: declaration.prefix,
            indent: declaration.indent
        });
    }

    const sample = run[0];

    for (const name of additions) {
        working.push({
            items: [{
                start: -1,
                end: -1,
                name,
                text: name,
                key: importKey(name)
            }],
            prefix: sample.prefix,
            indent: sample.indent
        });
    }

    if (plan.sort) {
        /*
         * Устойчивость важнее краткости: у объявления с несколькими элементами
         * ключом служит первый, а равные ключи сохраняют исходный порядок.
         */
        const order = new Map(working.map((item, at) => [item, at]));

        working.sort((left, right) =>
            compareKeys(left.items[0].key, right.items[0].key) ||
            (order.get(left) || 0) - (order.get(right) || 0));
    }

    const eol = module.lex.eol || "\n";
    const text = working
        .map(item => item.indent + item.prefix +
            item.items.map(entry => entry.text).join(", ") + ";")
        .join(eol);
    const from = run[0].lineStart;
    const to = run[run.length - 1].lineEnd;

    if (module.source.slice(from, to) === text) {
        return undefined;
    }

    if (working.length === 0) {
        /* Группа исчезла целиком: убирается вместе со своим переводом строки. */
        return {
            range: rangeInModule(module, from, lineBreakAfter(module, to)),
            newText: ""
        };
    }

    return { range: rangeInModule(module, from, to), newText: text };
}

function keptItems(
    items: readonly IRslImportItem[],
    plan: IRslOrganizeImportsPlan
): IRslImportItem[] {
    return items.filter(item =>
        item.key !== DUPLICATE &&
        !(plan.remove && plan.remove.has(item.key)));
}

function removing(plan: IRslOrganizeImportsPlan): boolean {
    return !!plan.sort ||
        !!plan.dedupe ||
        !!(plan.remove && plan.remove.size > 0);
}

function sortItems(items: readonly IRslImportItem[]): IRslImportItem[] {
    const order = new Map(items.map((item, at) => [item, at]));

    return [...items].sort((left, right) =>
        compareKeys(left.key, right.key) ||
        (order.get(left) || 0) - (order.get(right) || 0));
}

/**
 * Порядок имён модулей.
 *
 * Сравнение по кодам символов, а не по локали: порядок обязан быть одним и тем
 * же на любой машине, иначе действие перестаёт быть детерминированным.
 */
function compareKeys(left: string, right: string): number {
    if (left === right) {
        return 0;
    }

    return left < right ? -1 : 1;
}

function insertFirstImports(
    module: IIndexedModule,
    names: readonly string[]
): TextEdit {
    const eol = module.lex.eol || "\n";
    const offset = module.lex.hasBom ? 1 : 0;
    const lines = [...names].sort(compareKeys)
        .map(name => "Import " + name + ";")
        .join(eol);

    return {
        range: rangeInModule(module, offset, offset),
        newText: lines + eol
    };
}

function insertAfter(
    module: IIndexedModule,
    declarations: readonly IRslImportDeclaration[],
    names: readonly string[]
): TextEdit {
    const eol = module.lex.eol || "\n";
    const last = declarations[declarations.length - 1];
    const at = lineBreakAfter(module, last.lineEnd);
    const lines = [...names].sort(compareKeys)
        .map(name => last.indent + "Import " + name + ";")
        .join(eol);

    return {
        range: rangeInModule(module, at, at),
        newText: lines + eol
    };
}

/** Смещение сразу за переводом строки, если он там есть. */
function lineBreakAfter(module: IIndexedModule, offset: number): number {
    const source = module.source;

    if (source.startsWith("\r\n", offset)) {
        return offset + 2;
    }

    return source.charAt(offset) === "\n" ? offset + 1 : offset;
}
