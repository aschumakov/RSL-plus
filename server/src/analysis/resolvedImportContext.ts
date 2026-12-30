import {
    collectRslImportClosure
} from "../indexing/importClosure";
import {
    chooseRslImportCompleteness,
    type IRslImportContextState,
    type RslImportContextCompleteness
} from "./importContextState";
import type { PlatformModuleCatalog } from "../builtins/platformModuleCatalog";
import { normalizeIdentifier } from "../parsing/lexer";
import type { IIndexedModule } from "../workspaceIndex";
import type { WorkspaceIndex } from "../workspaceIndex";

/**
 * Import-контекст документа одним ответом.
 *
 * Обход цепочки уже общий (collectRslImportClosure), а вот ВЫВОДЫ из него
 * каждый делал свои: подсказка смотрела на состав, проверки на полноту,
 * дерево зависимостей на классификацию имён. Расходились они незаметно —
 * одному имя видно, другому нет.
 *
 * Здесь всё это собрано в один ответ, и главное в нём — полнота отдельно для
 * КАЖДОГО прямого Import. Общая полнота документа для проверки «модуль не
 * используется» не годится:
 *
 *   main -> A -> B -> C
 *
 * Пока C дочитывается, объявить `Import A` неиспользуемым нельзя: имя,
 * которым A оправдан, может лежать как раз в C. При этом непрозрачный
 * СОСЕДНИЙ Import выключать проверку целиком не должен — у него своя
 * полнота, и к A она отношения не имеет.
 */

export type RslDirectImportKind =
    | "workspace"
    | "platform"
    | "missing"
    | "ambiguous";

export interface IRslDirectImport {
    /** Имя, как оно написано в директиве. */
    name: string;
    kind: RslDirectImportKind;
    /** Файл модуля; пусто у прикладного, ненайденного и неоднозначного. */
    uri?: string;
    /**
     * Файлы, до которых можно дойти через этот Import, включая его самого.
     *
     * Пусто, пока модуль не прочитан: закрытие считается по загруженным
     * моделям, и его неполнота видна по completeness, а не по размеру.
     */
    closureUris: ReadonlySet<string>;
    /**
     * То же без догадок: файлы, до которых ведут только однозначные имена.
     *
     * Нужно выводам «этот модуль точно приходит через тот»: в closureUris
     * у неоднозначного имени стоит первый кандидат, а не проверенный факт.
     */
    certainUris: ReadonlySet<string>;
    /**
     * Прикладные модули платформы, чьи имена открывает этот Import.
     *
     * Они доходят и по цепочке: файл пишет `Import utils`, а пользуется
     * CheckObjAttrPresence из CTInter, который подключает utils.
     */
    platformModules: ReadonlySet<string>;
    /** Полнота ЭТОГО Import: см. пример в описании модуля. */
    completeness: RslImportContextCompleteness;
}

export interface IRslResolvedImportContext {
    uri: string;
    directImports: readonly IRslDirectImport[];
    /** Модули проекта и библиотек, видимые из документа, включая транзитивные. */
    visibleWorkspaceModules: readonly IIndexedModule[];
    /** Прикладные модули, чьи имена видны отсюда. */
    visiblePlatformModules: readonly string[];
    /** Полнота контекста целиком: слабейшее звено среди всех источников. */
    completeness: RslImportContextCompleteness;
    /** Подробности неполноты: неоднозначные, непрозрачные, недочитанные. */
    state: IRslImportContextState;
}

export interface IRslResolvedImportContextOptions {
    platformModules?: PlatformModuleCatalog;
    /**
     * Import текущего текста вместо разобранных.
     *
     * Нужен быстрому пути: там модель отстаёт на одну правку, а только что
     * набранный Import обязан действовать сразу.
     */
    seedImports?: readonly string[];
}

/**
 * Разобранный Import-контекст документа.
 *
 * Считается по требованию и ничего не загружает: всё берётся у индекса в
 * момент вопроса. Полнота каждого прямого Import считается своим обходом —
 * их столько же, сколько директив, и каждый идёт по уже прочитанным моделям.
 */
export function resolveRslImportContext(
    workspace: WorkspaceIndex,
    uri: string,
    options: IRslResolvedImportContextOptions = {}
): IRslResolvedImportContext {
    const index = rememberResolutions(workspace);
    const platform = options.platformModules;
    const written = options.seedImports || index.getModule(uri)?.imports || [];
    const visiblePlatform = new Set<string>();
    const seenNames = new Set<string>();
    const directImports: IRslDirectImport[] = [];

    for (const name of written) {
        const key = normalizeIdentifier(name);

        if (seenNames.has(key)) {
            continue;
        }

        seenNames.add(key);
        directImports.push(describeDirectImport(
            index,
            name,
            platform,
            visiblePlatform
        ));
    }

    /*
     * Один обход на оба вопроса: и какие модули видны, и всё ли видно.
     *
     * Прежде рядом стоял второй независимый расчёт полноты со своим
     * обходом того же графа. Два обхода одного графа — две возможности
     * разойтись: одному имя видно, другому нет.
     */
    const ambiguous = new Set<string>();
    const opaque = new Set<string>();
    const pending = new Set<string>();
    const pendingPlatform = new Set<string>();
    /*
     * Каталог файлов проекта ещё не построен: судить об отсутствии файла
     * по пустому каталогу нельзя — там пока нет ни одного.
     */
    let loading = !index.workspaceFilesReady;

    if (!options.seedImports && !index.getModule(uri)) {
        loading = true;
    }

    const closure = collectRslImportClosure(index, uri, {
        seedImports: options.seedImports,
        skipName: importName => {
            if (platform && isPlatformImport(platform, index, importName)) {
                addPlatformModule(platform, importName, visiblePlatform);
                collectPlatformState(
                    platform,
                    importName,
                    pendingPlatform,
                    opaque
                );

                return true;
            }

            /*
             * Каталог прикладных модулей ещё не прочитан: имя МОГЛО
             * оказаться прикладным модулем, и считать его отсутствующим
             * рано. А если прочитать его НЕ УДАЛОСЬ, ждать нечего —
             * состав так и останется неизвестным, и это непрозрачный
             * источник, а не незавершённая загрузка.
             */
            if (platform?.indexState === "loading") {
                loading = true;
            } else if (platform?.indexState === "failed") {
                opaque.add(importName);
            }

            return false;
        }
    });

    closure.ambiguous.forEach(name => ambiguous.add(name));
    /* Имя не разрешилось ни в один файл: источник непрозрачен. */
    closure.missing.forEach(name => opaque.add(name));
    /* Файл есть, но ещё не прочитан: контекст не полон, но и не потерян. */
    closure.unloaded.forEach(name => pending.add(name));

    const state: IRslImportContextState = Object.freeze({
        completeness: chooseRslImportCompleteness(
            loading || pending.size > 0 || pendingPlatform.size > 0,
            ambiguous.size > 0,
            opaque.size > 0
        ),
        ambiguous: Object.freeze([...ambiguous].sort()),
        opaque: Object.freeze([...opaque].sort()),
        pending: Object.freeze([...pending].sort()),
        pendingPlatformModules: Object.freeze([...pendingPlatform].sort())
    });

    return {
        uri,
        directImports,
        visibleWorkspaceModules: closure.modules,
        visiblePlatformModules: Object.freeze([...visiblePlatform]),
        completeness: state.completeness,
        state
    };
}

/** То, что расчёту нужно от индекса проекта. */
type ImportContextIndex = Pick<
    WorkspaceIndex,
    "getModule" | "importedModule" | "resolveWorkspaceFile" |
    "workspaceFilesReady"
>;

/**
 * Индекс на один расчёт: имя превращается в файл один раз.
 *
 * Цепочки соседних Import почти целиком совпадают, и каждая проходится
 * отдельно — без этого одно имя искалось столько раз, сколько в файле Import.
 */
function rememberResolutions(index: WorkspaceIndex): ImportContextIndex {
    const known = new Map<
        string,
        ReturnType<WorkspaceIndex["resolveWorkspaceFile"]>
    >();

    return {
        workspaceFilesReady: index.workspaceFilesReady,
        getModule: uri => index.getModule(uri),
        importedModule: name => index.importedModule(name),
        resolveWorkspaceFile: name => {
            let found = known.get(name);

            if (!found) {
                found = index.resolveWorkspaceFile(name);
                known.set(name, found);
            }

            return found;
        }
    };
}

/** Модуль платформы, а не файл проекта: файл главнее библиотеки. */
function isPlatformImport(
    platform: PlatformModuleCatalog,
    index: ImportContextIndex,
    moduleName: string
): boolean {
    return platform.importsPlatformModule(moduleName, name =>
        index.resolveWorkspaceFile(name).kind !== "missing" ||
        index.importedModule(name) !== undefined);
}

/** Прямой Import: куда он ведёт и всё ли за ним видно. */
function describeDirectImport(
    index: ImportContextIndex,
    name: string,
    platform: PlatformModuleCatalog | undefined,
    visiblePlatform: Set<string>
): IRslDirectImport {
    if (platform && isPlatformImport(platform, index, name)) {
        addPlatformModule(platform, name, visiblePlatform);

        /*
         * Прикладной модуль: состав знает каталог, и полнота у него своя —
         * пока он читается, судить о нём рано.
         */
        const pendingPlatform = new Set<string>();
        const opaque = new Set<string>();
        const platformModules = new Set<string>();

        collectPlatformState(platform, name, pendingPlatform, opaque);
        addPlatformModule(platform, name, platformModules);

        return {
            name,
            kind: "platform",
            closureUris: EMPTY,
            certainUris: EMPTY,
            platformModules,
            completeness: pendingPlatform.size > 0
                ? "loading"
                : opaque.size > 0
                    ? "opaque"
                    : "complete"
        };
    }

    /*
     * Имя превращается в файл общим resolver'ом: он один знает порядок
     * «проект, потом библиотеки» и отвечает про неоднозначность.
     */
    const resolution = index.resolveWorkspaceFile(name);

    if (resolution.kind === "ambiguous") {
        return {
            name,
            kind: "ambiguous",
            closureUris: EMPTY,
            certainUris: EMPTY,
            platformModules: EMPTY,
            completeness: "ambiguous"
        };
    }

    /*
     * Каталог молчит — спрашиваем загруженные модели, но ТОЛЬКО после него.
     *
     * Порядок остаётся за resolver: пока он отвечает, слово за ним. Откат
     * нужен там, где каталог ещё не построен или файл в него не попал: так
     * работает разбор ещё не сохранённого файла и заглушки. Без отката
     * проверка молчала бы обо всём, что прочитано, но не зарегистрировано.
     */
    const fallback = resolution.kind === "resolved"
        ? undefined
        : index.importedModule(name);

    if (resolution.kind !== "resolved" && !fallback) {
        /*
         * Файла нет: так выглядит Import модуля RSM, DLM или любого имени,
         * которое компилятор берёт из своего окружения. Источник непрозрачен.
         */
        return {
            name,
            kind: "missing",
            closureUris: EMPTY,
            certainUris: EMPTY,
            platformModules: EMPTY,
            completeness: "opaque"
        };
    }

    const uri = resolution.kind === "resolved"
        ? resolution.value
        : (fallback as IIndexedModule).uri;
    const own = index.getModule(uri);

    if (!own) {
        /* Файл есть, но ещё не прочитан: полнота придёт сама. */
        return {
            name,
            kind: "workspace",
            uri,
            closureUris: EMPTY,
            certainUris: EMPTY,
            platformModules: EMPTY,
            completeness: "loading"
        };
    }

    const closureUris = new Set<string>([uri]);
    const platformModules = new Set<string>();
    let completeness: RslImportContextCompleteness = "complete";
    const weaken = (next: RslImportContextCompleteness): void => {
        if (rank(next) > rank(completeness)) {
            completeness = next;
        }
    };

    const closure = collectRslImportClosure(index, uri, {
        skipName: importName => {
            if (!platform || !isPlatformImport(platform, index, importName)) {
                return false;
            }

            /*
             * Полнота КОНКРЕТНОГО direct Import обязана учитывать весь
             * прикладной хвост так же, как общая полнота документа.
             *
             * Иначе в цепочке
             *
             *     main -> a.mac -> BrokenPlatform
             *
             * весь контекст уже opaque, а сам Import a ошибочно оставался
             * complete — и unused-import получал право делать вывод из
             * неполного набора имён.
             */
            const pendingPlatform = new Set<string>();
            const opaquePlatform = new Set<string>();

            collectPlatformState(
                platform,
                importName,
                pendingPlatform,
                opaquePlatform
            );

            if (pendingPlatform.size > 0) {
                weaken("loading");
            }

            if (opaquePlatform.size > 0) {
                weaken("opaque");
            }

            addPlatformModule(platform, importName, platformModules);

            return true;
        }
    });

    closure.modules.forEach(item => closureUris.add(item.uri));
    closure.unloaded.forEach(() => weaken("loading"));
    closure.ambiguous.forEach(() => weaken("ambiguous"));
    closure.missing.forEach(() => weaken("opaque"));

    return {
        name,
        kind: "workspace",
        uri,
        closureUris,
        certainUris: closure.ambiguous.length === 0
            ? closureUris
            : new Set([
                uri,
                ...collectRslImportClosure(index, uri, {
                    skipAmbiguous: true,
                    skipName: importName =>
                        platform !== undefined &&
                        isPlatformImport(platform, index, importName)
                }).modules.map(item => item.uri)
            ]),
        platformModules,
        completeness
    };
}

/**
 * Состояние прикладного модуля и всего, до чего он доводит.
 *
 * Читается — контекст пока не полон и станет полным сам. Прочитать не
 * удалось или модуля нет — источник непрозрачен, и ждать нечего.
 *
 * Идём и по тому, что модуль ПОДКЛЮЧАЕТ (imports: их имена видны, и
 * состояние важно), и по тому, от чего он ЗАВИСИТ (dependencies: имена
 * не открываются, но без их состава неполон он сам — класс модуля может
 * наследовать класс зависимости).
 */
function collectPlatformState(
    platform: PlatformModuleCatalog,
    moduleName: string,
    pendingPlatform: Set<string>,
    opaque: Set<string>
): void {
    const queue = [platform.moduleKey(moduleName)];
    const visited = new Set<string>();

    for (let at = 0; at < queue.length; at++) {
        const key = queue[at];

        if (visited.has(key)) {
            continue;
        }

        visited.add(key);

        const state = platform.moduleState(key);

        if (state === "loading") {
            pendingPlatform.add(key);
        } else if (
            state === "failed" || state === "missing" ||
            platform.namesUnknown(key)
        ) {
            opaque.add(key);
        }

        queue.push(...platform.dependenciesOf(key));
        queue.push(...platform.importsOfModule(key));
    }
}

/** Прикладной модуль и то, что он открывает собой. */
function addPlatformModule(
    platform: PlatformModuleCatalog,
    writtenName: string,
    into: Set<string>
): void {
    /* `osfile.d32` и `osfile` — один модуль под одним именем. */
    const key = platform.moduleKey(writtenName);
    const moduleName = key === normalizeIdentifier(writtenName)
        ? writtenName
        : key;

    if (into.has(moduleName)) {
        return;
    }

    into.add(moduleName);

    for (const next of platform.importsOfModule(moduleName)) {
        if (platform.knowsModule(next)) {
            addPlatformModule(platform, next, into);
        }
    }
}

const EMPTY: ReadonlySet<string> = Object.freeze(new Set<string>());

/*
 * Порядок тот же, что у полноты документа: «ещё грузится» полезнее
 * «неоднозначно», а прозрачное отсутствие файла — самый слабый сигнал.
 */
function rank(value: RslImportContextCompleteness): number {
    switch (value) {
        case "complete":
            return 0;
        case "loading":
            return 1;
        case "ambiguous":
            return 2;
        default:
            return 3;
    }
}

/**
 * Полон ли контекст ЭТОГО Import.
 *
 * Единственный предикат для проверок, делающих вывод из отсутствия
 * использования. Сосед с непрозрачным Import на этот ответ не влияет.
 */
export function isRslDirectImportComplete(item: IRslDirectImport): boolean {
    return item.completeness === "complete";
}
