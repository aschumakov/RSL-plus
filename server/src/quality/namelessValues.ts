import { rangeInModule } from "../core/documentPosition";
import { isSymbolToken, type IRslToken } from "../parsing/lexer";
import type { IIndexedModule } from "../workspaceIndex";
import {
    excerpt,
    isSemicolon,
    openBracketBefore,
    wordOf
} from "../analysis/codeUnits";
import type { IRslQualityDetail, IRslQualityFinding } from "./qualityTypes";

const EQUALITY = new Set(["==", "!=", "<>"]);
/** Столько значений показываем: дальше список уже никто не читает. */
const MAX_VALUES = 15;
/** Столько строк называем у одного значения. */
const NAMED_LINES = 5;

/**
 * Значения, которые просятся в константы: `== "EURIKZKA"`, `key == 27`.
 *
 * Считаются только сравнения на равенство: повторяющийся текст сообщения или
 * заголовок отчёта константа понятнее не сделает — на рабочем проекте таких
 * повторов 58 тысяч. Одна цифра, один символ, 10, 100 и 0.01 понятны и так.
 */
export function findNamelessValues(
    module: IIndexedModule,
    tokens: readonly IRslToken[],
    minimum: number
): IRslQualityFinding[] {
    const found = new Map<string, IRslToken[]>();

    for (let at = 0; at < tokens.length; at++) {
        if (!needsName(tokens[at]) || !isCompared(tokens, at)) {
            continue;
        }

        const places = found.get(tokens[at].raw);

        if (places) {
            places.push(tokens[at]);
        } else {
            found.set(tokens[at].raw, [tokens[at]]);
        }
    }

    const values = [...found.values()]
        .filter(places => places.length >= minimum)
        .sort((left, right) => right.length - left.length);

    if (values.length === 0) {
        return [];
    }

    const constants = namedValues(module.syntax.tokens);
    const details = values.slice(0, MAX_VALUES).map((places):
        IRslQualityDetail => {
        const [first] = places;
        const constant = constants.get(first.raw);

        return {
            range: rangeInModule(module, first.start, first.end),
            /* Из текста отчёта: пароля в строке подключения там уже нет. */
            text: excerpt(module.source, first.start, first.end) +
                `: сравнений ${places.length}, ` +
                describeLines(places) +
                (constant ? `; константа уже есть: ${constant}` : "")
        };
    });

    return [{
        rule: "constant",
        level: "low",
        range: details[0].range,
        message: values.length === 1
            ? `Значение ${details[0].text}`
            : `Значений, которые сравниваются в нескольких местах: ${
                values.length}`,
        advice: "Вынесите в константы: имя объяснит смысл, а опечатку в " +
            "имени, в отличие от опечатки в значении, видно сразу.",
        details: values.length > 1 ? details : undefined
    }];
}

function needsName(token: IRslToken): boolean {
    if (token.kind === "string") {
        const text = token.raw.slice(1, -1).trim();

        return text.length > 1 && /[\p{L}\d]/u.test(text);
    }

    if (token.kind !== "number") {
        return false;
    }

    const digits = token.raw.replace(/\D/gu, "");

    return digits.length > 1 && !/^0*10*$|^0+$/u.test(digits);
}

/** Длина строки — не код и не признак: `StrLen(iin) == 12`. */
function isCompared(tokens: readonly IRslToken[], at: number): boolean {
    if (isEquality(tokens[at - 1])) {
        return wordOf(tokens[calleeBefore(tokens, at - 2)]) !== "strlen";
    }

    return isEquality(tokens[at + 1]) && wordOf(tokens[at + 2]) !== "strlen";
}

function isEquality(token: IRslToken | undefined): boolean {
    return token?.kind === "symbol" && EQUALITY.has(token.raw);
}

/** Имя вызова, который кончается этой скобкой; иначе сама лексема. */
function calleeBefore(tokens: readonly IRslToken[], end: number): number {
    const open = isSymbolToken(tokens[end], ")")
        ? openBracketBefore(tokens, end)
        : -1;

    return open < 0 ? end : open - 1;
}

function describeLines(places: readonly IRslToken[]): string {
    const lines = [...new Set(places.map(token => token.line + 1))];

    return (lines.length === 1 ? "строка " : "строки ") +
        lines.slice(0, NAMED_LINES).join(", ") +
        (lines.length > NAMED_LINES
            ? ` и ещё ${lines.length - NAMED_LINES}`
            : "");
}

/** Значение → имя: `Const OurBIC = "EURIKZKA"`. */
function namedValues(tokens: readonly IRslToken[]): Map<string, string> {
    const result = new Map<string, string>();

    for (let at = 0; at < tokens.length; at++) {
        if (wordOf(tokens[at]) !== "const") {
            continue;
        }

        let name = "";

        for (at++; at < tokens.length && !isSemicolon(tokens[at]); at++) {
            if (
                tokens[at].kind === "identifier" &&
                (!name || isSymbolToken(tokens[at - 1], ","))
            ) {
                name = tokens[at].raw;
            } else if (
                isSymbolToken(tokens[at - 1], "=") &&
                !result.has(tokens[at].raw)
            ) {
                result.set(tokens[at].raw, name);
            }
        }
    }

    return result;
}
