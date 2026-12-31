"use strict";

/**
 * Временные каталоги тестов: заводятся здесь и сами убираются при выходе.
 *
 * Windows ещё мгновение держит только что закрытый файл (антивирус, индекс
 * поиска), и удаление каталога без повторов роняло проверку, которая прошла.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

const created = [];

/** Удалить дерево, повторяя, пока его держат. */
function removeTree(directory) {
    fs.rmSync(directory, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 50
    });
}

/** То же, не занимая поток: рядом ещё работают службы и worker. */
function removeTreeAsync(directory) {
    return fs.promises.rm(directory, {
        recursive: true, force: true, maxRetries: 20, retryDelay: 50
    });
}

/** Новый каталог; удалится, когда процесс теста завершится. */
function temporaryDirectory(prefix) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));

    created.push(directory);

    return directory;
}

process.on("exit", () => {
    for (const directory of created) {
        try {
            removeTree(directory);
        } catch (error) {
            /* Проверки прошли; мусор во временной папке — не их провал. */
            console.error("Не удалён " + directory + ": " + error.message);
        }
    }
});

module.exports = { removeTree, removeTreeAsync, temporaryDirectory };
