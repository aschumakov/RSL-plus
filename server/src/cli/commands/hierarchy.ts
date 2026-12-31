import { normalizeIdentifier } from "../../parsing/lexer";
import { RslClassLineage } from "../classLineage";
import { declarationLine, searched } from "../declarations";
import { type IFoundDeclaration, placeKey } from "../foundDeclarations";
import {
    type IPlatformClass,
    platformChildren,
    platformClass
} from "../../builtins/platformReference";
import type { RslCliCatalog } from "../../indexing/projectCatalog";
import { type IRslQueryArguments, QueryError } from "../queryArguments";
import type { IQueryAnswer, IQueryLine } from "../queryOutput";

/**
 * Команда hierarchy: предки и наследники класса.
 */

export function hierarchy(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    name: string
): IQueryAnswer {
    /* Private-классы и классы внутри Macro — такие же наследники. */
    const lineage = new RslClassLineage(catalog, [
        ...catalog.allRecords(),
        ...catalog.libraryRecords()
            .map(item => ({ ...item, library: "used" as const }))
    ]);
    const named = lineage.named(name);
    /* Закрытый класс поставки спрашивают, только если другого нет. */
    const known = named.filter(item => !item.library || !item.hidden);
    const roots = known.length > 0 ? known : named;

    if (roots.length === 0) {
        const platform = platformClass(name);

        if (platform) {
            return platformHierarchy(args, catalog, lineage, platform);
        }

        throw new QueryError("класс не найден: " + name, 1);
    }

    const both = !args.up && !args.down;
    const lines: IQueryLine[] = [];
    /* Одноимённые классы — разные деревья: считать надо в каждом своё. */
    const ancestors = new Set<string>();
    const direct = new Set<string>();
    const descendants = new Set<string>();
    const place = (line: IQueryLine): string =>
        line.file + ":" + line.line + ":" + line.text;

    for (const root of roots) {
        const chain = args.up || both ? ancestorLines(catalog, lineage, root) : [];

        chain.forEach((line, depth) => {
            ancestors.add(place(line));
            lines.push({ ...line, depth, note: "ancestor" });
        });
        lines.push({
            ...declarationLine(catalog, root), depth: chain.length, note: "self"
        });

        if (args.down || both) {
            for (const line of descendantLines(
                catalog, lineage, root, chain.length + 1
            )) {
                descendants.add(place(line));

                if (line.depth === chain.length + 1) {
                    direct.add(place(line));
                }

                lines.push(line);
            }
        }
    }

    const parts = [roots[0].declaration.name + ": объявлений " + roots.length];

    if (args.up || both) {
        parts.push("предков " + ancestors.size);
    }

    if (args.down || both) {
        parts.push(
            "прямых наследников " + direct.size, "всего " + descendants.size
        );
    }

    return {
        summary: [parts.join(", ") + "; " + searched(catalog, true)],
        lines
    };
}

/** Предки от дальнего к ближнему; цепочка продолжается и в платформе. */
function ancestorLines(
    catalog: RslCliCatalog,
    lineage: RslClassLineage,
    root: IFoundDeclaration
): IQueryLine[] {
    const chain: IQueryLine[] = [];
    const seen = new Set([placeOf(root)]);
    const outside = (text: string): void => {
        chain.push({ file: "", line: 0, text });
    };

    for (let current = root; current.declaration.baseClassName;) {
        const base = current.declaration.baseClassName;
        const next = lineage.base(current);

        if (!next) {
            const count = lineage.doubtfulBases(current).length;
            const platform = count === 0 ? platformClass(base) : undefined;

            if (platform) {
                platformAncestors(platform)
                    .forEach(item => outside(platformClassText(item)));
            } else {
                outside("class " + base + (count > 0
                    ? "  (одноимённых классов " + count +
                        ", какой из них — по Import не видно)"
                    : "  (не найден в проекте)"));
            }

            break;
        }

        if (seen.has(placeOf(next))) {
            break;
        }

        seen.add(placeOf(next));
        chain.push(declarationLine(catalog, next));
        current = next;
    }

    return chain.reverse();
}

/** Наследники, каждый сразу за своим предком. */
function descendantLines(
    catalog: RslCliCatalog,
    lineage: RslClassLineage,
    root: IFoundDeclaration,
    from: number
): IQueryLine[] {
    const lines: IQueryLine[] = [];
    const descend = (
        parent: IFoundDeclaration,
        depth: number,
        seen: ReadonlySet<string>
    ): void => {
        for (const { item, sure } of lineage.heirs(parent)) {
            if (seen.has(placeOf(item))) {
                continue;
            }

            const line = declarationLine(catalog, item);

            lines.push({
                ...line,
                text: line.text + (sure
                    ? "" : "  (предок — один из одноимённых, какой — не видно)"),
                depth,
                note: "descendant"
            });
            descend(item, depth + 1, new Set([...seen, placeOf(item)]));
        }
    };

    descend(root, from, new Set([placeOf(root)]));

    return lines;
}

const placeOf = ({ file, declaration }: IFoundDeclaration): string =>
    placeKey(file, declaration.selectionStart);

/** Строка класса платформы в иерархии. */
function platformClassText(item: IPlatformClass): string {
    return "class " + item.name +
        (item.bases.length ? " (" + item.bases.join(", ") + ")" : "") +
        "  — платформа, Import " + item.module +
        (item.summary ? "; " + item.summary : "");
}

/** Класс платформы и его предки по справке, от него к дальнему. */
function platformAncestors(start: IPlatformClass): IPlatformClass[] {
    const chain = [start];
    const seen = new Set([normalizeIdentifier(start.name)]);

    for (let current = start; current.bases.length > 0;) {
        const next = platformClass(current.bases[0]);

        if (!next || seen.has(normalizeIdentifier(next.name))) {
            break;
        }

        seen.add(normalizeIdentifier(next.name));
        chain.push(next);
        current = next;
    }

    return chain;
}

/**
 * Иерархия класса платформы: предки по справке, наследники — и в
 * платформе, и в проекте.
 *
 * Раньше на RsbBBPayment ответом было «класс не найден»: иерархия знала
 * только классы проекта, а агент спрашивает и про платформу.
 */
function platformHierarchy(
    args: IRslQueryArguments,
    catalog: RslCliCatalog,
    lineage: RslClassLineage,
    root: IPlatformClass
): IQueryAnswer {
    const both = !args.up && !args.down;
    const lines: IQueryLine[] = [];
    const ancestors = args.up || both ? platformAncestors(root).slice(1).reverse() : [];

    ancestors.forEach((item, depth) => lines.push({
        file: "",
        line: 0,
        text: platformClassText(item),
        depth,
        note: "ancestor"
    }));
    lines.push({
        file: "",
        line: 0,
        text: platformClassText(root),
        depth: ancestors.length,
        note: "self"
    });

    let platformCount = 0;
    let projectCount = 0;

    if (args.down || both) {
        const descend = (parent: string, depth: number, seen: Set<string>): void => {
            for (const item of platformChildren(parent)) {
                const own = normalizeIdentifier(item.name);

                if (!seen.has(own)) {
                    platformCount++;
                    lines.push({
                        file: "",
                        line: 0,
                        text: platformClassText(item),
                        depth,
                        note: "descendant"
                    });
                    descend(item.name, depth + 1, new Set([...seen, own]));
                }
            }

            for (const item of lineage.platformHeirs(parent)) {
                const below = descendantLines(catalog, lineage, item, depth + 1);

                projectCount += 1 + below.length;
                lines.push(
                    {
                        ...declarationLine(catalog, item),
                        depth,
                        note: "descendant"
                    },
                    ...below
                );
            }
        };

        descend(root.name, ancestors.length + 1, new Set([normalizeIdentifier(root.name)]));
    }

    const parts = [root.name + ": класс платформы, Import " + root.module];

    if (args.up || both) {
        parts.push("предков " + ancestors.length);
    }

    if (args.down || both) {
        parts.push("наследников в платформе " + platformCount + ", в проекте " + projectCount);
    }

    return {
        summary: [parts.join(", ") + "; " + searched(catalog, true)],
        lines
    };
}
