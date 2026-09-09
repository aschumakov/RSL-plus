import type { CompletionItem } from "vscode-languageserver";

import {
    rslClassLevelKey,
    walkRslClassChain,
    type IRslClassChainOptions,
    type IRslClassLevel,
    type IRslClassMember
} from "../features/fastClassChain";
import { findRslMemberInLevel } from "../features/fastClassChain";
import {
    buildRslFastOwnClassMembers
} from "../features/fastCompletionProvider";
import {
    isRslDynamicBuiltinClass
} from "../builtins/standardLibraryData";
import { normalizeIdentifier } from "../lexer";
import type { RslSymbol } from "../symbols/rslSymbol";

/**
 * Состав класса — один ответ на всех.
 *
 * Подсказка после точки, Hover, переход, подпись, разрешение члена и проверка
 * «такого члена нет» спрашивают одно и то же: что есть у этого класса. Обход
 * иерархии у них уже общий (см. walkRslClassChain), а вот ЗНАНИЕ о полноте
 * ответа не передавалось никак — и обход, дошедший до неразрешимой базы,
 * выглядел ровно как обход класса без базы.
 *
 * Разница между ними решающая. Подсказке всё равно: она покажет, что нашла.
 * Проверке — нет: делать вывод «члена нет» по неполному составу значит
 * ругаться на верный код. Поэтому здесь состав идёт вместе с полнотой, и
 * доказательством отсутствия считается только `complete`.
 *
 *   complete  — вся цепочка разрешена, и у каждого её уровня состав известен
 *               целиком;
 *   partial   — часть уровней известна, часть нет: у класса есть база, о
 *               которой сказать нечего;
 *   pending   — чего-то ещё нет в памяти, но оно придёт: модуль читается;
 *   ambiguous — класс или его база разрешаются в несколько разных;
 *   dynamic   — источник непрозрачен: состав дописывается на ходу или его
 *               полнота никем не заявлена.
 */

export type RslMemberSetCompleteness =
    | "complete"
    | "partial"
    | "pending"
    | "ambiguous"
    | "dynamic";

/** Откуда пришёл класс: по источнику решается, чем доказывать полноту. */
export type RslTypeSource =
    | "workspace"
    | "library"
    | "builtin"
    | "platform"
    | "unknown";

export interface IRslMemberSet {
    /** Имя, как о нём спросили. */
    className: string;
    /** Класс нашёлся хоть на одном уровне. */
    resolved: boolean;
    source: RslTypeSource;
    completeness: RslMemberSetCompleteness;
    /** Уровни иерархии от производного к базовому. */
    levels: readonly IRslClassLevel[];
    /**
     * Почему состав неполон; пусто у `complete`.
     *
     * Не для показа пользователю — для отладки и для проверок, которым важно
     * различать «ещё не прочитано» и «прочитать нечего».
     */
    reason?: string;
}

export interface IRslMemberSetOptions extends IRslClassChainOptions {
    /**
     * Заявлена ли полнота состава у класса прикладного модуля.
     *
     * У прикладных модулей состав берётся из справки, и она бывает неполной:
     * страница класса перечисляет часть членов, остальное описано прозой.
     * Считать отсутствие члена доказанным можно только там, где полнота
     * заявлена явно — см. membersComplete в каталоге.
     */
    platformMembersComplete?(moduleKey: string): boolean;
    /**
     * Разрешается ли имя класса в несколько разных объявлений.
     *
     * При неоднозначности состав неизвестен: непонятно даже, о каком классе
     * речь. Молчать здесь обязательно — иначе проверка судит о составе
     * одного класса по объявлению другого.
     */
    classAmbiguous?(className: string): boolean;
    /** Файл библиотеки, а не проекта: см. RslTypeSource. */
    isLibraryUri?(uri: string): boolean;
}

/**
 * Состав класса вместе с полнотой.
 *
 * Обход тот же, что и у всех остальных, — здесь к нему добавляется ответ на
 * вопрос «всё ли это». Цепочка обрывается на первой базе, которую разрешить
 * не удалось, и именно этот обрыв делает состав неполным.
 */
export function getRslMemberSet(
    className: string,
    options: IRslMemberSetOptions
): IRslMemberSet {
    const levels: IRslClassLevel[] = [];
    const visited = new Set<string>();
    let source: RslTypeSource = "unknown";
    let completeness: RslMemberSetCompleteness = "complete";
    let reason: string | undefined;

    const weaken = (
        next: RslMemberSetCompleteness,
        why: string
    ): void => {
        if (rank(next) > rank(completeness)) {
            completeness = next;
            reason = why;
        }
    };

    if (options.classAmbiguous?.(className)) {
        weaken("ambiguous", "имя «" + className + "» неоднозначно");
    }

    for (const level of walkRslClassChain(className, options)) {
        levels.push(level);

        for (const base of baseNamesOf(level)) {
            if (options.classAmbiguous?.(base)) {
                weaken(
                    "ambiguous",
                    "имя базы «" + base + "» неоднозначно"
                );
            }
        }

        visited.add(rslClassLevelKey(level));

        if (levels.length === 1) {
            source = sourceOfLevel(level, options);
        }

        const own = ownCompleteness(level, options);

        if (own) {
            weaken(own.completeness, own.reason);
        }

        const hidden = hiddenPrivateMembers(level, options);

        if (hidden) {
            weaken("partial", hidden);
        }
    }

    if (levels.length === 0) {
        return {
            className,
            resolved: false,
            source: "unknown",
            completeness: "dynamic",
            levels,
            reason: "класс не разрешён"
        };
    }

    /*
     * Обход остановился — но почему? База, которую не удалось разрешить,
     * выглядит для него ровно как её отсутствие, а разница решающая.
     */
    const last = levels[levels.length - 1];
    const base = baseNameOf(last);

    if (base) {
        weaken(
            "partial",
            "база «" + base + "» не разрешена"
        );
    }

    return { className, resolved: true, source, completeness, levels, reason };
}

/** Члены набора для подсказки: порядок и перекрытие как в языке. */
export function rslMemberSetCompletions(
    set: IRslMemberSet,
    options: IRslMemberSetOptions
): CompletionItem[] {
    const items: CompletionItem[] = [];
    const taken = new Set<string>();

    for (const level of set.levels) {
        /*
         * Приватный член базы виден наследнику — справка называет
         * этот модификатор protected. Признак дружбы считает общий
         * обход (см. walkRslClassChain), и подсказка обязана брать
         * его оттуда же, откуда поиск члена: иначе список после
         * точки и ответ «есть ли такой член» разойдутся на одном и
         * том же приватном поле.
         */
        const friend = level.friend === true;

        if (level.kind === "own") {
            addUnique(
                items,
                taken,
                (options.fastIndex && buildRslFastOwnClassMembers(
                    options.fastIndex,
                    level.className,
                    options.offset ?? 0,
                    friend
                )) || []
            );

            continue;
        }

        addUnique(
            items,
            taken,
            publicMembers(level.value.symbol, friend)
        );
    }

    return items;
}

/**
 * Есть ли у класса такой член.
 *
 * Отдельно от поиска: проверке нужен не сам член, а ответ «да или нет», и
 * этот ответ имеет смысл только при полном составе.
 */
export function rslMemberSetHas(
    set: IRslMemberSet,
    memberName: string,
    options: IRslMemberSetOptions
): boolean {
    return findRslMemberSetMember(set, memberName, options) !== undefined;
}

/**
 * Член набора по имени — по уже собранным уровням.
 *
 * Прежде здесь стоял повторный обход иерархии по имени класса: набор
 * членов был единым только на словах, а отвечали на вопрос дважды и
 * независимо. Теперь ответ ровно один — тот же, что у перехода, Hover
 * и подсказки.
 */
export function findRslMemberSetMember(
    set: IRslMemberSet,
    memberName: string,
    options: IRslMemberSetOptions
): IRslClassMember | undefined {
    if (!set.resolved) {
        return undefined;
    }

    for (const level of set.levels) {
        const found = findRslMemberInLevel(level, memberName, options);

        if (found) {
            return found;
        }
    }

    return undefined;
}

/**
 * Можно ли по этому набору утверждать, что члена НЕТ.
 *
 * Единственный предикат для всех проверок, делающих вывод из отсутствия. Два
 * разных условия для одного вопроса разошлись бы — так уже было с полнотой
 * Import-контекста.
 */
export function isProvenRslMemberSet(set: IRslMemberSet): boolean {
    return set.resolved && set.completeness === "complete";
}

/** Чем хуже, тем больше: слабейшее звено и определяет полноту набора. */
function rank(value: RslMemberSetCompleteness): number {
    switch (value) {
        case "complete":
            return 0;
        case "pending":
            return 1;
        case "partial":
            return 2;
        case "ambiguous":
            return 3;
        default:
            return 4;
    }
}

/**
 * Источник класса.
 *
 * Пустой ключ владельца означает встроенную библиотеку, а не прикладной
 * модуль: так это записано в IRslExternalClass. Разница существенная —
 * состав встроенного класса выверен по руководству, состав прикладного
 * заявляется отдельно.
 */
function sourceOfLevel(
    level: IRslClassLevel,
    options: IRslMemberSetOptions
): RslTypeSource {
    if (level.kind === "own") {
        return "workspace";
    }

    const value = level.value;

    if (value.owner) {
        return value.owner.moduleKey ? "platform" : "builtin";
    }

    if (!value.moduleUri) {
        return "builtin";
    }

    return options.isLibraryUri?.(value.moduleUri)
        ? "library"
        : "workspace";
}

/**
 * Приватные члены уровня, которых в модели нет; причина или пусто.
 *
 * Сводка закрытого файла хранит только экспорт, приватных членов
 * класса в ней нет вовсе. Снаружи класса это ничему не мешает —
 * приватный член там и так недоступен. А вот внутри наследника он
 * доступен (справка называет модификатор protected), и состав такой
 * базы известен не целиком: утверждать «нет такого члена» по ней
 * нельзя. В корпусе таких наследований 2517, и без этой оговорки
 * каждое из них рисковало получить ложное «нет члена».
 *
 * Свой файл сюда не попадает: его модель полная, приватные на месте.
 */
function hiddenPrivateMembers(
    level: IRslClassLevel,
    options: IRslMemberSetOptions
): string | undefined {
    if (level.kind === "own" || level.friend !== true) {
        return undefined;
    }

    const moduleUri = level.value.moduleUri;

    return moduleUri && moduleUri !== options.uri
        ? "приватные члены класса «" + level.value.symbol.name +
            "» лежат в другом файле и в его сводке не хранятся"
        : undefined;
}

/**
 * Полнота состава одного уровня.
 *
 * У класса файла состав известен целиком: он прочитан из объявления.
 * У прикладного модуля — только если полнота заявлена: справка
 * описывает часть классов прозой, и отсутствие члена там ничего не
 * доказывает.
 *
 * У встроенного класса состав выверен по руководству — кроме тех, что
 * динамичны по существу: см. isRslDynamicBuiltinClass.
 */
function ownCompleteness(
    level: IRslClassLevel,
    options: IRslMemberSetOptions
): { completeness: RslMemberSetCompleteness; reason: string } | undefined {
    if (level.kind === "own") {
        return undefined;
    }

    const owner = level.value.owner;

    if (!owner || !owner.moduleKey) {
        return !level.value.moduleUri &&
            isRslDynamicBuiltinClass(level.value.symbol.name)
            ? {
                completeness: "dynamic",
                reason: "состав класса «" + level.value.symbol.name +
                    "» дописывается на ходу"
            }
            : undefined;
    }

    const complete = options.platformMembersComplete?.(owner.moduleKey);

    return complete
        ? undefined
        : {
            completeness: "dynamic",
            reason: "состав модуля «" + owner.moduleKey +
                "» не заявлен полным"
        };
}

/** Имена баз уровня; пусто, если база не объявлена. */
function baseNamesOf(level: IRslClassLevel): readonly string[] {
    if (level.kind === "own") {
        return level.info.baseName ? [level.info.baseName] : [];
    }

    return level.value.symbol.baseClassNames.filter(Boolean);
}

/** Первая база уровня: ею объясняют неполноту состава. */
function baseNameOf(level: IRslClassLevel): string {
    return baseNamesOf(level)[0] || "";
}

/** Открытые члены символа класса; наследнику видны и приватные. */
function publicMembers(
    symbol: RslSymbol,
    friend: boolean
): CompletionItem[] {
    return symbol.children
        .filter(child => friend || child.visibility !== "private")
        .map(child => child.completionItem);
}

function addUnique(
    items: CompletionItem[],
    taken: Set<string>,
    source: readonly CompletionItem[]
): void {
    for (const item of source) {
        const key = normalizeIdentifier(String(item.label));

        if (taken.has(key)) {
            continue;
        }

        taken.add(key);
        items.push(item);
    }
}
