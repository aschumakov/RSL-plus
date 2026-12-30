/*
 * Что сообщить агенту после правки: новые проблемы и задетые вызовы.
 *
 * Отвечают те же функции, что и на «проверь мои изменения» (changes), только
 * сравнение не с ревизией git, а с файлом до правок этой сессии.
 */

import { errorMessage } from "../core/errorText";
import { newProblems } from "./changeProblems";
import type { RslQuerySession } from "./querySession";

interface IEditedFile {
    /** Текст до первой правки сессии; нет — файл создан ею. */
    before?: string;
    /** Что записала последняя правка: иначе файл с тех пор меняли не мы. */
    written: string;
}

export class RslEditReview {
    private readonly edited = new Map<string, IEditedFile>();

    constructor(private readonly session: RslQuerySession) {}

    /**
     * Проверить записанный файл.
     *
     * Сравнивается с текстом до первой правки сессии: проблема, внесённая
     * позапрошлой правкой и забытая, остаётся в ответе, пока её не исправят.
     * Файл уже записан, поэтому сбой проверки — строка ответа, а не отказ:
     * после отказа агент повторил бы правку.
     */
    async lines(
        file: string,
        written: string,
        previous?: string
    ): Promise<string[]> {
        const known = this.edited.get(file);
        const before = known && known.written === previous
            ? known.before
            : previous;

        this.edited.set(file, { before, written });

        try {
            return await this.session.reading(async () => {
                const catalog = await this.session.freshCatalog();
                const { summary, lines } = newProblems(
                    catalog.contextRoot,
                    catalog.libraryPaths,
                    [{ file, before }],
                    item => catalog.relative(item),
                    catalog
                );

                return [
                    "# после ваших правок" + summary,
                    ...lines,
                    ...previous === undefined
                        ? []
                        : await this.session.changedSignatures(
                            file, previous, before
                        )
                ];
            });
        } catch (error) {
            return ["# файл записан, но проверка не выполнена: " +
                errorMessage(error)];
        }
    }
}
