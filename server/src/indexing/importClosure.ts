import type { IIndexedModule, ModuleResolution } from "./indexTypes";
import { pickDeterministicCandidate } from "./moduleNames";

/**
 * Какие модули видны из документа через цепочку Import.
 *
 * Уровнем ниже уже всё общее: слово Import опознаёт importDirective, написание
 * имени разбирает moduleName, имя в файл проекта превращает
 * WorkspaceModuleResolver. А вот обход самой цепочки — документ, его Import,
 * их Import и так далее — был написан заново в пяти местах: в индексе проекта,
 * в resolver, в Completion, в проверке полноты контекста и в загрузчике
 * модулей.
 *
 * Назначение у них разное, но основа одна, и разойтись она может незаметно:
 * Completion увидит одну цепочку, проверки другую, переход третью. Прошлый
 * разбор Import ровно так и разошёлся — пять извлекателей понимали путь
 * по-разному, и нашлось это только общим корпусом.
 *
 * Поэтому здесь один обход и один ответ. Классификация модулей — прикладной,
 * встроенный, непрозрачный — сюда не входит: это решает тот, кто спрашивает.
 */

/** То немногое, что обходу нужно от индекса проекта. */
export interface IRslImportClosureIndex {
    resolveWorkspaceFile(moduleName: string): ModuleResolution<string>;
    getModule(uri: string): IIndexedModule | undefined;
}

export interface IRslImportClosure {
    /** Разрешённые и уже загруженные модули, в порядке обхода. */
    modules: IIndexedModule[];
    /** Имена, не разрешившиеся ни в один файл проекта. */
    missing: string[];
    /** Имена, разрешившиеся сразу в несколько файлов. */
    ambiguous: string[];
    /** Файл в проекте есть, но модуль ещё не прочитан. */
    unloaded: string[];
}

export interface IRslImportClosureOptions {
    /**
     * Имена вместо Import разобранного модуля.
     *
     * Нужно быстрому пути Completion: там текущий текст новее полной модели, и
     * Import надо брать из него, а не из отставшего разбора.
     */
    seedImports?: readonly string[];
    /**
     * Остановиться, не заходя в Import найденных модулей.
     *
     * Для потребителей, которым нужен только первый уровень.
     */
    directOnly?: boolean;
    /**
     * Не заходить в модули с неоднозначным именем.
     *
     * Обычно берётся первый кандидат: лучше догадка, чем тысячи «имя не
     * найдено». Но вывод «этот файл точно приходит сюда» на догадке не
     * построить.
     */
    skipAmbiguous?: boolean;
    /** Прервать обход: он бывает длинным на больших цепочках. */
    isCancelled?(): boolean;
    /**
     * Имя обслуживает вызывающий: обход его не разрешает и внутрь не заходит.
     *
     * Так классификация остаётся снаружи. Прикладные модули RS-Bank знает
     * каталог платформы, и он имеет преимущество перед файлом проекта с тем же
     * именем; складывать это знание сюда значит тащить платформу в обход.
     */
    skipName?(name: string): boolean;
}

/**
 * В каком порядке RSL загружает подключённые модули: файл -> кто его привёл.
 *
 * Сначала Import модуля вглубь, затем он сам, затем следующий Import: проверено
 * на интерпретаторе. Порядок решает, чья из одноимённых функций сработает.
 * Неоднозначные имена пропускаются, как у skipAmbiguous.
 */
export function rslModuleLoadOrder(
    index: IRslImportClosureIndex,
    uri: string
): Map<string, string> {
    const order = new Map<string, string>();
    const seen = new Set([uri]);
    /* Без рекурсии: цепочки Import бывают длинными. */
    const stack = [{ uri, parent: "", at: 0 }];

    while (stack.length > 0) {
        const current = stack[stack.length - 1];
        const name = index.getModule(current.uri)?.imports[current.at++];

        if (name === undefined) {
            stack.pop();

            if (current.parent) {
                order.set(current.uri, current.parent);
            }

            continue;
        }

        const found = index.resolveWorkspaceFile(name);

        if (found.kind === "resolved" && !seen.has(found.value)) {
            seen.add(found.value);
            stack.push({ uri: found.value, parent: current.uri, at: 0 });
        }
    }

    return order;
}

/**
 * Транзитивное Import-замыкание документа.
 *
 * Имя разрешается каталогом проекта, а не поиском среди загруженных модулей:
 * так «файла нет» и «файл есть, но ещё не прочитан» — разные ответы, а
 * неоднозначность видна отдельно. Потребителям это важно: проверка, делающая
 * вывод из отсутствия символа, обязана знать, полон ли контекст.
 */
export function collectRslImportClosure(
    index: IRslImportClosureIndex,
    uri: string,
    options: IRslImportClosureOptions = {}
): IRslImportClosure {
    const modules: IIndexedModule[] = [];
    const missing: string[] = [];
    const ambiguous: string[] = [];
    const unloaded: string[] = [];
    const seenNames = new Set<string>();
    const seenUris = new Set<string>([uri]);
    const isCancelled = options.isCancelled;

    const root = options.seedImports
        ? options.seedImports
        : index.getModule(uri)?.imports || [];
    /* Очередь списков имён: цикл Import сам себя не зациклит — см. seenUris. */
    const queue: (readonly string[])[] = [root];

    for (let at = 0; at < queue.length; at++) {
        if (isCancelled?.()) {
            break;
        }

        for (const name of queue[at]) {
            const key = name.toLowerCase();

            if (seenNames.has(key)) {
                continue;
            }

            seenNames.add(key);

            if (options.skipName?.(name)) {
                continue;
            }

            const resolution = index.resolveWorkspaceFile(name);

            if (resolution.kind === "missing") {
                missing.push(name);
                continue;
            }

            /*
             * Неоднозначное имя всё равно разбирается — по первому кандидату.
             *
             * Оно остаётся в списке ambiguous: предупреждение о неоднозначном
             * Import никуда не девается, и вывод из ОТСУТСТВИЯ имени по такому
             * контексту по-прежнему делать нельзя. Но молчать про весь модуль
             * хуже: `Import funk` в настоящем проекте разрешается в несколько
             * файлов, и без разбора хоть одного из них полторы тысячи
             * обращений к его именам выглядели неопределёнными.
             *
             * Кандидат выбирается тем же способом, что и у загрузчика:
             * порядок не зависит от того, как шёл обход диска.
             */
            if (resolution.kind === "ambiguous") {
                ambiguous.push(name);

                if (options.skipAmbiguous) {
                    continue;
                }
            }

            const target = resolution.kind === "resolved"
                ? resolution.value
                : pickDeterministicCandidate(
                    resolution.candidates,
                    uri => uri
                );

            if (seenUris.has(target)) {
                continue;
            }

            const imported = index.getModule(target);

            if (!imported) {
                /*
                 * Неоднозначное имя недочитанным не называется: оно уже
                 * названо неоднозначным, а это разные приговоры. Недочитанное
                 * дочитается и станет полным, неоднозначное — нет, и вызывающий
                 * обязан видеть именно второе.
                 */
                if (resolution.kind !== "ambiguous") {
                    unloaded.push(name);
                }

                continue;
            }

            seenUris.add(imported.uri);
            modules.push(imported);

            if (!options.directOnly) {
                queue.push(imported.imports);
            }
        }
    }

    return { modules, missing, ambiguous, unloaded };
}
