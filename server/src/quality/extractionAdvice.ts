import { rangeInModule } from "../core/documentPosition";
import { prepareExtractMacro } from "../features/codeActions/extractMacro";
import type { IRslSyntaxNode } from "../parsing/syntaxParser";
import type { IIndexedModule } from "../workspaceIndex";
import type { ICodeUnit } from "../analysis/codeUnits";
import type { IComplexityPart, IUnitComplexity } from "./complexity";
import type { IRslQualityDetail } from "./qualityTypes";

/** Меньше выносить незачем, больше — не упростит, а перенесёт. */
const MIN_LINES = 5;
const MAX_LINES = 150;
/**
 * Блок обязан забирать заметную долю сложности, но не больше порога: в макросе
 * на тысячи строк такой доли нет ни у одного обозримого блока.
 */
const MIN_SHARE = 0.15;
const MIN_COST = 5;
const ENOUGH_COST = 15;
/** Блок со всей сложностью макроса её не убавит, а только перенесёт. */
const MAX_SHARE = 0.75;
const MAX_ADVICE = 3;
/** Проверка блока проходит весь макрос: в огромных пробуем не все. */
const MAX_ATTEMPTS = 25;

/**
 * Цельные блоки, которые можно вынести в процедуру.
 *
 * Предлагаются только те, что пропустит сама команда «вынести операторы в
 * процедуру»: у неё уже есть все правила безопасности — RETURN внутри,
 * переменные, которые читают дальше, — и второй их копии здесь быть не должно.
 */
export function adviseExtraction(
    module: IIndexedModule,
    unit: ICodeUnit,
    complexity: IUnitComplexity,
    maxParameters: number
): IRslQualityDetail[] {
    if (unit.kind !== "macro") {
        return [];
    }

    const enough = Math.min(
        ENOUGH_COST,
        Math.max(MIN_COST, complexity.total * MIN_SHARE)
    );
    const candidates: IComplexityPart[] = [];
    const collect = (parts: readonly IComplexityPart[]): void => {
        for (const part of parts) {
            if (part.total >= enough) {
                if (part.alone <= complexity.total * MAX_SHARE) {
                    candidates.push(part);
                }

                collect(part.parts);
            }
        }
    };
    /** Сложнейшая из двух процедур, которые получатся. */
    const worst = ({ total, alone }: IComplexityPart): number =>
        Math.max(complexity.total - total, alone);

    collect(complexity.parts);
    candidates.sort((left, right) => worst(left) - worst(right));

    const chosen: Array<{ node: IRslSyntaxNode; detail: IRslQualityDetail }> =
        [];
    let attempts = 0;

    for (const { node, total, alone } of candidates) {
        if (chosen.length === MAX_ADVICE || attempts === MAX_ATTEMPTS) {
            break;
        }

        const range = rangeInModule(module, node.start, node.end);
        const lines = range.end.line - range.start.line + 1;

        if (
            /* ELIF, ELSE и ONERROR сами по себе не операторы. */
            node.kind.endsWith("Clause") ||
            lines < MIN_LINES || lines > MAX_LINES ||
            chosen.some(item =>
                item.node.start < node.end && node.start < item.node.end)
        ) {
            continue;
        }

        attempts++;

        const plan = prepareExtractMacro({
            module,
            start: node.start,
            end: node.end
        });

        if (!plan || (
            maxParameters > 0 && plan.parameters.length > maxParameters
        )) {
            continue;
        }

        chosen.push({
            node,
            detail: {
                range,
                text: `сложность ${complexity.total} → ` +
                    `${complexity.total - total}, у новой процедуры ${alone}` +
                    (plan.parameters.length > 0
                        ? ", передать " + plan.parameters.join(", ")
                        : "") +
                    (plan.returned ? ", вернуть " + plan.returned : "")
            }
        });
    }

    return chosen.map(item => item.detail);
}
