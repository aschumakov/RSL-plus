import { clip } from "../core/accountNumbers";
import { lexRsl } from "../parsing/lexer";

/**
 * О чём файл: строка из комментария, с которого он начинается.
 *
 * Имена макросов вроде `b15517.mac` сами ничего не говорят, а назначение
 * почти всегда написано в шапке. Это цитата, а не вывод: шапка бывает и
 * чужой, скопированной вместе с файлом.
 */
export interface IRslFileHeader {
    text: string;
    /** Строки файла, из которых взят текст, с нуля. */
    lines: number[];
}

/** Шапка длиннее — уже история правок. */
const HEAD_LENGTH = 4000;
const TEXT_LIMIT = 160;

const DESCRIPTION =
    /^\$?(?:описание|наименование|назначение|description)\s*:\s*(.*)$/iu;
/** Имя файла, автор, дата: о назначении не говорят. */
const SERVICE = new RegExp(
    "^\\$?(?:file ?name|file|name|module|copyright|customer|created|creation date|" +
    "programmed by|author|update|modified|version|имя файла|файл|модуль|" +
    "библиотека|заказчик|исполнитель|автор|разработал|создал|дата создания|" +
    "дата)\\s*[.:]", "iu"
);
/** Чей файл, из какой подсистемы и кто его переделывал: ниже бывает точнее. */
const COMMON = new RegExp(
    "^(?:r-style|rs-bank|rs-retail|copyright|автоматизированная банковская система|" +
    "евразийский банк|(?:файл )?подсистем[аы]|адаптация|адаптировал|переделал|" +
    "патч|programmer)(?![\\p{L}\\p{N}])", "iu"
);
/** Фамилия с инициалами или именем, и больше ничего. */
const PERSON = /^\p{Lu}\p{Ll}+\s+\p{Lu}(?:\p{Ll}+|\.?\s*(?:\p{Lu}\.?)?)$/u;
/** Закомментированный код или одно имя файла, а не слова о нём. */
const CODE = /;\s*$|^(?:import|record|var|private|macro|class)\s|^\S+\.mac$/iu;

export function rslFileHeader(source: string): IRslFileHeader | undefined {
    const lines = headLines(source);
    const labelled = lines.findIndex(({ text }) => DESCRIPTION.test(text));

    if (labelled >= 0) {
        const { text, line } = lines[labelled];
        const own = DESCRIPTION.exec(text)![1].replace(/\$$/u, "").trim();

        return own
            ? headerOf(own, [line])
            : describe(lines.slice(labelled + 1));
    }

    return describe(lines);
}

function describe(
    lines: ReadonlyArray<{ text: string; line: number }>
): IRslFileHeader | undefined {
    const at = lines.findIndex(({ text }) => isAboutFile(text));

    if (at < 0) {
        return undefined;
    }

    const { text, line } = lines[at];
    const next = lines[at + 1];

    /* Фраза, перенесённая на вторую строку. */
    return next?.line === line + 1 && /^\p{Ll}/u.test(next.text) &&
        !CODE.test(next.text)
        ? headerOf(text + " " + next.text, [line, next.line])
        : headerOf(text, [line]);
}

const headerOf = (text: string, lines: number[]): IRslFileHeader =>
    ({ text: clip(text.replace(/\s+/gu, " "), TEXT_LIMIT), lines });

function isAboutFile(text: string): boolean {
    /* `RSDEV-7420` и дата — не слова о файле. */
    const plain = text.replace(/[A-Z]+-\d+|[\d./\\,-]+/gu, " ").trim();

    return (plain.match(/\p{L}{2,}/gu) || []).length > 1 &&
        !SERVICE.test(text) && !COMMON.test(text) &&
        !PERSON.test(plain) && !CODE.test(text);
}

/** Строки комментариев до первого слова кода, без рамок и звёздочек. */
function headLines(source: string): Array<{ text: string; line: number }> {
    const result: Array<{ text: string; line: number }> = [];

    for (const token of lexRsl(source.slice(0, HEAD_LENGTH)).tokens) {
        if (token.kind === "whitespace" || token.kind === "newline") {
            continue;
        }

        if (token.kind !== "comment") {
            break;
        }

        token.value.split(/\r\n|\r|\n/u).forEach((raw, at) => {
            const text = raw
                .replace(/^[^\p{L}\p{N}$"«(]+/u, "")
                .replace(/[\s*/\\|=─_#~-]+$/u, "");

            if (text) {
                result.push({ text, line: token.line + at });
            }
        });
    }

    return result;
}
