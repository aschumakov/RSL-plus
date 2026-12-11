"use strict";

/*
 * Языковой сервер RSL-plus для Claude Code.
 *
 * Сервер не копируется в плагин, а берётся из установленного расширения VS
 * Code: одна версия у редактора и у агента, и обновляется она вместе с
 * расширением. В пути расширения есть номер версии, поэтому ищется
 * новейшая: ~/.vscode/extensions/achumakov.rsl-plus-<версия>/server/out/server.js.
 *
 * RSL_PLUS_SERVER — явный путь к server.js (например, к сборке из
 * репозитория плагина).
 *
 * Сервер грузится в этот же процесс: лишний процесс между Claude Code и
 * сервером ничего не даёт, а на Windows каждый запуск стоит заметного
 * времени.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

function compareVersions(left, right) {
    const a = left.split(/[.-]/).map(part => Number(part) || 0);
    const b = right.split(/[.-]/).map(part => Number(part) || 0);

    for (let at = 0; at < Math.max(a.length, b.length); at++) {
        const delta = (a[at] || 0) - (b[at] || 0);

        if (delta !== 0) {
            return delta;
        }
    }

    return 0;
}

/** Новейшее расширение rsl-plus, в котором есть сервер. */
function findInstalledServer() {
    const roots = [
        process.env.VSCODE_EXTENSIONS,
        path.join(os.homedir(), ".vscode", "extensions"),
        path.join(os.homedir(), ".vscode-insiders", "extensions")
    ].filter(Boolean);
    const found = [];

    for (const root of roots) {
        let names;

        try {
            names = fs.readdirSync(root);
        } catch (_error) {
            continue;
        }

        for (const name of names) {
            const match = /^achumakov\.rsl-plus-(\d+(?:\.\d+)*)$/iu.exec(name);
            const server = path.join(root, name, "server", "out", "server.js");

            if (match && fs.existsSync(server)) {
                found.push({ version: match[1], server });
            }
        }
    }

    found.sort((left, right) => compareVersions(right.version, left.version));

    return found[0] && found[0].server;
}

const server = process.env.RSL_PLUS_SERVER || findInstalledServer();

if (!server || !fs.existsSync(server)) {
    process.stderr.write(
        "rsl-plus: сервер не найден. Установите расширение RSL-plus в VS Code " +
        "или задайте RSL_PLUS_SERVER (путь к server.js).\n"
    );
    process.exit(1);
}

if (!process.argv.includes("--stdio")) {
    process.argv.push("--stdio");
}

require(server);
