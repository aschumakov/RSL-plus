import { spawn } from "child_process";
import * as fs from "fs";

import { canonicalPath } from "../core/identity/filePath";
import { pathListKey } from "../core/identity/uriKey";
import { isRslFileName } from "../language/moduleName";
import {
    readRslIndexManifest,
    resolveRslIndexDirectory
} from "../core/indexDirectory";
import { resolveExtensionFile } from "../paths";
import { RslCliCatalog, SILENT_UNINDEXED } from "../indexing/projectCatalog";
import {
    GraphMissingError,
    type IRslQueryArguments,
    moduleFile,
    projectLibraryPaths,
    QueryError
} from "./queryArguments";
import { answer, messageAnswer, runRslQuery } from "./queryCommands";
import { lazy } from "./lazyModules";
import { renderText } from "./queryOutput";
import { ReferenceSession, withRelations } from "./referenceSession";

/**
 * Запросы одного процесса: каталог и ссылки держатся между ними.
 */

/**
 * Запросы одного процесса к одному проекту: каталог остаётся в памяти.
 *
 * Командная строка каждый раз читает индекс с диска и выходит. Процесс,
 * который отвечает агенту всю сессию (MCP), читает его один раз и перед
 * ответом лишь сверяет файлы.
 */
export class RslQuerySession {
    readonly contextRoot: string;
    readonly indexDirectory: string;
    libraryPaths: string[];
    /** Какой каталог индекса открыт: у пересозданного номер другой. */
    private indexId: bigint | undefined;
    private catalog: RslCliCatalog | undefined;
    private references: ReferenceSession | undefined;
    private building = false;
    /** Внутри reading: файлы уже сверены этим вызовом. */
    private verified: boolean | undefined;

    constructor(root: string) {
        this.contextRoot = canonicalPath(root);
        this.indexDirectory = resolveRslIndexDirectory(this.contextRoot, undefined);
        this.libraryPaths = projectLibraryPaths(this.contextRoot);
    }

    /**
     * Несколько запросов одного ответа, без записи файлов: сверка с диском —
     * одна на всех. Она стоит 0,15 с на 5800 файлов, а rsl_find делает два
     * запроса подряд.
     */
    async reading<T>(action: () => Promise<T>): Promise<T> {
        if (this.verified !== undefined) {
            return action();
        }

        this.verified = false;

        try {
            return await action();
        } finally {
            this.verified = undefined;
        }
    }

    /**
     * Загрузить заранее то, что нужно первому запросу: каталог, граф
     * ссылок и модель проекта.
     *
     * Сервер MCP зовёт это сразу после initialize: агент до первого вызова
     * ещё подключает инструменты, и эти секунды уходят на загрузку, а не на
     * ожидание в ответе. Только если индекс уже есть: без него это проект,
     * с которым здесь не работали, и тратить на него время незачем.
     */
    async warm(stage: "catalog" | "references"): Promise<void> {
        if (!readRslIndexManifest(this.indexDirectory)) {
            return;
        }

        await this.reading(async () => {
            await this.freshCatalog();

            if (stage === "references") {
                await this.references?.openGraph();
                this.references?.project();
            }
        });
    }

    /** Файл .mac или .inc по пути от корня или по имени модуля. */
    async resolveFile(name: string): Promise<string> {
        const direct = canonicalPath(this.contextRoot, name);
        const file = fs.existsSync(direct) && fs.statSync(direct).isFile()
            ? direct
            : moduleFile(name, await this.freshCatalog());

        if (!isRslFileName(file)) {
            throw new QueryError("это не файл .mac или .inc: " + name);
        }

        return file;
    }

    /** Ответ теми же строками, что печатает командная строка. */
    async query(
        command: string,
        name: string,
        options: Partial<IRslQueryArguments> = {}
    ): Promise<string[]> {
        const argumentsNow = (): IRslQueryArguments => ({
            command,
            positional: [name],
            contextRoot: this.contextRoot,
            format: "text",
            libraryPaths: this.libraryPaths,
            closure: false,
            reverse: false,
            up: false,
            down: false,
            limit: 50,
            body: false,
            count: false,
            ...options
        });
        /* Пояснение ошибки RS-Bank проекта не ждёт. */
        const message = messageAnswer(argumentsNow());

        if (message) {
            return renderText(argumentsNow(), message);
        }

        /* Раньше аргументов: здесь же узнаётся о смене библиотек. */
        const catalog = await this.freshCatalog();
        const args = argumentsNow();

        try {
            return renderText(args, await answer(args, catalog, this.references));
        } catch (error) {
            if (!(error instanceof GraphMissingError)) {
                throw error;
            }

            this.buildGraph();

            const note = "# граф ссылок строится, около минуты: " +
                "кто зовёт и что заденет — повторите позже";

            /* Само объявление и список использований графа не ждут. */
            return command === "changes" || command === "unused"
                ? [note]
                : [...renderText(args, await answer(
                    { ...args, links: false, impact: false },
                    catalog,
                    this.references
                )), note];
        }
    }

    /**
     * Кого задела правка: другие параметры, удалённое, закрытое или новое имя.
     *
     * Правка тела чужих вызовов не ломает: граф ради неё не открывается.
     */
    async changedSignatures(
        file: string,
        /** Текст до последней правки. */
        before: string,
        /** Текст до первой правки сессии. */
        first = before
    ): Promise<string[]> {
        const catalog = await this.freshCatalog();

        const isChanged = (text: string): boolean =>
            lazy.relations().hasChangedSignatures(file, text, catalog);
        const isNow = isChanged(before);
        const isEarlier = first !== before && isChanged(first);

        if (!isNow && !isEarlier) {
            return [];
        }

        try {
            return await withRelations(
                this,
                catalog,
                this.references,
                relations => {
                    const now = isNow
                        ? relations.changedSignatures(file, before) : [];
                    const earlier = isEarlier
                        ? newGroups(relations.openSignatures(file, first), now)
                        : [];

                    return [
                        ...now,
                        ...earlier.length > 0
                            ? ["# осталось с прошлых правок", ...earlier] : []
                    ];
                }
            );
        } catch (error) {
            if (!(error instanceof GraphMissingError)) {
                throw error;
            }

            this.buildGraph();

            return ["параметры изменились, а граф ссылок ещё строится: " +
                "кто зовёт — rsl_usages через минуту"];
        }
    }

    /**
     * Построить граф ссылок отдельным процессом.
     *
     * Минуту агент ждать не станет, а без графа нет ответа «кто зовёт».
     * Индекс пишет один процесс: если им занят редактор, граф строит он, и
     * здешняя попытка сразу закончится.
     */
    private buildGraph(): void {
        if (this.building) {
            return;
        }

        this.building = true;

        const child = spawn(process.execPath, [
            resolveExtensionFile("bin/rsl-plus.js"),
            "index", "build", "--context", this.contextRoot
        ], { stdio: "ignore", windowsHide: true });
        const finish = (): void => {
            this.building = false;
            this.references?.reopenGraph();
        };

        child.on("error", finish);
        child.on("exit", finish);
        child.unref();
    }

    /** Каталог, если его уже открывали, — сверенный с диском. */
    async openedCatalog(): Promise<RslCliCatalog | undefined> {
        return this.catalog && await this.freshCatalog();
    }

    /**
     * Забыть всё загруженное, если оно посчитано по другим исходным данным:
     * человек сменил каталоги библиотек или очистил индекс.
     *
     * Нужные проекту файлы поставки сверяет каталог, а новые в ней замечает
     * через минуту: см. RslLibraryModuleIndex.refresh.
     */
    private forgetOutdated(): void {
        const libraryPaths = projectLibraryPaths(this.contextRoot);
        const indexId = directoryId(this.indexDirectory);
        const librariesChanged =
            pathListKey(libraryPaths) !== pathListKey(this.libraryPaths);
        /* Каталога ещё нет: его как раз создаёт редактор. */
        const recreated = this.indexId !== undefined &&
            indexId !== undefined && indexId !== this.indexId;

        this.libraryPaths = libraryPaths;
        this.indexId = indexId ?? this.indexId;

        if (librariesChanged || recreated) {
            this.catalog = undefined;
            this.references = undefined;
        }
    }

    /** Каталог, сверенный с диском; внутри reading — один раз. */
    async freshCatalog(): Promise<RslCliCatalog> {
        if (!this.verified) {
            this.forgetOutdated();
        }

        if (this.catalog && this.references) {
            if (!this.verified) {
                await this.references.invalidate(await this.catalog.refresh());
                this.verified = this.verified === false ? true : undefined;
            }

            return this.catalog;
        }

        let catalog = this.openCatalog();

        if (catalog.unindexedCount > SILENT_UNINDEXED) {
            /* Индекса нет или он старого формата: построить раз на всех. */
            const silent = { stdout: (): void => undefined, stderr: (): void => undefined };

            await runRslQuery(
                "index",
                ["catalog", "--context", this.contextRoot],
                this.contextRoot,
                silent
            );
            catalog = this.openCatalog();
        }

        await catalog.verifyAll(Number.POSITIVE_INFINITY);
        this.catalog = catalog;
        this.references = new ReferenceSession(
            catalog, this.libraryPaths, this.indexDirectory
        );
        this.verified = this.verified === false ? true : undefined;

        return catalog;
    }

    private openCatalog(): RslCliCatalog {
        return new RslCliCatalog({
            contextRoot: this.contextRoot,
            indexDirectory: this.indexDirectory,
            libraryPaths: this.libraryPaths
        });
    }
}

/** Номер каталога на диске; undefined — его нет. */
function directoryId(directory: string): bigint | undefined {
    return fs.statSync(directory, { bigint: true, throwIfNoEntry: false })?.ino;
}

/** Записи — строка и её подробности с отступом, — которых ещё не было. */
function newGroups(
    lines: readonly string[], known: readonly string[]
): string[] {
    /* «Было» от разных правок разное, а процедура одна. */
    const keyOf = (line: string): string => line.replace(/ {2}\/\/ было: .*/u, "");
    const told = new Set(known.map(keyOf));
    let isNew = false;

    return lines.filter(line => {
        if (!line.startsWith(" ")) {
            isNew = !told.has(keyOf(line));
        }

        return isNew;
    });
}
