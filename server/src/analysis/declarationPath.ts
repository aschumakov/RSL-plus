import { normalizeIdentifier } from "../parsing/lexer";
import type { IRslDeclarationDescriptor } from "./declarationExtractor";

/**
 * Имя через точку: «Класс.Метод», «Внешний.Вложенный.Метод».
 *
 * Правило одно для Ctrl+T, команд и инструментов агента: владельца пишут
 * целиком или только его конец.
 */
export interface IRslDottedName {
    /** Последняя часть, в нижнем регистре. */
    name: string;
    /** Всё до неё, в нижнем регистре; пусто — владелец не назван. */
    owner: string;
}

export function splitRslDottedName(written: string): IRslDottedName {
    const parts = normalizeIdentifier(written).split(".")
        .map(part => part.trim());
    const name = parts.pop() || "";

    return { name, owner: parts.filter(part => part).join(".") };
}

/** Подходит ли владелец: «A.B» отвечает и на «B.Метод», и на «A.B.Метод». */
export function isRslOwner(
    container: string | undefined,
    { owner }: IRslDottedName
): boolean {
    return !owner ||
        ("." + normalizeIdentifier(container || "")).endsWith("." + owner);
}

/** Объявление и классы, в которых оно стоит. */
export interface IRslOwnedDeclaration {
    declaration: IRslDeclarationDescriptor;
    /** «Внешний.Вложенный»; пусто у верхнего уровня. */
    container: string;
    /** Сам этот класс. */
    owner?: IRslDeclarationDescriptor;
    /** Приватно само или один из его классов. */
    isPrivate: boolean;
}

/** Верхний уровень файла и члены классов, в том числе вложенных. */
export function* rslOwnedDeclarations(
    declarations: readonly IRslDeclarationDescriptor[],
    container = "",
    isPrivate = false,
    owner?: IRslDeclarationDescriptor
): Iterable<IRslOwnedDeclaration> {
    for (const declaration of declarations) {
        const hidden = isPrivate ||
            !!container && declaration.visibility !== "public";

        yield { declaration, container, owner, isPrivate: hidden };

        if (declaration.kind === "class") {
            yield* rslOwnedDeclarations(
                declaration.children.filter(member => !member.isParameter),
                (container && container + ".") + declaration.name,
                hidden,
                declaration
            );
        }
    }
}
