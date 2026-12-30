import { normalizeIdentifier } from "../../parsing/lexer";
import {
    declarationLine,
    hiddenDeclarations,
    type IFoundDeclaration,
    key,
    searched,
    visibleFiles
} from "../declarations";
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
    const classes: IFoundDeclaration[] = [];

    for (const { file, record } of catalog.allRecords()) {
        for (const declaration of record.declarations) {
            if (declaration.kind === "class") {
                classes.push({ file, declaration });
            }
        }

        /* Private-классы и классы внутри Macro — такие же наследники. */
        for (const item of hiddenDeclarations(file, record.details?.hidden)) {
            if (item.declaration.kind === "class") {
                classes.push(item);
            }
        }
    }

    const wanted = normalizeIdentifier(name);
    const roots = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === wanted
    );

    if (roots.length === 0) {
        const platform = platformClass(name);

        if (platform) {
            return platformHierarchy(args, catalog, classes, platform);
        }

        throw new QueryError("класс не найден: " + name, 1);
    }

    const both = !args.up && !args.down;
    const lines: IQueryLine[] = [];

    for (const root of roots) {
        if (args.up || both) {
            /* Предки: от ближайшего к дальнему, со знаком глубины. */
            const chain: IFoundDeclaration[] = [];
            const seen = new Set<string>([wanted]);
            let current = root;

            while (current.declaration.baseClassName) {
                const base = normalizeIdentifier(current.declaration.baseClassName);

                if (seen.has(base)) {
                    break;
                }

                seen.add(base);
                const next = pickClass(catalog, classes, base, current.file);

                if (!next) {
                    const platform = platformClass(current.declaration.baseClassName);

                    if (platform) {
                        platformAncestors(platform).forEach(item => chain.push({
                            file: "",
                            declaration: {
                                ...current.declaration,
                                name: platformClassText(item),
                                baseClassName: undefined
                            }
                        }));
                        break;
                    }

                    chain.push({
                        file: "",
                        declaration: {
                            ...current.declaration,
                            name: current.declaration.baseClassName,
                            baseClassName: undefined
                        }
                    });
                    break;
                }

                chain.push(next);
                current = next;
            }

            chain.reverse().forEach((item, index) => lines.push({
                ...(item.file
                    ? declarationLine(catalog, item)
                    : {
                        file: "",
                        line: 0,
                        text: item.declaration.name.startsWith("class ")
                            ? item.declaration.name
                            : "class " + item.declaration.name +
                                "  (не найден в проекте)"
                    }),
                depth: index,
                note: "ancestor"
            }));
        }

        const rootDepth = lines.filter(line => line.note === "ancestor").length;

        lines.push({
            ...declarationLine(catalog, root),
            depth: rootDepth,
            note: "self"
        });

        if (args.down || both) {
            const descend = (parent: string, depth: number, seen: Set<string>): void => {
                for (const item of classes) {
                    const base = item.declaration.baseClassName;

                    if (!base || normalizeIdentifier(base) !== parent) {
                        continue;
                    }

                    const own = normalizeIdentifier(item.declaration.name);

                    if (seen.has(own)) {
                        continue;
                    }

                    lines.push({
                        ...declarationLine(catalog, item),
                        depth,
                        note: "descendant"
                    });
                    descend(own, depth + 1, new Set([...seen, own]));
                }
            };

            descend(wanted, rootDepth + 1, new Set([wanted]));
        }
    }

    const place = (line: IQueryLine): string => line.file + ":" + line.line;
    const own = lines.find(line => line.note === "self");
    const descendants = lines.filter(line => line.note === "descendant");
    const parts = [roots[0].declaration.name + ": объявлений " + roots.length];

    if (args.up || both) {
        parts.push("предков " + lines.filter(line => line.note === "ancestor").length);
    }

    if (args.down || both) {
        const direct = descendants.filter(line =>
            line.depth === (own?.depth || 0) + 1
        );

        parts.push(
            "прямых наследников " + new Set(direct.map(place)).size,
            "всего " + new Set(descendants.map(place)).size
        );
    }

    return {
        summary: [parts.join(", ") + "; " + searched(catalog)],
        lines
    };
}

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
    classes: readonly IFoundDeclaration[],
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

            for (const item of classes) {
                const base = item.declaration.baseClassName;
                const own = normalizeIdentifier(item.declaration.name);

                if (
                    base &&
                    normalizeIdentifier(base) === normalizeIdentifier(parent) &&
                    !seen.has(own)
                ) {
                    projectCount++;
                    lines.push({
                        ...declarationLine(catalog, item),
                        depth,
                        note: "descendant"
                    });
                    descend(item.declaration.name, depth + 1, new Set([...seen, own]));
                }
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
        summary: [parts.join(", ") + "; " + searched(catalog)],
        lines
    };
}

/** Класс по имени: сперва среди видимых из файла, затем любой. */
function pickClass(
    catalog: RslCliCatalog,
    classes: readonly IFoundDeclaration[],
    name: string,
    fromFile: string
): IFoundDeclaration | undefined {
    const candidates = classes.filter(item =>
        normalizeIdentifier(item.declaration.name) === name
    );

    if (candidates.length <= 1) {
        return candidates[0];
    }

    const visible = new Set(visibleFiles(catalog, fromFile).map(key));

    return candidates.find(item => visible.has(key(item.file))) ||
        candidates[0];
}
