/**
 * Заголовок блока: где кончается заголовок и начинается тело.
 *
 * Тело IF, ELIF, WHILE, FOR и WITH начинается сразу за закрывающей скобкой
 * условия — в той же строке, если автор так написал:
 *
 *     if ({oper} != 640) if (not FlagRExit) Report(); end; end;
 *
 * Так же тело MACRO и CLASS начинается за скобками параметров:
 *
 *     class (Base) C(p) macro M() return 1; end; end;
 *
 * Проверка блоков и сканер объявлений считали, что блок открывает только
 * слово в начале предложения, а начало предложения — это новая строка или
 * `;`. Внутренний блок стоял после `)` и не считался, а его END закрывал
 * внешний. Проверка выдавала «Лишний END» на последнем END, сканер
 * объявлений обрезал процедуру раньше её конца. Так было на
 * Depositr/restbal_ext.mac рабочего проекта.
 *
 * Отслеживание общее, чтобы оба места понимали заголовок одинаково.
 */

/** Блоки, у которых за ключевым словом идёт условие в скобках. */
export const RSL_HEADER_BLOCK_KEYWORDS: ReadonlySet<string> = new Set([
    "if",
    "elif",
    "while",
    "for",
    "with"
]);

/** Объявления, у которых за именем идут скобки параметров. */
export const RSL_DECLARATION_HEADER_KEYWORDS: ReadonlySet<string> = new Set([
    "macro",
    "class"
]);

export class RslBlockHeaderTracker {
    /** -1 — заголовка нет; 0 — вне скобок заголовка; >0 — внутри. */
    private depth = -1;
    /*
     * Условие — одна группа скобок сразу за словом. Объявление — имя и
     * несколько групп: `class (Base) C(p)`.
     */
    private declaration = false;

    /** Встречено ключевое слово блока с условием в скобках. */
    open(): void {
        this.depth = 0;
        this.declaration = false;
    }

    /** Встречено MACRO или CLASS. */
    openDeclaration(): void {
        this.depth = 0;
        this.declaration = true;
    }

    /** Идём внутри скобок заголовка. */
    get inside(): boolean {
        return this.depth > 0;
    }

    /**
     * Очередной символ. true — он закрыл группу скобок заголовка: следующее
     * слово может начинать предложение тела.
     */
    symbol(raw: string): boolean {
        if (this.depth < 0) {
            return false;
        }

        if (raw === "(") {
            this.depth++;

            return false;
        }

        if (raw === ")" && this.depth > 0) {
            this.depth--;

            if (this.depth === 0) {
                if (!this.declaration) {
                    this.depth = -1;
                }

                return true;
            }

            return false;
        }

        if (this.depth === 0) {
            /* Любой другой символ вне скобок: заголовок кончился. */
            this.depth = -1;
        }

        return false;
    }

    /** Слово вне скобок заголовка. Имя объявления заголовок не завершает. */
    word(): void {
        if (this.depth === 0 && !this.declaration) {
            this.depth = -1;
        }
    }

    /** Литерал или другой не-символ вне скобок заголовка. */
    other(): void {
        if (this.depth === 0) {
            this.depth = -1;
        }
    }

    /** Новая строка вне скобок заголовок завершает. */
    newLine(): void {
        if (this.depth === 0) {
            this.depth = -1;
        }
    }
}
