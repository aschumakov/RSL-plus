import * as fs from "fs";
import * as path from "path";

import { commands, window, type ExtensionContext } from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

/**
 * Кэш версий до 1.4 в workspaceStorage. Его больше никто не читает: индекс
 * живёт в %LOCALAPPDATA%\rsl-plus\index. Сам он не исчезнет и ездит с
 * перемещаемым профилем — на большом проекте это около 80 МБ на каждое
 * рабочее пространство.
 */
const LEGACY_INDEX_CACHE = [
    "reference-index-v2.json",
    "reference-shards-v1",
    "catalog-store-v1",
    "compact-modules-v1.json"
];

/** Удаляет только известные файлы прежнего кэша, в фоне, молча. */
export async function removeLegacyIndexCache(
    storage: { fsPath: string } | undefined
): Promise<void> {
    if (!storage) {
        return;
    }

    await Promise.all(LEGACY_INDEX_CACHE.map(name =>
        fs.promises.rm(path.join(storage.fsPath, name), {
            recursive: true,
            force: true
        }).catch(() => undefined)
    ));
}

/**
 * Очистить индекс: сервер останавливается (и дописывает свои файлы),
 * каталог удаляется, сервер запускается и строит индекс заново.
 *
 * Удаляется и прежний каталог в workspaceStorage: туда писали версии до
 * 1.4, и сам он не исчезнет.
 */
export function registerClearIndex(
    context: ExtensionContext,
    client: LanguageClient
): void {
    context.subscriptions.push(
        commands.registerCommand("rsl.clearIndex", async () => {
            const answer = await client.sendRequest("rsl/indexDirectory")
                .catch(() => undefined) as
                { directory?: string; writable?: boolean; owner?: number } |
                undefined;
            const targets: string[] = [];

            if (answer?.directory && answer.writable) {
                targets.push(answer.directory);
            }

            if (context.storageUri) {
                targets.push(context.storageUri.fsPath);
            }

            await client.stop();

            for (const target of targets) {
                await fs.promises.rm(target, { recursive: true, force: true })
                    .catch(() => undefined);
            }

            await client.start();
            void window.showInformationMessage(
                answer?.directory && !answer.writable
                    ? "RSL: индекс проекта занят другим процессом (pid " +
                        answer.owner + ") и не очищен; прежний кэш удалён"
                    : "RSL: индекс очищен, проект индексируется заново"
            );
        })
    );
}
