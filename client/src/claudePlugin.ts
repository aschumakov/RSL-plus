import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Плагин Claude Code, поставляемый вместе с расширением.
 *
 * Каталог расширения меняется с каждой версией (`achumakov.rsl-plus-1.4.2`),
 * а Claude Code помнит путь каталога плагинов, из которого плагин поставили, и
 * читает файлы плагина прямо оттуда. Указать ему каталог расширения значит
 * сломать плагин первым же обновлением. Поэтому плагин живёт в постоянном
 * каталоге пользователя:
 *
 *     %LOCALAPPDATA%\rsl-plus\claude\.claude-plugin\marketplace.json
 *     %LOCALAPPDATA%\rsl-plus\claude\claude-plugin\...
 *
 * Расширение при запуске приводит его к своей версии — так обновление
 * расширения обновляет и плагин, без команд Claude. Подключение (каталог
 * плагинов + установка) — одна команда, один раз.
 */

export const RSL_CLAUDE_MARKETPLACE = "rsl-plus";
export const RSL_CLAUDE_PLUGIN_ID = "rsl-plus@rsl-plus";
const PARTS = [".claude-plugin", "claude-plugin"];
/** Манифест с версией плагина, путь от корня каталога. */
const VERSION_FILE = ["claude-plugin", ".claude-plugin", "plugin.json"];

/** Постоянный каталог плагина; переменная — для тестов. */
export function claudePluginHome(): string {
    const forced = process.env.RSL_PLUS_CLAUDE_HOME;

    if (forced) {
        return forced;
    }

    const base = process.platform === "win32"
        ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
        : process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");

    return path.join(base, "rsl-plus", "claude");
}

/** Версия плагина в каталоге; undefined — плагина там нет. */
export function claudePluginVersion(root: string): string | undefined {
    try {
        const manifest = JSON.parse(fs.readFileSync(
            path.join(root, ...VERSION_FILE),
            "utf8"
        )) as { version?: unknown };

        return typeof manifest.version === "string" ? manifest.version : undefined;
    } catch (_error) {
        return undefined;
    }
}

export interface IClaudePluginSync {
    changed: boolean;
    version: string | undefined;
    previous: string | undefined;
}

/**
 * Привести постоянный каталог к плагину из расширения.
 *
 * Сверяется содержимое, а не версия: пересобранное расширение той же версии
 * несёт другой плагин. Файлов в нём десяток.
 *
 * Файлы переписываются на месте и только изменившиеся: пока идёт сессия
 * Claude, run.cmd этого каталога может исполняться, и подменять каталог
 * целиком (переименованием) на Windows нельзя. Лишние файлы прежней версии
 * удаляются.
 *
 * Файл версии пишется последним: если копирование оборвалось (закрыли
 * VS Code, файл держит антивирус), версия в каталоге остаётся прежней, и
 * следующий запуск докопирует остальное, а не сочтёт каталог обновлённым.
 * Запуск расширения и команда подключения в одном окне делят одну
 * синхронизацию, а не переписывают каталог наперегонки.
 */
export function syncClaudePlugin(
    source: string,
    home: string = claudePluginHome()
): Promise<IClaudePluginSync> {
    const key = path.resolve(home).toLowerCase();
    const running = runningSyncs.get(key);

    if (running) {
        return running;
    }

    const sync = runSync(source, home).finally(() => runningSyncs.delete(key));

    runningSyncs.set(key, sync);
    return sync;
}

const runningSyncs = new Map<string, Promise<IClaudePluginSync>>();

async function runSync(
    source: string,
    home: string
): Promise<IClaudePluginSync> {
    const version = claudePluginVersion(source);
    const previous = claudePluginVersion(home);

    if (!version) {
        return { changed: false, version, previous };
    }

    const marker = path.join(...VERSION_FILE);
    let changed = false;

    for (const part of PARTS) {
        changed = await mirror(path.join(source, part), path.join(home, part), [
            path.resolve(home, marker)
        ]) || changed;
    }

    changed = await copyChanged(
        path.join(source, marker),
        path.join(home, marker)
    ) || changed;

    return { changed, version, previous };
}

/** Скопировать файл, если он другой. */
async function copyChanged(from: string, to: string): Promise<boolean> {
    const next = await fs.promises.readFile(from);
    const current = await fs.promises.readFile(to).catch(() => undefined);

    if (current?.equals(next)) {
        return false;
    }

    await fs.promises.writeFile(to, next);

    return true;
}

/** true — в каталоге что-то изменилось. */
async function mirror(
    from: string,
    to: string,
    /* Эти файлы не пишутся здесь, но и не удаляются как лишние. */
    deferred: readonly string[] = []
): Promise<boolean> {
    await fs.promises.mkdir(to, { recursive: true });

    let changed = false;

    const wanted = new Set<string>();

    for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
        wanted.add(entry.name.toLowerCase());
        const source = path.join(from, entry.name);
        const target = path.join(to, entry.name);

        if (entry.isDirectory()) {
            changed = await mirror(source, target, deferred) || changed;
            continue;
        }

        if (deferred.includes(path.resolve(target))) {
            continue;
        }

        changed = await copyChanged(source, target) || changed;
    }

    for (const entry of await fs.promises.readdir(to, { withFileTypes: true })) {
        if (!wanted.has(entry.name.toLowerCase())) {
            await fs.promises.rm(path.join(to, entry.name), {
                recursive: true,
                force: true
            });
            changed = true;
        }
    }

    return changed;
}

/**
 * Где лежит claude: PATH, установщик, npm, приложение Claude.
 *
 * У приложения Claude командная строка не в PATH, а в
 * %APPDATA%\Claude\claude-code\<версия>\<сборка>\claude.exe — берётся
 * новейшая версия.
 */
export function findClaudeCli(
    env: NodeJS.ProcessEnv = process.env
): string | undefined {
    const windows = process.platform === "win32";
    const names = windows ? ["claude.exe", "claude.cmd"] : ["claude"];
    const candidates: string[] = [];

    for (const directory of (env.PATH || env.Path || "").split(path.delimiter)) {
        if (directory) {
            candidates.push(...names.map(name => path.join(directory, name)));
        }
    }

    const home = env.USERPROFILE || env.HOME || os.homedir();
    candidates.push(path.join(home, ".local", "bin", windows ? "claude.exe" : "claude"));

    if (windows && env.APPDATA) {
        candidates.push(path.join(env.APPDATA, "npm", "claude.cmd"));
        candidates.push(...desktopClaude(path.join(env.APPDATA, "Claude", "claude-code")));
    }

    return candidates.find(isFile);
}

function desktopClaude(root: string): string[] {
    const found: string[] = [];

    for (const version of listDirectories(root).sort(compareVersions).reverse()) {
        for (const build of listDirectories(path.join(root, version))) {
            found.push(path.join(root, version, build, "claude.exe"));
        }
    }

    return found;
}

function compareVersions(left: string, right: string): number {
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);

    for (let at = 0; at < Math.max(a.length, b.length); at++) {
        const delta = (a[at] || 0) - (b[at] || 0);

        if (delta !== 0) {
            return delta;
        }
    }

    return 0;
}

function listDirectories(root: string): string[] {
    try {
        return fs.readdirSync(root, { withFileTypes: true })
            .filter(entry => entry.isDirectory())
            .map(entry => entry.name);
    } catch (_error) {
        return [];
    }
}

function isFile(file: string): boolean {
    try {
        return fs.statSync(file).isFile();
    } catch (_error) {
        return false;
    }
}

export interface IClaudeRun {
    code: number;
    stdout: string;
    stderr: string;
}

export type ClaudeRunner = (args: readonly string[]) => Promise<IClaudeRun>;

/** Запуск claude без переменных сессии Claude, в которой мог стартовать VS Code. */
export function claudeRunner(cli: string): ClaudeRunner {
    const env: NodeJS.ProcessEnv = {};

    for (const [key, value] of Object.entries(process.env)) {
        if (!/^CLAUDE_CODE_|^CLAUDE_AGENT_SDK_|^CLAUDECODE$/u.test(key)) {
            env[key] = value;
        }
    }

    return args => new Promise(resolve => {
        execFile(cli, [...args], {
            env,
            windowsHide: true,
            timeout: 120_000,
            /* claude.cmd из npm запускается только через оболочку. */
            shell: /\.cmd$/iu.test(cli)
        }, (error, stdout, stderr) => {
            const code = error
                ? typeof (error as { code?: unknown }).code === "number"
                    ? (error as { code: number }).code
                    : 1
                : 0;

            resolve({ code, stdout: String(stdout), stderr: String(stderr) });
        });
    });
}

interface IMarketplace {
    name?: string;
    path?: string;
    installLocation?: string;
}

interface IInstalledPlugin {
    id?: string;
    version?: string;
    /** Каталог, откуда Claude читает плагин; старые версии его не называют. */
    readFromFolder?: string;
}

/**
 * Подключить плагин к Claude Code: каталог плагинов и установка.
 *
 * Каталог «rsl-plus» мог быть подключён раньше из другого места — из
 * репозитория или распакованного архива. Тогда он переподключается на
 * постоянный каталог: иначе обновление расширения плагин не обновит.
 *
 * @returns текст для пользователя; исключение — если шаг не удался.
 */
export async function connectClaudePlugin(
    run: ClaudeRunner,
    home: string,
    log: (line: string) => void
): Promise<string> {
    const step = async (args: string[]): Promise<IClaudeRun> => {
        log("> claude " + args.join(" "));
        const result = await run(args);
        const output = (result.stdout + result.stderr).trim();

        if (output) {
            log(output);
        }

        if (result.code !== 0) {
            throw new Error(
                "claude " + args.join(" ") + " завершился с кодом " + result.code +
                (output ? ": " + lastLine(output) : "")
            );
        }

        return result;
    };

    const marketplaces = parseJsonList<IMarketplace>(
        (await step(["plugin", "marketplace", "list", "--json"])).stdout
    );
    const current = marketplaces.find(item => item.name === RSL_CLAUDE_MARKETPLACE);
    const currentPath = current?.path || current?.installLocation;

    if (current && !samePath(currentPath, home)) {
        await step(["plugin", "marketplace", "remove", RSL_CLAUDE_MARKETPLACE]);
    }

    if (!current || !samePath(currentPath, home)) {
        await step(["plugin", "marketplace", "add", home]);
    }

    const installed = parseJsonList<IInstalledPlugin>(
        (await step(["plugin", "list", "--json"])).stdout
    ).find(item => item.id === RSL_CLAUDE_PLUGIN_ID);

    /*
     * Claude, который держит копию плагина, при той же версии её не обновит:
     * update сравнивает только номер. Тогда плагин ставится заново.
     */
    const stale = installed && installed.version === claudePluginVersion(home) &&
        !samePath(installed.readFromFolder, path.join(home, "claude-plugin"));

    if (stale) {
        await step(["plugin", "uninstall", RSL_CLAUDE_PLUGIN_ID, "--keep-data"]);
    }

    await step([
        "plugin", installed && !stale ? "update" : "install", RSL_CLAUDE_PLUGIN_ID
    ]);

    return "Плагин RSL-plus подключён к Claude Code из " + home +
        ". Начните новую сессию Claude; при первом обращении к инструментам " +
        "rsl_* ответьте «разрешить всегда».";
}

/** Команды для ручного подключения: claude не найден. */
export function manualClaudeCommands(home: string): string {
    return [
        "claude plugin marketplace add \"" + home + "\"",
        "claude plugin install " + RSL_CLAUDE_PLUGIN_ID
    ].join("\n");
}

function parseJsonList<T>(text: string): T[] {
    const start = text.indexOf("[");

    if (start < 0) {
        return [];
    }

    try {
        const parsed: unknown = JSON.parse(text.slice(start));

        return Array.isArray(parsed) ? parsed as T[] : [];
    } catch (_error) {
        return [];
    }
}

function samePath(left: string | undefined, right: string): boolean {
    if (!left) {
        return false;
    }

    const a = path.resolve(left);
    const b = path.resolve(right);

    return process.platform === "win32"
        ? a.toLowerCase() === b.toLowerCase()
        : a === b;
}

function lastLine(text: string): string {
    const lines = text.split(/\r?\n/u).filter(line => line.trim());

    return lines[lines.length - 1] || "";
}
