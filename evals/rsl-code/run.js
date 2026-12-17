#!/usr/bin/env node
"use strict";

/*
 * Сравнение агента Claude Code на вопросах по rsmacro в трёх режимах:
 *
 *   base — без плагина: Read, Grep, Bash, как сейчас;
 *   lsp  — плагин rsl-plus без навыка: только языковой сервер;
 *   full — плагин с навыком rsl-code: сервер, индекс через CLI, mac.js.
 *
 * Каждый вопрос — отдельный `claude -p` в чистом клоне rsmacro. Снимаются
 * правильность (регулярные выражения по ответу или проверка правки),
 * токены, стоимость, ходы, вызовы инструментов и объём вывода
 * инструментов, попавший в контекст.
 *
 *   node evals/rsl-code/run.js --repo <клон rsmacro> [параметры]
 *
 *   --modes base,lsp,full   режимы (по умолчанию base,full)
 *   --cases def-1,refs      id вопросов или группы (def, refs, imports,
 *                           hierarchy, edit); по умолчанию все
 *   --repeat N              прогонов на вопрос и режим (по умолчанию 1)
 *   --model <модель>        модель для claude -p
 *   --claude <путь>         claude.exe; иначе CLAUDE_BIN, PATH или
 *                           установленный с приложением Claude
 *   --out <каталог>         куда писать runs.jsonl и summary.md
 *   --timeout <мин>         предел на один прогон (по умолчанию 15)
 *   --plugin <каталог>      другой каталог плагина для режима full (сравнить
 *                           два текста навыка)
 *   --dev                   сервер и CLI из этого репозитория (server/out,
 *                           bin/rsl-plus.js), а не из установленного
 *                           расширения VS Code
 *   --dry-run               показать команды, ничего не запуская
 *   --grade <runs.jsonl>    только пересчитать summary.md по прогонам
 *
 * Клон должен быть чистым (git status пуст): после каждого прогона он
 * возвращается к HEAD через git checkout и git clean.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const HERE = __dirname;
const PLUGIN = path.resolve(HERE, "..", "..", "claude-plugin");
const RSL = path.join(PLUGIN, "skills", "rsl-code", "scripts", "rsl");
const TOOLS = "Bash,Read,Grep,Glob,Edit,Write,LSP";
/** Инструменты сервера MCP плагина: в claude -p их некому разрешить вручную. */
const MCP_TOOLS = ["rsl_find", "rsl_usages", "rsl_file", "rsl_edit"].map(name => "mcp__plugin_rsl-plus_rsl__" + name).join(",");
const REPOSITORY = path.resolve(HERE, "..", "..");

/** Окружение плагина: с --dev — сборка этого репозитория. */
function pluginEnvironment(args) {
    const env = {};

    if (args.dev) {
        env.RSL_PLUS_CLI = path.join(REPOSITORY, "bin", "rsl-plus.js");
        env.RSL_PLUS_SERVER = path.join(REPOSITORY, "server", "out", "server.js");

        for (const file of [env.RSL_PLUS_CLI, env.RSL_PLUS_SERVER]) {
            if (!fs.existsSync(file)) {
                fail("--dev: нет " + file + " — соберите репозиторий (npx tsc -b)");
            }
        }
    }

    return env;
}

function fail(message) {
    process.stderr.write("run.js: " + message + "\n");
    process.exit(2);
}

function parseArguments(argv) {
    const args = {
        modes: ["base", "full"],
        cases: [],
        repeat: 1,
        timeoutMinutes: 15
    };

    for (let at = 0; at < argv.length; at++) {
        const value = () => {
            if (at + 1 >= argv.length) {
                fail("нет значения у " + argv[at]);
            }

            return argv[++at];
        };

        switch (argv[at]) {
            case "--repo": args.repo = path.resolve(value()); break;
            case "--modes": args.modes = value().split(",").map(item => item.trim()); break;
            case "--cases": args.cases = value().split(",").map(item => item.trim()); break;
            case "--repeat": args.repeat = Number(value()) || 1; break;
            case "--model": args.model = value(); break;
            case "--claude": args.claude = value(); break;
            case "--out": args.out = path.resolve(value()); break;
            case "--timeout": args.timeoutMinutes = Number(value()) || 15; break;
            case "--dry-run": args.dryRun = true; break;
            case "--dev": args.dev = true; break;
            case "--plugin": args.plugin = path.resolve(value()); break;
            case "--grade": args.grade = path.resolve(value()); break;
            default: fail("неизвестный параметр: " + argv[at]);
        }
    }

    for (const mode of args.modes) {
        if (!["base", "lsp", "full"].includes(mode)) {
            fail("неизвестный режим: " + mode);
        }
    }

    return args;
}

/* ───────────────────────────── окружение ──────────────────────────────── */

function findClaude(explicit) {
    const candidates = [explicit, process.env.CLAUDE_BIN].filter(Boolean);

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    const which = spawnSync(process.platform === "win32" ? "where" : "which", ["claude"], {
        encoding: "utf8"
    });
    const onPath = (which.stdout || "").split(/\r?\n/u).find(Boolean);

    if (which.status === 0 && onPath) {
        return onPath.trim();
    }

    /* Claude Code, установленный вместе с приложением Claude. */
    const root = path.join(process.env.APPDATA || "", "Claude", "claude-code");
    const found = [];

    try {
        for (const version of fs.readdirSync(root)) {
            for (const build of fs.readdirSync(path.join(root, version))) {
                const exe = path.join(root, version, build, "claude.exe");

                if (fs.existsSync(exe)) {
                    found.push({ version, exe });
                }
            }
        }
    } catch (_error) {
        /* Приложения нет. */
    }

    found.sort((left, right) => compareVersions(right.version, left.version));

    return found[0] && found[0].exe;
}

function compareVersions(left, right) {
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);

    for (let at = 0; at < Math.max(a.length, b.length); at++) {
        if ((a[at] || 0) !== (b[at] || 0)) {
            return (a[at] || 0) - (b[at] || 0);
        }
    }

    return 0;
}

function git(repo, ...argv) {
    const result = spawnSync("git", ["-C", repo, ...argv], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024
    });

    if (result.status !== 0) {
        fail("git " + argv.join(" ") + ": " + (result.stderr || "").trim());
    }

    return result.stdout;
}

function restore(repo) {
    git(repo, "checkout", "--", ".");
    git(repo, "clean", "-fdq");
}

/** Индекс нужен режимам с плагином: без него CLI читает весь проект. */
function ensureIndex(repo, dryRun, env) {
    const status = spawnSync("bash", [RSL, "index", "status", "--format", "jsonl"], {
        cwd: repo,
        encoding: "utf8",
        env: { ...process.env, ...env }
    });
    let value = {};

    try {
        value = JSON.parse((status.stdout || "").split(/\r?\n/u)[0]);
    } catch (_error) {
        /* Нет индекса или нет CLI: решит build. */
    }

    if (value.indexedFiles && value.indexedFiles >= value.projectFiles * 0.95) {
        console.log("Индекс: " + value.indexedFiles + " из " + value.projectFiles + " файлов");
        return;
    }

    console.log("Индекса нет или он неполон — rsl index build");

    if (dryRun) {
        return;
    }

    const build = spawnSync("bash", [RSL, "index", "build"], {
        cwd: repo,
        stdio: "inherit",
        env: { ...process.env, ...env }
    });

    if (build.status !== 0) {
        fail("rsl index build завершился с кодом " + build.status);
    }
}

/** Плагин без навыка — для режима lsp. */
function pluginWithoutSkill(out) {
    const target = path.join(out, "plugin-lsp-only");

    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(PLUGIN, target, {
        recursive: true,
        filter: source => !source.startsWith(path.join(PLUGIN, "skills"))
    });

    return target;
}

/* ─────────────────────────────── прогон ───────────────────────────────── */

function commandFor(args, mode, prompt, lspPlugin) {
    const argv = [
        "-p", prompt,
        "--output-format", "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--permission-mode", "acceptEdits",
        "--allowedTools", mode === "full" ? TOOLS + "," + MCP_TOOLS : TOOLS,
        /*
         * Установленный у пользователя rsl-plus — только в этом запуске
         * выключен: иначе base его видит, а full получает два плагина.
         * Настройки пользователя не меняются.
         */
        "--settings", JSON.stringify({ enabledPlugins: { "rsl-plus@rsl-plus": false } })
    ];

    if (args.model) {
        argv.push("--model", args.model);
    }

    if (mode === "full") {
        argv.push("--plugin-dir", args.plugin || PLUGIN);
    } else if (mode === "lsp") {
        argv.push("--plugin-dir", lspPlugin);
    }

    return argv;
}

function runClaude(claude, argv, repo, mode, timeoutMs, extraEnv) {
    const env = { ...process.env, ...(mode === "base" ? {} : extraEnv) };

    /* Вложенный запуск из сессии Claude Code или приложения: переменные
       сессии не передаём, иначе claude -p считает, что вход не выполнен. */
    for (const name of Object.keys(env)) {
        if (name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE_") || name.startsWith("CLAUDE_AGENT_SDK_")) {
            delete env[name];
        }
    }

    if (mode !== "base") {
        env.ENABLE_LSP_TOOL = "1";
    }

    return new Promise(resolve => {
        const started = Date.now();
        const child = spawn(claude, argv, { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
        const events = [];
        let buffer = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill(), timeoutMs);

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
            buffer += chunk;

            let newline;

            while ((newline = buffer.indexOf("\n")) >= 0) {
                const line = buffer.slice(0, newline).trim();

                buffer = buffer.slice(newline + 1);

                if (line) {
                    try {
                        events.push(JSON.parse(line));
                    } catch (_error) {
                        /* Не JSON — служебный вывод. */
                    }
                }
            }
        });
        child.stderr.on("data", chunk => {
            stderr += chunk;
        });
        child.on("close", code => {
            clearTimeout(timer);
            resolve({ code, events, stderr, wallMs: Date.now() - started });
        });
    });
}

/** Метрики из потока stream-json. */
function measure(run) {
    const tools = {};
    const readFiles = new Set();
    let toolOutputChars = 0;
    let result;

    for (const event of run.events) {
        const content = event.message && Array.isArray(event.message.content)
            ? event.message.content
            : [];

        if (event.type === "assistant") {
            for (const part of content) {
                if (part.type === "tool_use") {
                    tools[part.name] = (tools[part.name] || 0) + 1;

                    if (part.name === "Read" && part.input && part.input.file_path) {
                        readFiles.add(String(part.input.file_path).toLowerCase());
                    }
                }
            }
        } else if (event.type === "user") {
            for (const part of content) {
                if (part.type === "tool_result") {
                    toolOutputChars += typeof part.content === "string"
                        ? part.content.length
                        : JSON.stringify(part.content || "").length;
                }
            }
        } else if (event.type === "result") {
            result = event;
        }
    }

    const usage = (result && result.usage) || {};

    return {
        answer: (result && result.result) || "",
        isError: !result || !!result.is_error,
        turns: result ? result.num_turns : undefined,
        costUsd: result ? result.total_cost_usd : undefined,
        durationMs: result ? result.duration_ms : run.wallMs,
        inputTokens: (usage.input_tokens || 0) +
            (usage.cache_creation_input_tokens || 0) +
            (usage.cache_read_input_tokens || 0),
        outputTokens: usage.output_tokens || 0,
        tools,
        toolCalls: Object.values(tools).reduce((sum, count) => sum + count, 0),
        readFiles: readFiles.size,
        toolOutputChars
    };
}

/* ─────────────────────────────── оценка ───────────────────────────────── */

function detectEncoding(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return "utf16le";
    }

    if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        return "utf8";
    }

    try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);

        return "utf8";
    } catch (_error) {
        return "cp866";
    }
}

function decode(bytes, encoding) {
    if (encoding === "utf16le") {
        return bytes.subarray(2).toString("utf16le");
    }

    return encoding === "utf8"
        ? bytes.toString("utf8").replace(/^﻿/u, "")
        : new TextDecoder("ibm866").decode(bytes);
}

/**
 * Незакоммиченная правка до вопроса: для «проверь мои изменения».
 *
 * Только ASCII и побайтно (latin1): файл в CP866 или UTF-8 остаётся в
 * своей кодировке. Каждый old — ровно одно место.
 */
function applySetup(testCase, repo) {
    for (const step of testCase.setup || []) {
        if (/[^\x00-\x7F]/u.test(step.old + step.new)) {
            fail(testCase.id + ": setup — только ASCII");
        }

        const file = path.join(repo, step.file);
        const text = fs.readFileSync(file).toString("latin1");

        if (text.split(step.old).length !== 2) {
            fail(testCase.id + ": setup — в " + step.file + " не ровно одно место: " + step.old);
        }

        fs.writeFileSync(file, Buffer.from(text.replace(step.old, step.new), "latin1"));
    }
}

function gradeAnswer(testCase, answer) {
    const missing = testCase.expect.filter(pattern => !new RegExp(pattern, "iu").test(answer));

    return { pass: missing.length === 0, missing };
}

/** Правка: кодировка та же, изменены только нужные строки нужного файла. */
function gradeEdit(testCase, repo) {
    const spec = testCase.edit;
    const problems = [];
    const changed = git(repo, "status", "--porcelain")
        .split(/\r?\n/u)
        .filter(Boolean)
        .map(line => line.slice(3).trim().replace(/^"|"$/gu, ""));
    const others = changed.filter(file => file.toLowerCase() !== spec.file.toLowerCase());

    if (others.length > 0) {
        problems.push("изменены и другие файлы: " + others.join(", "));
    }

    const absolute = path.join(repo, spec.file);
    const bytes = fs.readFileSync(absolute);
    const encoding = detectEncoding(bytes);

    if (encoding !== spec.encoding) {
        problems.push("кодировка " + encoding + " вместо " + spec.encoding);
    }

    const text = decode(bytes, encoding);
    const lf = (text.match(/(^|[^\r])\n/gu) || []).length;

    if (lf > 0) {
        problems.push("строк с LF без CR: " + lf);
    }

    if (!new RegExp(spec.contains, "u").test(text)) {
        problems.push("нет текста /" + spec.contains + "/");
    }

    /* numstat по UTF-16 бесполезен (git считает файл двоичным): по тексту. */
    const original = decode(
        Buffer.from(spawnSync("git", ["-C", repo, "show", "HEAD:" + spec.file], {
            maxBuffer: 64 * 1024 * 1024
        }).stdout),
        spec.encoding
    );
    const before = original.split(/\r?\n/u);
    const after = text.split(/\r?\n/u);
    const counts = lineDelta(before, after);

    if (counts.added !== spec.added || counts.removed !== spec.removed) {
        problems.push(
            "строк +" + counts.added + "/-" + counts.removed +
            " вместо +" + spec.added + "/-" + spec.removed
        );
    }

    return { pass: problems.length === 0, problems };
}

/** Сколько строк добавлено и удалено: общий префикс и суффикс, остальное — разница. */
function lineDelta(before, after) {
    let head = 0;

    while (head < before.length && head < after.length && before[head] === after[head]) {
        head++;
    }

    let tail = 0;

    while (
        tail < before.length - head &&
        tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail++;
    }

    return {
        removed: before.length - head - tail,
        added: after.length - head - tail
    };
}

/* ─────────────────────────────── отчёт ────────────────────────────────── */

function summarize(runs, modes) {
    const lines = [];
    const byCase = new Map();

    for (const run of runs) {
        const list = byCase.get(run.id) || [];

        list.push(run);
        byCase.set(run.id, list);
    }

    const average = (items, pick) => items.length === 0
        ? 0
        : items.reduce((sum, item) => sum + (pick(item) || 0), 0) / items.length;
    const format = (value, digits = 0) => value.toLocaleString("ru-RU", {
        maximumFractionDigits: digits,
        minimumFractionDigits: digits
    });

    lines.push("# rsl-code: сравнение режимов", "");
    lines.push("| Режим | Верно | Токены входа (ср.) | Токены выхода (ср.) | $ (ср.) | Ходы (ср.) | Вызовы инструментов (ср.) | Вывод инструментов, симв. (ср.) | Время, с (ср.) |");
    lines.push("|---|---|---|---|---|---|---|---|---|");

    for (const mode of modes) {
        const items = runs.filter(run => run.mode === mode);

        if (items.length === 0) {
            continue;
        }

        lines.push("| " + [
            mode,
            items.filter(run => run.pass).length + " из " + items.length,
            format(average(items, run => run.metrics.inputTokens)),
            format(average(items, run => run.metrics.outputTokens)),
            format(average(items, run => run.metrics.costUsd), 3),
            format(average(items, run => run.metrics.turns), 1),
            format(average(items, run => run.metrics.toolCalls), 1),
            format(average(items, run => run.metrics.toolOutputChars)),
            format(average(items, run => run.metrics.durationMs) / 1000, 0)
        ].join(" | ") + " |");
    }

    lines.push("", "## По вопросам", "");
    lines.push("| Вопрос | " + modes.map(mode => mode + ": верно / токены входа / вызовы").join(" | ") + " |");
    lines.push("|---|" + modes.map(() => "---").join("|") + "|");

    for (const [id, items] of byCase) {
        const cells = modes.map(mode => {
            const own = items.filter(run => run.mode === mode);

            if (own.length === 0) {
                return "—";
            }

            return own.filter(run => run.pass).length + "/" + own.length + " · " +
                format(average(own, run => run.metrics.inputTokens)) + " · " +
                format(average(own, run => run.metrics.toolCalls), 1);
        });

        lines.push("| " + id + " | " + cells.join(" | ") + " |");
    }

    const failures = runs.filter(run => !run.pass);

    if (failures.length > 0) {
        lines.push("", "## Неверные ответы", "");

        for (const run of failures) {
            lines.push(
                "- **" + run.id + "** (" + run.mode + "): " +
                (run.grade.missing ? "нет " + run.grade.missing.map(item => "`" + item + "`").join(", ") : "") +
                (run.grade.problems ? run.grade.problems.join("; ") : "") +
                (run.metrics.isError ? " — прогон завершился ошибкой" : "")
            );
        }
    }

    return lines.join("\n") + "\n";
}

/* ─────────────────────────────── main ─────────────────────────────────── */

async function main() {
    const args = parseArguments(process.argv.slice(2));
    const all = JSON.parse(fs.readFileSync(path.join(HERE, "cases.json"), "utf8")).cases;

    if (args.grade) {
        const runs = fs.readFileSync(args.grade, "utf8").split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line));
        const modes = [...new Set(runs.map(run => run.mode))];
        const target = path.join(path.dirname(args.grade), "summary.md");

        fs.writeFileSync(target, summarize(runs, modes), "utf8");
        console.log("Отчёт: " + target);
        return;
    }

    if (!args.repo) {
        fail("нужен --repo <клон rsmacro>");
    }

    const cases = args.cases.length === 0
        ? all
        : all.filter(item => args.cases.includes(item.id) || args.cases.includes(item.group));

    if (cases.length === 0) {
        fail("нет вопросов по --cases " + args.cases.join(","));
    }

    if (git(args.repo, "status", "--porcelain").trim() !== "") {
        fail("клон " + args.repo + " не чистый: нужен отдельный клон, его файлы будут сбрасываться");
    }

    if (fs.existsSync(path.join(os.homedir(), ".claude", "skills", "rsl-code"))) {
        console.warn("Внимание: ~/.claude/skills/rsl-code есть — режим base его увидит");
    }

    const claude = findClaude(args.claude);

    if (!claude) {
        fail("claude не найден: задайте --claude или CLAUDE_BIN");
    }

    const stamp = new Date().toISOString().replace(/[:.]/gu, "-").slice(0, 19);
    const out = args.out || path.join(HERE, "out", stamp);

    fs.mkdirSync(out, { recursive: true });

    const env = pluginEnvironment(args);

    if (args.modes.some(mode => mode !== "base")) {
        ensureIndex(args.repo, args.dryRun, env);
    }

    const lspPlugin = args.modes.includes("lsp") ? pluginWithoutSkill(out) : undefined;
    const runsFile = path.join(out, "runs.jsonl");
    const runs = [];

    console.log("claude: " + claude);
    console.log("Вопросов: " + cases.length + ", режимы: " + args.modes.join(", ") + ", повторов: " + args.repeat);
    console.log("Результаты: " + out);

    for (let round = 1; round <= args.repeat; round++) {
        for (const testCase of cases) {
            for (const mode of args.modes) {
                const argv = commandFor(args, mode, testCase.prompt, lspPlugin);

                if (args.dryRun) {
                    console.log("[" + mode + "] " + testCase.id + ": " + [claude, ...argv].map(item => JSON.stringify(item)).join(" "));
                    continue;
                }

                restore(args.repo);
                applySetup(testCase, args.repo);

                const run = await runClaude(claude, argv, args.repo, mode, args.timeoutMinutes * 60_000, env);
                const metrics = measure(run);

                /* Сбой окружения, а не ответ: дальше прогонять бессмысленно. */
                if (metrics.isError && metrics.turns <= 1 && metrics.toolCalls === 0) {
                    restore(args.repo);
                    fail(
                        "claude -p не ответил (" + testCase.id + ", " + mode + "): " +
                        (metrics.answer || run.stderr.trim() || "код " + run.code) +
                        (/log ?in/iu.test(metrics.answer)
                            ? "\nВойдите в Claude Code в терминале: claude auth login (или /login в claude)"
                            : "")
                    );
                }
                const grade = testCase.edit
                    ? gradeEdit(testCase, args.repo)
                    : gradeAnswer(testCase, metrics.answer);
                const record = {
                    id: testCase.id,
                    group: testCase.group,
                    mode,
                    round,
                    pass: grade.pass && !metrics.isError,
                    grade,
                    metrics,
                    exitCode: run.code,
                    stderr: run.stderr.slice(-2000)
                };

                restore(args.repo);
                runs.push(record);
                fs.appendFileSync(runsFile, JSON.stringify(record) + "\n", "utf8");
                fs.writeFileSync(
                    path.join(out, testCase.id + "." + mode + "." + round + ".events.jsonl"),
                    run.events.map(event => JSON.stringify(event)).join("\n") + "\n",
                    "utf8"
                );
                console.log(
                    (record.pass ? "[OK]   " : "[FAIL] ") + testCase.id + " " + mode +
                    " — вход " + metrics.inputTokens + ", выход " + metrics.outputTokens +
                    ", вызовов " + metrics.toolCalls + ", $" + (metrics.costUsd || 0).toFixed(3)
                );
            }
        }
    }

    if (!args.dryRun) {
        fs.writeFileSync(path.join(out, "summary.md"), summarize(runs, args.modes), "utf8");
        console.log("Отчёт: " + path.join(out, "summary.md"));
    }
}

if (require.main === module) {
    main().catch(error => fail(error && error.stack || String(error)));
}

module.exports = { gradeAnswer, gradeEdit, lineDelta, measure, summarize, commandFor };
