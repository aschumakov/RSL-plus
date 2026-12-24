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

/** Подключивших больше — спор одноимённых объявлений решают первые. */
const MAX_JUDGES = 50;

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
        platform?: PlatformModuleCatalog
    ) {
        this.links = new RslImportLinks(index, platform);
    }

    /**
     * Чьё объявление достанется имени, которого нет ни в файле, ни в его
     * Import. Обычно файл один; подключённый из разных мест файл может
     * получать и разные одноимённые.
     */
    ownersOf(uri: string, name: string): readonly string[] {
        const wanted = normalizeIdentifier(name);
        const exporters = this.index.projectExports.who(wanted);

        return exporters.size === 0
            ? []
            : this.links.once("owners " + wanted + " " + uriKey(uri), () =>
                this.findOwners(uri, wanted, [...exporters]));
    }

    leadsTo(uri: string, name: string, target: string): boolean {
        return this.ownersOf(uri, name).some(owner => sameUri(owner, target));
    }

    /** Подключает ли кто-то файл вместе с одним из этих. */
    isBeside(uri: string, files: ReadonlySet<string>): boolean {
        return this.above(uri).some(item => files.has(uriKey(item)));
    }

    /** Все файлы, которые кто-то подключает вместе с этим. */
    besides(uri: string): Set<string> {
        const result = new Set<string>([uri, ...this.above(uri)]);

        for (const item of result) {
            this.links.of(item).forEach(target => result.add(target));
        }

        return result;
    }

    private findOwners(
        uri: string,
        name: string,
        exporters: readonly string[]
    ): readonly string[] {
        const above = this.above(uri);

        if (above.length === 0) {
            return [];
        }

        const judges = new Set(above.map(uriKey));
        const reached = exporters.filter(owner => !sameUri(owner, uri) &&
            (judges.has(uriKey(owner)) || this.isBeside(owner, judges)));

        if (reached.length < 2) {
            return reached;
        }

        const winners = new Set<string>();

        for (const judge of above.slice(0, MAX_JUDGES)) {
            const winner = this.index.projectExports.of(judge).has(name)
                ? judge
                : firstOf(reached, this.links.searchOrder(judge));

            if (winner) {
                winners.add(winner);
            }
        }

        return winners.size > 0 ? [...winners] : reached;
    }

    /** Кто подключает файл сам или через других: ближние первыми. */
    private above(uri: string): readonly string[] {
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
 * Обращение, которое может вести к имени подключившего файла: вызов или база
 * класса. Прочие неизвестные имена — обычно необъявленные переменные.
 */
export function isRslImporterNamePlace(
    tokens: readonly IRslToken[],
    at: number
): boolean {
    const previous = normalizeIdentifier(tokens[at - 1]?.raw || "");

    return !isRslKeyword(tokens[at].value) && !isAfterDot(tokens, at) && (
        isSymbolToken(tokens[at + 1], "(") &&
            previous !== "macro" && previous !== "class" ||
        previous === "(" &&
            normalizeIdentifier(tokens[at - 2]?.raw || "") === "class"
    );
}
