"use strict";

/**
 * Отметка о пройденном наборе: на том же коде второй раз его гонять незачем.
 *
 * Сборка VSIX и публикация требуют полного набора, а он часто только что
 * прошёл на этих же файлах. Отметка хранит отпечаток всего, от чего зависят
 * тесты; изменился любой такой файл, версия Node или система — набор идёт
 * заново. Описания (`*.md` в корне, `docs/`) тесты не читают, и правка
 * CHANGELOG отметку не снимает.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

/** Что к коду не относится: собранное, зависимости и описания. */
const SKIPPED = new Set([
    ".claude", ".git", ".github", ".vscode", "bench-out", "docs", "evals",
    "node_modules", "out", "rsl-plus-cli.js"
]);
const SKIPPED_FILES = /\.(?:log|patch|tgz|tsbuildinfo|vsix|zip)$/u;
const ROOT_DESCRIPTION = /\.(?:md|txt)$/u;

function stampPath(root) {
    return path.join(root, "node_modules", ".cache", "rsl-plus", "tests.json");
}

/** Отпечаток файлов, от которых зависит исход тестов. */
function sourceFingerprint(root) {
    const hash = crypto.createHash("sha256");
    const visit = directory => {
        const entries = fs.readdirSync(directory, { withFileTypes: true })
            .sort((left, right) => left.name < right.name ? -1 : 1);

        for (const entry of entries) {
            const file = path.join(directory, entry.name);

            if (SKIPPED.has(entry.name) || SKIPPED_FILES.test(entry.name) ||
                (directory === root && ROOT_DESCRIPTION.test(entry.name))) {
                continue;
            }

            if (entry.isDirectory()) {
                visit(file);
            } else {
                const content = fs.readFileSync(file);

                hash.update(path.relative(root, file).split(path.sep).join("/"));
                hash.update("\0" + content.length + "\0").update(content);
            }
        }
    };

    hash.update(process.version + process.platform + process.arch + "\0");
    visit(root);

    return hash.digest("hex");
}

/** Прошедший на этом отпечатке набор, если он был. */
function passedRun(root, fingerprint) {
    try {
        const stamp = JSON.parse(fs.readFileSync(stampPath(root), "utf8"));

        return stamp.fingerprint === fingerprint ? stamp : undefined;
    } catch {
        return undefined;
    }
}

function rememberPassedRun(root, stamp) {
    fs.mkdirSync(path.dirname(stampPath(root)), { recursive: true });
    fs.writeFileSync(stampPath(root), JSON.stringify(stamp, null, 2) + "\n");
}

/**
 * Собранное отвечает исходникам: тесты идут по собранному, и без этой
 * проверки прогон на вчерашней сборке отметил бы сегодняшний код.
 */
function isBuildCurrent(root) {
    const { status, stdout } = spawnSync(process.execPath, [
        path.join(root, "node_modules", "typescript", "bin", "tsc"),
        "-b", "--dry"
    ], { cwd: root, encoding: "utf8" });
    const projects = (stdout || "").match(/Project '/gu) || [];
    const current = (stdout || "").match(/is up to date/gu) || [];

    return status === 0 && projects.length > 0 &&
        projects.length === current.length;
}

module.exports = {
    isBuildCurrent, passedRun, rememberPassedRun, sourceFingerprint
};
