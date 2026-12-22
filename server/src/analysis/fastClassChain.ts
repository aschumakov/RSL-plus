import { CompletionItem, CompletionItemKind } from "vscode-languageserver";

import { normalizeIdentifier } from "../parsing/lexer";
import type { IRslFastClass, RslScopeResolver } from "../scopeResolver";
import type { RslSymbol } from "../symbols/rslSymbol";
import {
    findFastClass,
    type IFastClassInfo,
    type IFastCompletionIndex,
    type IFastSignature
} from "./fastCompletionIndex";

/**
 * Один обход цепочки наследования для всех быстрых ответов.
 *
 * Completion, Hover, подсказка параметров и переход к типу спрашивают одно и то
 * же: какие уровни иерархии видны из этой точки и что на них объявлено. Каждый
 * из них раньше обходил цепочку сам, и правила расходились — например ключ
 * защиты от цикла у одного включал источник класса, а у другого нет, и
 * одноимённые символы разных модулей обрывали обход.
 *
 * Уровни выдаются от производного к базовому: первым найденный член и
 * побеждает, как в самом языке.
 */
export type IRslClassLevel =
    | {
        /** Класс объявлен в этом же файле; о нём знает индекс версии. */
        kind: "own";
        className: string;
        info: IFastClassInfo;
        /** Запрос стоит внутри этого класса или его наследника. */
        friend?: boolean;
    }
    | {
        /** Класс из подключённого модуля или прикладного каталога. */
        kind: "external";
        value: IRslFastClass;
        /** Запрос стоит внутри этого класса или его наследника. */
        friend?: boolean;
    };

export interface IRslClassChainOptions {
    resolver: RslScopeResolver;
    uri: string;
    /** Import ТЕКУЩЕГО текста: цепочка разрешается по ним. */
    imports: readonly string[];
    /** Индекс версии: по нему находятся классы самого файла. */
    fastIndex?: IFastCompletionIndex;
    /** Позиция запроса: ею разрешается неоднозначность одноимённых классов. */
    offset?: number;
    /**
     * Класс, объявленный в этом же файле, — по полной модели.
     *
     * Быстрый путь берёт свои классы из индекса версии, а у полного
     * его нет. Без этого обход не видел классов текущего файла вовсе:
     * findFastClass отвечает только про внешние.
     */
    ownClass?(className: string): IRslFastClass | undefined;
}

/**
 * Ключ уровня для защиты от цикла.
 *
 * Источник обязателен: идентификаторы символов совпадают между модулями, и по
 * одному id обход считал разные классы одним и обрывался на первом же
 * одноимённом.
 */
export function rslClassLevelKey(level: IRslClassLevel): string {
    if (level.kind === "own") {
        return "own:" + normalizeIdentifier(level.className) +
            "#" + level.info.start;
    }

    const value = level.value;

    return (value.moduleUri || value.owner?.moduleKey || "builtin") +
        "#" + value.symbol.id;
}

/** Уровни иерархии класса от производного к базовому. */
export function* walkRslClassChain(
    className: string,
    options: IRslClassChainOptions
): Generator<IRslClassLevel> {
    const visited = new Set<string>();
    let wanted = className;
    /*
     * Приватный член базы виден наследнику: справка называет
     * модификатор protected — «private c автоматическим объявлением
     * всех классов наследников друзьями базового класса». Как только
     * обход прошёл класс, внутри которого стоит запрос, все
     * следующие уровни — его предки, и их приватное ему доступно.
     */
    let friend = false;

    /* Пока база объявлена в этом же файле, её даёт индекс версии. */
    while (options.fastIndex) {
        const own = findFastClass(
            options.fastIndex,
            wanted,
            options.offset ?? 0
        );

        if (!own) {
            break;
        }

        friend = friend || insideClass(own, options.offset);

        const level: IRslClassLevel = {
            kind: "own",
            className: wanted,
            info: own,
            friend
        };

        if (visited.has(rslClassLevelKey(level))) {
            return;
        }

        visited.add(rslClassLevelKey(level));
        yield level;

        if (!own.baseName) {
            return;
        }

        wanted = own.baseName;
    }

    /*
     * Дальше цепочку ведёт resolver — он же ведёт её для полного пути, и
     * правила видимости не раздваиваются: класс модуля workspace может
     * наследовать класс своего модуля, класс его Import, встроенный или
     * прикладной, а класс прикладного модуля — только через своего владельца.
     */
    /*
     * Класс своего файла спрашивается первым: он ближе всех и
     * перекрывает одноимённый из подключённого модуля — как и в языке.
     */
    const first = options.ownClass?.(wanted) ||
        options.resolver.findFastClass(
            options.uri,
            wanted,
            options.imports
        );
    /*
     * Очередь, а не цепочка: у класса бывает несколько баз.
     *
     * Обход в ширину — сначала все базы уровня, потом их базы: так
     * ближайшее объявление имени побеждает, как и в языке.
     */
    const queue = first ? [first] : [];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at];

        friend = friend ||
            (current.moduleUri === options.uri &&
                options.offset !== undefined &&
                current.symbol.contains(options.offset));

        const level: IRslClassLevel = {
            kind: "external",
            value: current,
            friend
        };
        const key = rslClassLevelKey(level);

        if (visited.has(key)) {
            continue;
        }

        visited.add(key);
        yield level;

        for (const base of current.symbol.baseClassNames) {
            if (!base) {
                continue;
            }

            /*
             * База класса своего файла тоже чаще всего своя. У класса
             * чужого модуля она разрешается в контексте владельца —
             * иначе одноимённый класс текущего файла подменил бы
             * чужую базу.
             */
            const next = (current.moduleUri === options.uri
                ? options.ownClass?.(base)
                : undefined) ||
                options.resolver.findFastBaseClass(
                    current,
                    base,
                    options.imports
                );

            if (next) {
                queue.push(next);
            }
        }
    }
}

export interface IRslClassMember {
    symbol?: RslSymbol;
    name: string;
    typeName: string;
    /** Файл, где объявлен класс уровня; undefined — прикладной каталог. */
    moduleUri?: string;
    /**
     * Подпись метода класса ЭТОГО файла.
     *
     * У членов чужих модулей её заменяет symbol. Без неё подсказка
     * параметров молчала на методах локального класса — и на открытых, и
     * на приватных.
     */
    signature?: IFastSignature;
    /** Член объявлен приватным. */
    isPrivate?: boolean;
}

/**
 * Член класса по имени с учётом наследования.
 *
 * Приватный член чужого класса не отдаётся: снаружи он недоступен, и показать
 * его значило бы предложить то, чего компилятор не примет.
 */
export function findRslClassMember(
    className: string,
    memberName: string,
    options: IRslClassChainOptions
): IRslClassMember | undefined {
    for (const level of walkRslClassChain(className, options)) {
        const found = findRslMemberInLevel(level, memberName, options);

        if (found) {
            return found;
        }
    }

    return undefined;
}

/**
 * Член на ОДНОМ уровне иерархии.
 *
 * Отдельно от обхода, потому что уровни бывают уже собраны: состав
 * класса их помнит, и обходить иерархию второй раз ради поиска в нём
 * значило бы отвечать дважды на один вопрос.
 */
export function findRslMemberInLevel(
    level: IRslClassLevel,
    memberName: string,
    options: IRslClassChainOptions
): IRslClassMember | undefined {
    const wanted = normalizeIdentifier(memberName);

    if (level.kind === "own") {
        const found = level.info.members.find(member =>
            normalizeIdentifier(member.name) === wanted
        );

        /*
         * Приватный член виден внутри своего класса и его
         * наследников (см. walkRslClassChain). Снаружи поиск
         * продолжается по базовым: там может быть открытый
         * одноимённый, и именно он доступен через объект.
         */
        if (!found ||
            (found.isPrivate &&
                !level.friend &&
                !insideClass(level.info, options.offset))
        ) {
            return undefined;
        }

        return {
            name: found.name,
            typeName: found.typeName,
            moduleUri: options.uri,
            isPrivate: found.isPrivate,
            signature: ownMethodSignature(
                options.fastIndex,
                level.info,
                found.name
            )
        };
    }

    const found = level.value.symbol.children.find(child =>
        normalizeIdentifier(child.name) === wanted &&
        (level.friend === true || child.visibility !== "private")
    );

    return found
        ? {
            symbol: found,
            name: found.name,
            typeName: found.typeName,
            moduleUri: level.value.moduleUri
        }
        : undefined;
}

/**
 * Все члены класса с учётом наследования.
 *
 * undefined — класса не нашлось вовсе: это не то же самое, что «членов нет», и
 * вызывающий обязан различать.
 */
export function collectRslClassMembers(
    className: string,
    options: IRslClassChainOptions
): CompletionItem[] | undefined {
    const items: CompletionItem[] = [];
    const taken = new Set<string>();
    let found = false;

    for (const level of walkRslClassChain(className, options)) {
        found = true;

        if (level.kind === "own") {
            addUnique(
                items,
                taken,
                (options.fastIndex && buildRslFastOwnClassMembers(
                    options.fastIndex,
                    level.className,
                    options.offset ?? 0,
                    level.friend === true
                )) || []
            );
            continue;
        }

        addUnique(
            items,
            taken,
            publicMembers(level.value.symbol, level.friend === true)
        );
    }

    return found ? items : undefined;
}

/** Первое место объявления класса: цель перехода к типу. */
export function findRslClassDeclaration(
    className: string,
    options: IRslClassChainOptions
): {
    moduleUri: string;
    symbol?: RslSymbol;
    nameStart?: number;
    nameEnd?: number;
} | undefined {
    for (const level of walkRslClassChain(className, options)) {
        if (level.kind === "own") {
            return {
                moduleUri: options.uri,
                nameStart: level.info.nameStart,
                nameEnd: level.info.nameEnd
            };
        }

        if (level.value.moduleUri) {
            return {
                moduleUri: level.value.moduleUri,
                symbol: level.value.symbol
            };
        }

        /*
         * Класс прикладного каталога — не файл: открывать нечего. Переход к
         * определению встроенного символа сервер по той же причине не отдаёт.
         */
        return undefined;
    }

    return undefined;
}

/** Стоит ли позиция запроса внутри тела класса. */
function insideClass(
    info: IFastClassInfo,
    offset: number | undefined
): boolean {
    return offset !== undefined &&
        offset >= info.start &&
        offset <= info.end;
}

/** Подпись метода класса этого файла: по имени и по владельцу. */
function ownMethodSignature(
    fastIndex: IFastCompletionIndex | undefined,
    info: IFastClassInfo,
    memberName: string
): IFastSignature | undefined {
    if (!fastIndex) {
        return undefined;
    }

    const candidates = fastIndex.signatures.get(
        normalizeIdentifier(memberName)
    );

    return candidates?.find(item => item.ownerStart === info.start);
}

/** Открытые члены символа класса; наследнику видны и приватные. */
function publicMembers(
    symbol: RslSymbol,
    friend: boolean
): CompletionItem[] {
    return symbol.children
        .filter(member =>
            friend || member.visibility !== "private")
        .map(member => ({
            label: member.name,
            kind: member.kind,
            detail: member.typeName || undefined
        }));
}

/** Добавляет члены, не перекрывая уже добавленные производным классом. */
export function addUnique(
    items: CompletionItem[],
    taken: Set<string>,
    members: readonly CompletionItem[]
): void {
    for (const member of members) {
        const key = normalizeIdentifier(String(member.label));

        if (!taken.has(key)) {
            taken.add(key);
            items.push(member);
        }
    }
}

/** Члены класса, объявленного в этом же файле; undefined, если его здесь нет. */
export function buildRslFastOwnClassMembers(
    index: IFastCompletionIndex,
    className: string,
    offset: number,
    /** Запрос стоит внутри наследника этого класса. */
    friend = false
): CompletionItem[] | undefined {
    const own = findFastClass(index, className, offset);

    if (!own) {
        return undefined;
    }

    return ownClassItems(own, offset, friend);
}

function ownClassItems(
    own: IFastClassInfo,
    offset: number,
    friend = false
): CompletionItem[] {
    /*
     * Приватный член виден внутри своего класса и его наследников:
     * справка называет этот модификатор protected.
     */
    const insideOwnClass = friend ||
        (offset >= own.start && offset <= own.end);

    return own.members
        .filter(member => insideOwnClass || !member.isPrivate)
        .map(member => ({
            label: member.name,
            kind: member.kind === "macro"
                ? CompletionItemKind.Method
                : CompletionItemKind.Field,
            detail: member.typeName || undefined
        }));
}
