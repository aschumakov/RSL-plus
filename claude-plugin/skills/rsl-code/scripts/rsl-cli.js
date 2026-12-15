"use strict";

/*
 * Командная строка RSL-plus (def, refs, imports, check, ...) из
 * установленного расширения VS Code — новейшей версии. RSL_PLUS_CLI —
 * явный путь к bin/rsl-plus.js (например, в репозитории плагина).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function compareVersions(left, right) {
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

function findInstalledCli() {
    const roots = [
        process.env.VSCODE_EXTENSIONS,
        path.join(os.homedir(), ".vscode", "extensions"),
        path.join(os.homedir(), ".vscode-insiders", "extensions")
    ].filter(Boolean);
    const found = [];

    for (const root of roots) {
        let names = [];

        try {
            names = fs.readdirSync(root);
        } catch (_error) {
            continue;
        }

        for (const name of names) {
            const match = /^achumakov\.rsl-plus-(\d+(?:\.\d+)*)$/iu.exec(name);
            const cli = path.join(root, name, "bin", "rsl-plus.js");

            if (match && fs.existsSync(cli)) {
                found.push({ version: match[1], cli });
            }
        }
    }

    found.sort((left, right) => compareVersions(right.version, left.version));

    return found[0];
}

/* def, refs, mcp и правка появились в 1.4: в прежних версиях их нет. */
const MINIMUM_VERSION = "1.4.0";
const installed = process.env.RSL_PLUS_CLI ? undefined : findInstalledCli();

if (installed && compareVersions(installed.version, MINIMUM_VERSION) < 0) {
    process.stderr.write(
        "rsl: установлено расширение RSL-plus " + installed.version +
        ", плагину нужно " + MINIMUM_VERSION + "+. Обновите расширение в " +
        "VS Code (или задайте RSL_PLUS_CLI — путь к bin/rsl-plus.js).\n"
    );
    process.exit(2);
}

const cli = process.env.RSL_PLUS_CLI || (installed && installed.cli);

if (!cli || !fs.existsSync(cli)) {
    process.stderr.write(
        "rsl: командная строка RSL-plus не найдена. Нужно расширение RSL-plus " +
        "1.4+ в VS Code или RSL_PLUS_CLI (путь к bin/rsl-plus.js).\n"
    );
    process.exit(2);
}

require(cli);
