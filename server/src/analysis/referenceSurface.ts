import { normalizeIdentifier } from "../parsing/lexer";
import type { IRslDeclarationDescriptor } from "./declarationExtractor";
import { hashReferenceIdentifier } from "./referenceSourceFacts";

/**
 * Что модуль показывает другим файлам — числами, чтобы сравнивать.
 *
 * Пары «хэш имени, хэш смысла», по возрастанию имени. Первая пара — общая:
 * Import и базовые классы. Через них до файла доходят имена, которых в самом
 * модуле нет, и сказать, чьи ссылки это меняет, по именам нельзя.
 *
 * Положение и подпись в смысл не входят: от них ссылка никуда не переедет.
 */

export interface IRslSurfaceChange {
    /** Изменилось то, что видно через модуль: Import или базовый класс. */
    everything: boolean;
    /** Хэши появившихся, исчезнувших и изменившихся имён. */
    names: number[];
}

export function rslSurfaceOf(
    declarations: readonly IRslDeclarationDescriptor[],
    imports: readonly string[]
): number[] {
    const names = new Map<number, number>();
    const through = imports.map(name => normalizeIdentifier(name));
    const visit = (
        items: readonly IRslDeclarationDescriptor[],
        owner: string
    ): void => {
        for (const item of items) {
            if (item.isParameter) {
                continue;
            }

            const name = normalizeIdentifier(item.name);
            const key = hashReferenceIdentifier(name);
            const meaning = hashReferenceIdentifier([
                owner, item.kind, item.visibility,
                item.isMethod ? "m" : "", item.isProperty ? "p" : "",
                item.isConstant ? "c" : "",
                item.typeName || "", item.returnType || ""
            ].join("\0"));

            if (item.baseClassName) {
                through.push(name + "<" + item.baseClassName);
            }

            /* Порядок одноимённых важен: побеждает одно из объявлений. */
            names.set(key, (Math.imul(names.get(key) || 0, 31) + meaning) >>> 0);
            visit(item.children, owner + "/" + name);
        }
    };

    visit(declarations, "");

    return [
        0, hashReferenceIdentifier(through.join("\0")),
        ...[...names].sort((left, right) => left[0] - right[0]).flat()
    ];
}

export function diffRslSurface(
    before: readonly number[],
    after: readonly number[]
): IRslSurfaceChange {
    if (before[1] !== after[1]) {
        return { everything: true, names: [] };
    }

    const names: number[] = [];
    let left = 2;
    let right = 2;

    while (left < before.length || right < after.length) {
        const old = left < before.length ? before[left] : Infinity;
        const fresh = right < after.length ? after[right] : Infinity;

        if (old === fresh) {
            if (before[left + 1] !== after[right + 1]) {
                names.push(old);
            }

            left += 2;
            right += 2;
        } else if (old < fresh) {
            names.push(old);
            left += 2;
        } else {
            names.push(fresh);
            right += 2;
        }
    }

    return { everything: false, names };
}
