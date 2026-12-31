import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { sameUri, uriKey } from "../../core/identity/uriKey";
import { isRslKeyword } from "../../language/rslLanguageReference";
import {
    isAfterDot,
    isSymbolToken,
    normalizeIdentifier,
    type IRslToken
} from "../../parsing/lexer";
import type { WorkspaceIndex } from "../../workspaceIndex";
import { firstOf, RslImportLinks } from "./importLinks";

/** Подключивших больше — спор одноимённых объявлений не решается. */
const MAX_JUDGES = 50;

interface IRslOwnership {
    owners: readonly string[];
    /** Спросили всех подключивших: ответ годится и для правки. */
    complete: boolean;
}

const NO_OWNERS: IRslOwnership = { owners: [], complete: true };

/** После них имя объявляют, а не называют. */
const DECLARING_WORDS = new Set([
    "macro", "class", "var", "const", "private", "public", "local", "array",
    "record", "file", "import"
]);

/**
 * Имена, которые файл получает от того, кто его подключил.
 *
 * В RSL файл без своего Import зовёт процедуры модуля, если рядом с ним этот
 * модуль подключил кто-то выше: так написаны панели из десятка частей. Сам
 * файл о таком имени ничего не знает, поэтому обычное разрешение его не
 * находит, и находить не должно: открытый отдельно, файл не работает. А
 * «кто вызывает» и переименование обязаны такие вызовы видеть.
 */
export class RslImporterNames {
    private readonly links: RslImportLinks;

    constructor(
        private readonly index: WorkspaceIndex,
        platform?: PlatformModuleCatalog,
        /** Имя, которого в файле ещё нет: ответы — будто оно объявлено. */
        private readonly added?: { uri: string; name: string }
    ) {
        this.links = new RslImportLinks(index, platform);
    }

    /**
     * Чьё объявление достанется имени, которого нет ни в файле, ни в его
     * Import. Обычно файл один; подключённый из разных мест файл может
     * получать и разные одноимённые.
     */
    ownersOf(uri: string, name: string): readonly string[] {
        return this.ownership(uri, name).owners;
    }

    /**
     * Ведёт ли имя только к этому объявлению — и известно ли это наверняка.
     *
     * Поиску ссылок хватает «может вести»: он показывает все варианты.
     * Переименованию нужно «ведёт только сюда»: файл, который запускают из
     * разных мест, получает одноимённые процедуры разных модулей, и правка
     * вызова под одно объявление сломала бы запуск через другое.
     */
    leadsOnlyTo(uri: string, name: string, target: string): boolean {
        const { owners, complete } = this.ownership(uri, name);

        return complete && owners.length === 1 && sameUri(owners[0], target);
    }

    private ownership(uri: string, name: string): IRslOwnership {
        const wanted = normalizeIdentifier(name);
        const exporters = this.exportersOf(wanted);
        const count = (): IRslOwnership =>
            this.findOwners(uri, exporters);

        return exporters.length === 0
            ? NO_OWNERS
            : this.added
                ? count()
                : this.links.once(
                    "owners " + wanted + " " + uriKey(uri), count
                );
    }

    /**
     * Чьё объявление достанется имени без точки, если в областях самого
     * обращения его нет: своё, из Import, а без них — от подключивших.
     */
    leadsFrom(uri: string, name: string): readonly string[] {
        const winner = firstOf(
            this.exportersOf(normalizeIdentifier(name)),
            this.links.searchOrder(uri)
        );

        return winner ? [winner] : this.ownersOf(uri, name);
    }

    /** Файл и всё, что он подключает: в этом порядке он ищет имена. */
    searchOrder(uri: string): Iterable<string> {
        return this.links.searchOrder(uri).keys();
    }

    /**
     * Видит ли файл через Import два объявления с этим именем и ни одного
     * своего. Имя без кавычек решает порядок Import, а для строки —
     * `ExecMacro("Calc")` — такого правила не известно.
     */
    seesSeveral(uri: string, name: string): boolean {
        const exporters = this.exportersOf(normalizeIdentifier(name));

        if (exporters.length < 2) {
            return false;
        }

        const order = this.links.searchOrder(uri);

        return !exporters.some(owner => sameUri(owner, uri)) &&
            exporters.filter(owner => order.has(owner)).length > 1;
    }

    /**
     * Получает ли файл это имя от каждого, кто его подключает.
     *
     * Такая часть панели рассчитана на своих подключивших, и необъявленным
     * имя в ней не назвать. Хватит одного, у кого имени нет, — и сказать о
     * нём стоит: через него файл не заработает.
     */
    comesFromEveryImporter(uri: string, name: string): boolean {
        if (this.exportersOf(normalizeIdentifier(name)).length === 0) {
            return false;
        }

        const importers = this.links.importersOf(uri);

        return importers.length > 0 && importers.every(importer =>
            this.leadsFrom(importer, name).length > 0);
    }

    /**
     * Неоткуда ли имени взяться: файл никто не подключает, и открыто его не
     * объявляет ни один файл проекта. Меньшего для слов «такого нет» мало:
     * сотни классов поставки наследуют то, что подключил сосед. Пока проект
     * прочитан не весь, ответ — «неизвестно», то есть нет.
     */
    isNowhere(uri: string, name: string): boolean {
        /* Весь список файлов — один раз, а не на каждый класс. */
        return this.links.once(
            "project known", () => this.index.isProjectKnown
        ) &&
            this.links.importersOf(uri).length === 0 &&
            this.exportersOf(normalizeIdentifier(name)).length === 0;
    }

    /** Подключён ли файл — самим этим или через другие. */
    sees(from: string, uri: string): boolean {
        return this.links.searchOrder(from).has(uri);
    }

    private exportersOf(wanted: string): string[] {
        const result = [...this.index.projectExports.who(wanted)];

        return this.isAdded(wanted) &&
            !result.some(uri => sameUri(uri, this.added!.uri))
            ? [...result, this.added!.uri]
            : result;
    }

    private isAdded(wanted: string): boolean {
        return this.added !== undefined &&
            normalizeIdentifier(this.added.name) === wanted;
    }

    leadsTo(uri: string, name: string, target: string): boolean {
        return this.ownersOf(uri, name).some(owner => sameUri(owner, target));
    }

    /** Подключает ли кто-то файл вместе с одним из этих. */
    isBeside(uri: string, files: ReadonlySet<string>): boolean {
        return this.allImportersOf(uri).some(item => files.has(uriKey(item)));
    }

    /** Все файлы, которые кто-то подключает вместе с этим. */
    besides(uri: string): Set<string> {
        const result = new Set<string>([uri, ...this.allImportersOf(uri)]);

        for (const item of result) {
            this.links.of(item).forEach(target => result.add(target));
        }

        return result;
    }

    private findOwners(
        uri: string,
        exporters: readonly string[]
    ): IRslOwnership {
        const above = this.allImportersOf(uri);

        if (above.length === 0) {
            return NO_OWNERS;
        }

        const judges = new Set(above.map(uriKey));
        const reached = exporters.filter(owner => !sameUri(owner, uri) &&
            (judges.has(uriKey(owner)) || this.isBeside(owner, judges)));

        if (reached.length < 2) {
            return { owners: reached, complete: true };
        }

        /*
         * Сверх предела подключивших не спрашивают: неспрошенный мог отдать
         * имя любому из дошедших, и в ответе остаются все.
         */
        if (above.length > MAX_JUDGES) {
            return { owners: reached, complete: false };
        }

        const winners = new Set<string>();

        for (const judge of above) {
            const winner = reached.find(owner => sameUri(owner, judge)) ||
                firstOf(reached, this.links.searchOrder(judge));

            if (winner) {
                winners.add(winner);
            }
        }

        return winners.size > 0
            ? { owners: [...winners], complete: true }
            : { owners: reached, complete: false };
    }

    /** Кто подключает файл сам или через других: ближние первыми. */
    allImportersOf(uri: string): readonly string[] {
        return this.links.once("above " + uriKey(uri), () => {
            const result = new Set<string>([uri]);

            for (const item of result) {
                this.links.importersOf(item)
                    .forEach(importer => result.add(importer));
            }

            result.delete(uri);

            return [...result];
        });
    }
}

/**
 * Обращение, которое может вести к имени подключившего файла: вызов, база
 * класса или имя без скобок — `Return Single;` тоже вызывает процедуру.
 * Прочие неизвестные имена — обычно необъявленные переменные: их отсеивает
 * то, что в проекте такого имени никто не объявляет.
 */
export function isRslImporterNamePlace(
    tokens: readonly IRslToken[],
    at: number
): boolean {
    const previous = normalizeIdentifier(tokens[at - 1]?.raw || "");
    const next = tokens[at + 1];

    if (isRslKeyword(tokens[at].value) || isAfterDot(tokens, at)) {
        return false;
    }

    if (isSymbolToken(next, "(")) {
        return previous !== "macro" && previous !== "class";
    }

    if (
        previous === "(" &&
        normalizeIdentifier(tokens[at - 2]?.raw || "") === "class"
    ) {
        return true;
    }

    /* Слева от «=» — переменная: процедуре не присваивают. */
    return !isSymbolToken(next, "=") && !isSymbolToken(next, ".") &&
        !DECLARING_WORDS.has(previous) &&
        (tokens[at - 1]?.kind !== "identifier" || isRslKeyword(previous));
}
