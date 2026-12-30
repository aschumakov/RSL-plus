import type { PlatformModuleCatalog } from "../../builtins/platformModuleCatalog";
import { GetImportDefinitionTargetsFromTokens } from "../../execMacroDefinition";
import { collectRslImportClosure } from "../../indexing/importClosure";
import { moduleReferenceKey } from "../../language/moduleName";
import { normalizeIdentifier, type IRslToken } from "../../parsing/lexer";
import type { IIndexedModule, WorkspaceIndex } from "../../workspaceIndex";
import {
    resolveRslImportContext,
    type IRslResolvedImportContext
} from "../resolvedImportContext";
import { findDoubledNames } from "./doubledNames";
import { RslImporterWinners } from "./importerWinners";

/** Import файла по порядку директив: ключ → имя, как написано. */
export type RslImportNames = ReadonlyMap<string, string>;

/** Почему правку Import делать нельзя. */
export type RslImportChangeProblem =
    /** Import ещё дочитываются или имя ведёт в несколько файлов. */
    | { kind: "unknown"; module: string }
    /** Одноимённое объявление сработает другое. */
    | { kind: "winner"; name: string }
    /** То же у файла, который подключает этот; имени нет — не проверить. */
    | { kind: "importer"; name: string; importer: string };

/**
 * Что изменит правка Import: удаление, добавление или перестановка.
 *
 * Имя видно по всей цепочке Import, и если оно объявлено в двух модулях,
 * сработает одно из них. Какое — справка по языку не говорит, поэтому
 * прежним обязан остаться ответ при обоих порядках:
 *
 *   загрузки: модули идут по директивам, каждый сразу со своими Import;
 *   поиска: сначала сами Import файла, потом Import этих модулей. Так имя
 *   ищет плагин, и переход к объявлению не должен увести в другой файл.
 *
 * Один ответ на всех, кто правит Import: сортировку, удаление, добавление и
 * советы в Problems. Своё правило у каждого расходилось с соседним.
 */
export class RslImportChange {
    private readonly platform: PlatformModuleCatalog | undefined;
    private readonly closures: ReadonlyMap<string, ReadonlySet<string>>;
    private readonly context: IRslResolvedImportContext;
    private doubled: ReadonlyMap<string, readonly string[]> | undefined;
    private importers: RslImporterWinners | undefined;
    private oldLoad: LoadOrder | undefined;
    private oldWinners: ReadonlyMap<string, string> | undefined;

    constructor(
        private readonly index: WorkspaceIndex,
        private readonly uri: string,
        private readonly before: RslImportNames,
        options: {
            /** Имена, которые правка может добавить. */
            added?: RslImportNames;
            platformModules?: PlatformModuleCatalog;
            /** Уже посчитанный контекст файла, если добавлять нечего. */
            context?: IRslResolvedImportContext;
        } = {}
    ) {
        this.platform = options.platformModules;
        this.context = options.context || resolveRslImportContext(index, uri, {
            seedImports: [
                ...new Map([...before, ...options.added || []]).values()
            ],
            platformModules: options.platformModules
        });
        this.closures = new Map(this.context.directImports.map(item =>
            [moduleReferenceKey(item.name), item.closureUris]));
    }

    /** Модуль, о котором судить рано; undefined — известно всё. */
    unknown(): RslImportChangeProblem | undefined {
        const item = this.context.directImports.find(value =>
            value.kind === "ambiguous" || value.completeness === "loading");

        return item && { kind: "unknown", module: item.name };
    }

    /** Что сломает такой набор Import; undefined — ничего. */
    problem(after: RslImportNames): RslImportChangeProblem | undefined {
        if (sameKeys([...this.before.keys()], [...after.keys()])) {
            return undefined;
        }

        return this.ownProblem(after) || this.importerProblem(after);
    }

    /** То же для совета: его выполняют вместе с советами других файлов. */
    adviceProblem(after: RslImportNames): RslImportChangeProblem | undefined {
        const found = this.problem(after);

        if (found) {
            return found;
        }

        const shaky = this.importerWinners()
            .shakyWithOthers([...after.values()]);

        return shaky && { kind: "importer", ...shaky };
    }

    private importerProblem(
        after: RslImportNames
    ): RslImportChangeProblem | undefined {
        const found = this.importerWinners().problem([...after.values()]);

        return found && { kind: "importer", ...found };
    }

    private importerWinners(): RslImporterWinners {
        return this.importers ||= new RslImporterWinners(
            this.index, this.uri, [...this.before.values()], this.platform
        );
    }

    private ownProblem(
        after: RslImportNames
    ): RslImportChangeProblem | undefined {
        const doubled = this.doubledNames();

        if (doubled.size === 0) {
            return undefined;
        }

        const old = this.oldLoad ||= this.loadOrder(this.before);
        const next = this.loadOrder(after);
        const winners = this.oldWinners ||= this.winners(this.before);
        const nextWinners = this.winners(after);

        for (const [name, owners] of doubled) {
            const winner = winners.get(name);

            if (
                winner !== undefined && winner !== nextWinners.get(name) ||
                !sameLoadOrder(owners, old, next)
            ) {
                return { kind: "winner", name };
            }
        }

        return undefined;
    }

    /** Имена, объявленные в двух видимых модулях: имя → файлы. */
    private doubledNames(): ReadonlyMap<string, readonly string[]> {
        if (!this.doubled) {
            const uris = new Set([...this.closures.values()]
                .flatMap(item => [...item]));
            const names = findDoubledNames([...uris]
                .filter(uri => uri !== this.uri)
                .map(uri => this.index.getModule(uri))
                .filter((item): item is IIndexedModule => item !== undefined));

            /* Своё объявление сильнее любого из импортированных. */
            this.index.getModule(this.uri)?.symbolTree.children.forEach(
                symbol => names.delete(normalizeIdentifier(symbol.name))
            );
            this.doubled = new Map([...names].map(([name, owners]) =>
                [name, owners.map(({ module }) => module.uri)]));
        }

        return this.doubled;
    }

    /** Чьё объявление найдёт поиск имени при таких Import. */
    private winners(names: RslImportNames): ReadonlyMap<string, string> {
        const result = new Map<string, string>();
        const order = new Map(collectRslImportClosure(this.index, this.uri, {
            seedImports: [...names.values()],
            skipName: name => this.platform?.importsPlatformModule(
                name,
                written => this.index.resolveWorkspaceFile(written).kind !==
                    "missing"
            ) === true
        }).modules.map((module, at) => [module.uri, at]));

        for (const [name, owners] of this.doubledNames()) {
            let first: string | undefined;

            for (const uri of owners) {
                const at = order.get(uri);

                if (at !== undefined && (
                    first === undefined || at < (order.get(first) as number)
                )) {
                    first = uri;
                }
            }

            if (first !== undefined) {
                result.set(name, first);
            }
        }

        return result;
    }

    private loadOrder(names: RslImportNames): LoadOrder {
        const result: LoadOrder = new Map();

        [...names.keys()].forEach((key, at) => {
            for (const uri of this.closures.get(key) || []) {
                if (!result.has(uri)) {
                    result.set(uri, { key, at });
                }
            }
        });

        return result;
    }
}

/** Import из текста: повторы не считаются. */
export function importNamesOf(tokens: IRslToken[]): Map<string, string> {
    const result = new Map<string, string>();

    for (const { moduleName } of GetImportDefinitionTargetsFromTokens(tokens)) {
        const key = moduleReferenceKey(moduleName);

        if (!result.has(key)) {
            result.set(key, moduleName);
        }
    }

    return result;
}

/** Через какой Import и каким по счёту модуль загружается впервые. */
type LoadOrder = Map<string, { key: string; at: number }>;

/**
 * Загружаются ли модули в прежней очерёдности.
 *
 * Добавленный модуль обязан загрузиться после прежних: иначе его функция
 * перехватит вызовы, которые шли в одноимённую из уже подключённого.
 */
function sameLoadOrder(
    owners: readonly string[],
    old: LoadOrder,
    next: LoadOrder
): boolean {
    return owners.every((left, at) => owners.slice(at + 1).every(right =>
        sameRelativeOrder(left, right, old, next)));
}

/**
 * Два модуля одного Import загружаются в порядке, который задан внутри него,
 * — но только пока оба приходят через тот же самый Import.
 */
function sameRelativeOrder(
    left: string,
    right: string,
    old: LoadOrder,
    next: LoadOrder
): boolean {
    const [a, b, c, d] =
        [old.get(left), old.get(right), next.get(left), next.get(right)];

    if (!a && !b) {
        /* Оба новые: прежних вызовов у них нет. */
        return true;
    }

    if (!c || !d) {
        return false;
    }

    if (!a || !b) {
        return a ? c.at < d.at : d.at < c.at;
    }

    return a.at === b.at || c.at === d.at
        ? a.key === b.key && c.key === d.key && a.key === c.key
        : a.at < b.at === c.at < d.at;
}

export function sameKeys(
    left: readonly string[],
    right: readonly string[]
): boolean {
    return left.length === right.length &&
        left.every((item, at) => item === right[at]);
}
