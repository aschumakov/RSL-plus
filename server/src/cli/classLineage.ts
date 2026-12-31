/*
 * Предки и наследники классов для команд запросов: один ответ для hierarchy
 * и для видимости приватных членов.
 *
 * Класс определяется файлом и местом объявления, а не именем: одноимённых в
 * проекте сотни. Который из них предок, решает findRslBaseClass — то же
 * правило, что в редакторе.
 */

import {
    findRslBaseClass,
    type IRslBaseClass
} from "../analysis/imports/baseClass";
import { addToGroup } from "../core/groups";
import type { IRslCatalogRecord } from "../indexing/catalogStore";
import type { RslCliCatalog } from "../indexing/projectCatalog";
import { normalizeIdentifier } from "../parsing/lexer";
import {
    hiddenDeclarations,
    type IFoundDeclaration,
    placeKey,
    publicDeclarations,
    visibleFiles
} from "./foundDeclarations";

export interface ILineageFile {
    file: string;
    record: IRslCatalogRecord;
    library?: IFoundDeclaration["library"];
}

type IBaseAnswer = IRslBaseClass<IFoundDeclaration>;

/** Подключивших больше — спор одноимённых классов не решается. */
const MAX_JUDGES = 50;
/** Область самого файла: у вложенных областей — место их объявления. */
const FILE_SCOPE = -1;

export class RslClassLineage {
    private readonly byName = new Map<string, IFoundDeclaration[]>();
    private readonly byBase = new Map<string, IFoundDeclaration[]>();
    private readonly bases = new Map<string, IBaseAnswer>();
    /** Что может стоять вокруг класса: Macro и классы файла по порядку. */
    private readonly holders = new Map<string, IFoundDeclaration[]>();
    private readonly searchOrder = new Map<string, readonly string[]>();
    private readonly files: readonly ILineageFile[];
    private importers: Map<string, string[]> | undefined;

    /** Порядок файлов важен: из равных выбирается первый. */
    constructor(
        private readonly catalog: RslCliCatalog,
        files: Iterable<ILineageFile>
    ) {
        this.files = [...files];

        for (const { file, record, library } of this.files) {
            const seen = new Set<number>();

            for (const found of allDeclarations(file, record)) {
                const { kind, name, baseClassName, selectionStart } =
                    found.declaration;

                if (kind !== "class" || seen.has(selectionStart)) {
                    continue;
                }

                seen.add(selectionStart);
                const item = library ? { ...found, library } : found;

                addToGroup(this.byName, normalizeIdentifier(name), item);

                if (baseClassName) {
                    addToGroup(
                        this.byBase, normalizeIdentifier(baseClassName), item
                    );
                }
            }
        }
    }

    named(name: string): readonly IFoundDeclaration[] {
        return this.byName.get(normalizeIdentifier(name)) || [];
    }

    classesOf(file: string): IFoundDeclaration[] {
        return [...this.byName.values()].flat().filter(item => item.file === file);
    }

    /** Прямой предок, если известно, какой именно. */
    base(item: IFoundDeclaration): IFoundDeclaration | undefined {
        return this.baseOf(item).found;
    }

    /** Одноимённые классы, один из которых — предок. */
    doubtfulBases(item: IFoundDeclaration): readonly IFoundDeclaration[] {
        return this.baseOf(item).doubtful;
    }

    /** Прямые наследники; sure — предок именно этот, а не одноимённый. */
    heirs(item: IFoundDeclaration): { item: IFoundDeclaration; sure: boolean }[] {
        const wanted = keyOf(item);

        return this.withBase(item.declaration.name)
            .map(heir => ({ item: heir, sure: this.base(heir) !== undefined }))
            .filter(({ item: heir }) => {
                const { found, doubtful } = this.baseOf(heir);

                return (found ? [found] : doubtful)
                    .some(base => keyOf(base) === wanted);
            });
    }

    /** Наследники класса платформы: своего с таким именем у них нет. */
    platformHeirs(name: string): IFoundDeclaration[] {
        return this.withBase(name).filter(heir => {
            const { found, doubtful } = this.baseOf(heir);

            return !found && doubtful.length === 0;
        });
    }

    private withBase(name: string): readonly IFoundDeclaration[] {
        return this.byBase.get(normalizeIdentifier(name)) || [];
    }

    private baseOf(item: IFoundDeclaration): IBaseAnswer {
        const key = keyOf(item);
        let answer = this.bases.get(key);

        if (!answer) {
            answer = this.findBase(item);
            this.bases.set(key, answer);
        }

        return answer;
    }

    private findBase(item: IFoundDeclaration): IBaseAnswer {
        const name = item.declaration.baseClassName;

        if (!name) {
            return { doubtful: [] };
        }

        const own = keyOf(item);

        return findRslBaseClass({
            name,
            named: this.named(name).filter(other => keyOf(other) !== own),
            scopes: this.scopesOf(item),
            scopeOf: other => other.file === item.file
                ? this.scopesOf(other)[0] : undefined,
            isOpen: other => !other.hidden && !other.container,
            fileOf: other => other.file,
            searchOrder: () => this.orderFrom(item.file),
            fromImporters: () => this.broughtTo(item.file, name),
            byNameAlone: true
        });
    }

    /** Откуда этот класс берут файлы, подключившие данный. */
    private broughtTo(file: string, name: string): string[] {
        const above = new Set([file]);

        for (const item of above) {
            (this.importersOf().get(item) || [])
                .forEach(importer => above.add(importer));
        }

        above.delete(file);

        const owners = new Set(this.named(name)
            .filter(item => !item.hidden && !item.container)
            .map(item => item.file));

        return above.size > MAX_JUDGES ? [] : [...above].flatMap(judge =>
            this.orderFrom(judge).find(item => owners.has(item)) || []);
    }

    /** Кто кого подключает: нужно только спорным классам. */
    private importersOf(): Map<string, string[]> {
        if (!this.importers) {
            this.importers = new Map();

            for (const { file, record } of this.files) {
                for (const target of record.imports.flatMap(name =>
                    this.catalog.resolveModule(name))) {
                    addToGroup(this.importers, target, file);
                }
            }
        }

        return this.importers;
    }

    private orderFrom(file: string): readonly string[] {
        let order = this.searchOrder.get(file);

        if (!order) {
            order = visibleFiles(this.catalog, file);
            this.searchOrder.set(file, order);
        }

        return order;
    }

    /** Области вокруг объявления, от ближней к файлу. */
    private scopesOf(item: IFoundDeclaration): number[] {
        const scopes: number[] = [];

        for (
            let around = this.enclosing(item);
            around;
            around = this.enclosing(around)
        ) {
            scopes.push(around.declaration.selectionStart);
        }

        return [...scopes, FILE_SCOPE];
    }

    /**
     * Macro или класс, внутри которого стоит объявление.
     *
     * Запись называет их по имени; одноимённые Macro бывают в разных классах,
     * поэтому берётся последний перед объявлением. Из Macro и класса ближе
     * тот, что начат позже.
     */
    private enclosing(item: IFoundDeclaration): IFoundDeclaration | undefined {
        if (!item.inside && !item.container) {
            return undefined;
        }

        const start = item.declaration.selectionStart;
        const container = item.container?.name.split(".").pop();
        const isAround = ({ declaration }: IFoundDeclaration): boolean => {
            const name = declaration.kind === "macro"
                ? item.inside
                : declaration.kind === "class" ? container : undefined;

            return name !== undefined && declaration.selectionStart < start &&
                normalizeIdentifier(declaration.name) === normalizeIdentifier(name);
        };

        return this.holdersOf(item.file).filter(isAround).pop();
    }

    private holdersOf(file: string): IFoundDeclaration[] {
        let holders = this.holders.get(file);

        if (!holders) {
            const record = this.catalog.record(file);

            holders = (record ? [...allDeclarations(file, record)] : [])
                .filter(({ declaration }) => declaration.kind !== "variable")
                .sort((left, right) => left.declaration.selectionStart -
                    right.declaration.selectionStart);
            this.holders.set(file, holders);
        }

        return holders;
    }
}

const keyOf = (item: IFoundDeclaration): string =>
    placeKey(item.file, item.declaration.selectionStart);

function* allDeclarations(
    file: string,
    record: IRslCatalogRecord
): Iterable<IFoundDeclaration> {
    yield* publicDeclarations(file, record.declarations);
    yield* hiddenDeclarations(file, record.details?.hidden);
}
