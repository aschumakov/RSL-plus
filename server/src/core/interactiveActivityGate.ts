import { systemRslClock, type IRslClock } from "./clock";

/**
 * Окно тишины после действия пользователя.
 *
 * Фоновые работы — обход проекта, загрузка модулей, разбор соседних файлов —
 * обязаны уступать поток тому, что человек делает прямо сейчас. Правило у всех
 * одно: после запроса от редактора не начинать новую порцию, пока не пройдёт
 * пауза.
 *
 * Правило было выписано трижды: у обхода проекта, у загрузчика модулей и у
 * службы разбора документа. Три копии одного счётчика, три своих способа
 * узнать время — где Date.now() напрямую, где внедрённые часы. Проверить такое
 * поведение можно только там, где часы внедряются, а совпадение правил
 * держалось на внимательности.
 *
 * Ждать тишины бесконечно нельзя. Клиент, который спрашивает чаще паузы, —
 * сторонний, ведущий мышью или повторяющий вопрос до ответа, — не давал загрузке
 * проекта начаться вовсе и сам же получал пустые ответы. Поэтому у непрерывной
 * отсрочки есть предел, а за ним — короткий просвет для фоновой работы.
 * Набора текста это не касается: пока человек правит файл, просветов нет.
 */

/** Дольше этого без правок фоновая работа не ждёт, даже если запросы идут. */
const MAX_DEFERRAL_MS = 3000;
/** Просвет после предела: столько отметки окна не открывают. */
const BREATHER_MS = 500;

export class InteractiveActivityGate {
    private busyUntil = 0;
    /** Когда началась непрерывная череда отметок. */
    private deferredSince = 0;
    /** До какого времени открыт просвет. */
    private breatherUntil = 0;
    private readonly maxDeferralMs: number;
    private readonly pauseMs: number;
    private readonly clock: IRslClock;

    constructor(pauseMs: number, clock: IRslClock = systemRslClock) {
        this.pauseMs = Math.max(0, pauseMs);
        /* Предел короче самой паузы отменил бы её. */
        this.maxDeferralMs = Math.max(MAX_DEFERRAL_MS, this.pauseMs * 2);
        this.clock = clock;
    }

    /**
     * Пользователь что-то сделал: окно тишины начинается заново.
     *
     * Повторные отметки только отодвигают конец окна — но не дальше предела
     * от начала череды.
     */
    note(): void {
        const now = this.clock.now();

        if (now < this.breatherUntil && now >= this.busyUntil) {
            return;
        }

        if (now >= this.busyUntil) {
            this.deferredSince = now;
        }

        const limit = this.deferredSince + this.maxDeferralMs;

        this.busyUntil = Math.min(now + this.pauseMs, limit);

        if (this.busyUntil === limit) {
            this.breatherUntil = limit + BREATHER_MS;
        }
    }

    /** Правка текста: ждать тишины заново, прежний счёт и просвет отменены. */
    noteEdit(): void {
        const now = this.clock.now();

        this.busyUntil = now + this.pauseMs;
        this.deferredSince = now;
        this.breatherUntil = 0;
    }

    /** Идёт ли сейчас окно тишины. */
    isBusy(): boolean {
        return this.clock.now() < this.busyUntil;
    }

    /** Сколько осталось ждать; 0 — можно работать. */
    remainingMs(): number {
        return Math.max(0, this.busyUntil - this.clock.now());
    }

    /** Окно тишины кончилось: фоновой работе больше никто не мешает. */
    reset(): void {
        this.busyUntil = 0;
        this.breatherUntil = 0;
    }
}
