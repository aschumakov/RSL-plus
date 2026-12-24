import { TextDocument } from "vscode-languageserver-textdocument";
import type {
    CancellationToken,
    CodeAction,
    TextEdit,
    WorkspaceEdit
} from "vscode-languageserver";

import { rangeInModule } from "../../core/documentPosition";
import { isIdentifierPart, lowerBoundTokenIndex } from "../../parsing/lexer";
import { parseRslSyntax } from "../../parsing/syntaxParser";
import { applyRslKeywordCase } from "../formatting/formatOptions";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";

/**
 * Реестр рефакторингов.
 *
 * Действие живёт в двух шагах. Первый — applies: он отвечает на вопрос
 * «предлагать ли», обязан быть дешёвым и не строит ни одной правки. Второй —
 * resolve: он считает правку и вызывается только тогда, когда пользователь
 * действие выбрал.
 *
 * Разделение здесь не украшение. Редактор спрашивает действия на каждое
 * движение курсора, а рефакторинг вроде Extract Macro обходит область
 * видимости и собирает текст. Считать это ради лампочки, которую в девяти
 * случаях из десяти никто не нажмёт, — то же самое, что считать диагностики
 * на каждую букву.
 *
 * Диспетчеризация идёт по идентификатору, а не общим switch: новое действие
 * добавляется своим файлом и одной строкой регистрации.
 */

/** Настройки, влияющие на вставляемый текст. */
export interface IRslRefactorOptions {
    /** Регистр дописываемых ключевых слов: см. rslPlus.format.keywordCase. */
    keywordCase?: string;
    /** Отступ одного уровня; берётся из настроек форматирования. */
    indent?: string;
}

/** Что видит рефакторинг: документ, выделение и окружение. */
export interface IRslRefactorContext {
    module: IIndexedModule;
    index: WorkspaceIndex;
    /** Выделение в смещениях: границы уже приведены к тексту документа. */
    start: number;
    end: number;
    options: IRslRefactorOptions;
    isCancelled(): boolean;
}

/**
 * Предложение действия.
 *
 * `data` переживает поездку к редактору и обратно, поэтому обязано быть
 * простым JSON: сюда кладут то немногое, что первый шаг уже выяснил и что
 * второму пришлось бы искать заново.
 */
export interface IRslRefactorCandidate {
    title: string;
    data?: Record<string, unknown>;
    /** Действие по умолчанию для своего kind: редактор выделяет его. */
    preferred?: boolean;
}

export interface IRslRefactor {
    /** Идентификатор в data; менять его — ломать уже показанные действия. */
    id: string;
    /** Вид действия LSP: refactor.extract, refactor.inline, source.*. */
    kind: string;
    /**
     * Что предложить для этого выделения.
     *
     * Быстрая проверка: без обхода проекта, без сборки текста, без правок.
     * Пустой список — действие не предлагается.
     */
    applies(context: IRslRefactorContext): IRslRefactorCandidate[];
    /**
     * Посчитать правку.
     *
     * Возвращает undefined, если за время между показом и выбором действие
     * перестало быть применимым: документ изменился, имя стало занятым,
     * работу отменили.
     */
    resolve(
        context: IRslRefactorContext,
        candidate: IRslRefactorCandidate
    ): WorkspaceEdit | undefined;
}

/** Метка, по которой resolve узнаёт своё действие. */
interface IRslRefactorActionData extends Record<string, unknown> {
    rslRefactor: string;
    uri: string;
    /**
     * Версия документа на момент показа.
     *
     * Правка задана диапазонами исходного текста. Если документ успели
     * изменить, те же диапазоны указывают уже не туда, и применить их значит
     * испортить файл молча.
     */
    version: number;
    start: number;
    end: number;
    candidate: IRslRefactorCandidate;
}

export class RslRefactorRegistry {
    private readonly refactors = new Map<string, IRslRefactor>();

    register(refactor: IRslRefactor): void {
        this.refactors.set(refactor.id, refactor);
    }

    /** Зарегистрированные действия в порядке регистрации. */
    list(): readonly IRslRefactor[] {
        return [...this.refactors.values()];
    }

    /**
     * Действия для выделения — без правок.
     *
     * `only` из запроса редактора фильтрует по виду до вызова applies: считать
     * применимость действия, которое всё равно не покажут, незачем.
     */
    build(
        context: IRslRefactorContext,
        only?: readonly string[]
    ): CodeAction[] {
        const result: CodeAction[] = [];

        for (const refactor of this.refactors.values()) {
            if (!wanted(refactor.kind, only)) {
                continue;
            }

            if (context.isCancelled()) {
                return [];
            }

            for (const candidate of refactor.applies(context)) {
                const data: IRslRefactorActionData = {
                    rslRefactor: refactor.id,
                    uri: context.module.uri,
                    version: context.module.version,
                    start: context.start,
                    end: context.end,
                    candidate
                };

                result.push({
                    title: candidate.title,
                    kind: refactor.kind,
                    isPreferred: candidate.preferred,
                    data
                });
            }
        }

        return result;
    }

    /**
     * Досчитать выбранное действие.
     *
     * Действие без нашей метки возвращается как есть: в ответе редактора
     * лежат и чужие действия, и повторно решать за них нечего.
     */
    resolve(
        action: CodeAction,
        current: (uri: string) => IIndexedModule | undefined,
        index: WorkspaceIndex,
        options: IRslRefactorOptions,
        cancellation?: CancellationToken
    ): CodeAction {
        const data = action.data as IRslRefactorActionData | undefined;

        if (!data || typeof data.rslRefactor !== "string") {
            return action;
        }

        const refactor = this.refactors.get(data.rslRefactor);
        const module = current(data.uri);

        if (!refactor || !module || module.version !== data.version) {
            /* Документ ушёл вперёд: правки нет, редактор ничего не применит. */
            return action;
        }

        const edit = refactor.resolve(
            {
                module,
                index,
                start: data.start,
                end: data.end,
                options,
                isCancelled: () =>
                    cancellation?.isCancellationRequested === true
            },
            data.candidate
        );

        return edit && keepsRslSyntax(module, edit)
            ? { ...action, edit }
            : action;
    }
}

/**
 * Реестр со всеми действиями плагина.
 *
 * Одна точка сборки: добавить рефакторинг — значит дописать сюда строку, а не
 * найти и расширить чужой switch.
 */
export function createRslRefactorRegistry(
    refactors: readonly IRslRefactor[]
): RslRefactorRegistry {
    const registry = new RslRefactorRegistry();

    for (const refactor of refactors) {
        registry.register(refactor);
    }

    return registry;
}

/** Просит ли редактор действия этого вида. */
function wanted(kind: string, only?: readonly string[]): boolean {
    if (!only || only.length === 0) {
        return true;
    }

    return only.some(requested => {
        const value = String(requested);

        return kind === value || kind.startsWith(value + ".");
    });
}

/* ── Общее для рефакторингов ────────────────────────────────────────────── */

/** Правка одного файла: рефакторинги правят тот файл, где стоит курсор. */
export function singleFileEdit(
    module: IIndexedModule,
    edits: readonly TextEdit[]
): WorkspaceEdit {
    return { changes: { [module.uri]: [...edits] } };
}

/**
 * Замена куска кода, после которой он не срастается с соседними словами.
 *
 * `Return(a + b);` — верный код, а `Returnvalue;` — уже вызов неизвестно
 * чего, и ошибки разбора при этом нет.
 */
export function replaceRslCode(
    module: IIndexedModule,
    start: number,
    end: number,
    text: string
): TextEdit {
    const glued = (left: string, right: string): string =>
        isIdentifierPart(left) && isIdentifierPart(right) ? " " : "";

    return {
        range: rangeInModule(module, start, end),
        newText: glued(module.source.charAt(start - 1), text.charAt(0)) +
            text +
            glued(text.charAt(text.length - 1), module.source.charAt(end))
    };
}

/**
 * Последняя проверка готовой правки: слова не срослись и не распались, новых
 * синтаксических ошибок нет.
 *
 * Считается один раз, когда действие уже выбрано. Отказ означает ошибку в
 * самом рефакторинге: лучше не сделать ничего, чем испортить файл.
 */
export function keepsRslSyntax(
    module: IIndexedModule,
    edit: WorkspaceEdit
): boolean {
    const edits = edit.changes?.[module.uri];

    if (!edits) {
        return true;
    }

    const document = TextDocument.create(module.uri, "rsl", 0, module.source);
    const tokens = module.syntax.tokens;
    /* Подстановка вставляет один и тот же текст сотни раз. */
    const inserted = new Map<string, number>();
    let expected = tokens.length;

    for (const { range, newText } of edits) {
        const start = document.offsetAt(range.start);
        const first = lowerBoundTokenIndex(tokens, start);

        if (!inserted.has(newText)) {
            inserted.set(newText, countTokens(newText));
        }

        /* Токен, начатый раньше правки, она тоже задевает. */
        expected += (inserted.get(newText) || 0) -
            (lowerBoundTokenIndex(tokens, document.offsetAt(range.end)) - first) -
            (tokens[first - 1]?.end > start ? 1 : 0);
    }

    const after = parseRslSyntax(TextDocument.applyEdits(document, edits));
    const known = countCodes(module.syntax.diagnostics);

    return after.tokens.length === expected &&
        [...countCodes(after.diagnostics)].every(([code, count]) =>
            count <= (known.get(code) || 0));
}

function countTokens(source: string): number {
    return parseRslSyntax(source, undefined, { buildExpressionTree: false })
        .tokens.length;
}

/** Сколько ошибок каждого вида: одна не должна спрятаться за другой. */
function countCodes(
    diagnostics: readonly { code: string }[]
): Map<string, number> {
    const counts = new Map<string, number>();

    for (const { code } of diagnostics) {
        counts.set(code, (counts.get(code) || 0) + 1);
    }

    return counts;
}

/**
 * Имя, которого в этом файле ещё нет.
 *
 * Занятые имена берутся у вызывающего: у каждого рефакторинга своя область, и
 * решать за него, где смотреть, реестр не должен.
 */
export function freeRslName(
    base: string,
    taken: ReadonlySet<string>
): string {
    if (!taken.has(base.toLowerCase())) {
        return base;
    }

    for (let suffix = 2; suffix < 1000; suffix++) {
        const candidate = base + suffix;

        if (!taken.has(candidate.toLowerCase())) {
            return candidate;
        }
    }

    return base + "_";
}

/**
 * Ключевое слово в регистре проекта.
 *
 * Рефакторинг дописывает код за пользователя, и регистр этого кода — свойство
 * проекта, а не действия.
 */
export function keyword(word: string, options: IRslRefactorOptions): string {
    return applyRslKeywordCase(word, options.keywordCase);
}
