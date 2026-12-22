import {
    commands,
    ProgressLocation,
    Uri,
    window,
    workspace,
    type ExtensionContext
} from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

export function registerStructuralCommands(
    context: ExtensionContext,
    client: LanguageClient
): void {
    registerSearch(context, client);
    registerReplace(context, client);
}

function registerSearch(
    context: ExtensionContext,
    client: LanguageClient
): void {
    /*
     * Структурный поиск: по явной команде.
     *
     * Образец описывает форму вызова, а не текст: `ExecMacroFile($file,
     * $args...)` найдёт вызов и с переносами строк, и с вложенным вызовом в
     * аргументе — там, где регулярное выражение уже не совпадает.
     */
    context.subscriptions.push(
        commands.registerCommand("rsl.structuralSearch", async () => {
            const pattern = await window.showInputBox({
                title: "RSL: структурный поиск",
                prompt: "Образец вызова; $имя — один аргумент, $имя... — остальные",
                placeHolder: "ExecMacroFile($file, $args...)"
            });

            if (!pattern) {
                return;
            }

            const channel = window.createOutputChannel(
                "RSL-plus: структурный поиск"
            );

            channel.appendLine("Образец: " + pattern);
            channel.show(true);

            const answer = await window.withProgress(
                {
                    location: ProgressLocation.Window,
                    title: "RSL: структурный поиск",
                    cancellable: true
                },
                (_progress, token) => client.sendRequest<{
                    hits?: Array<{
                        uri: string;
                        range: { start: { line: number; character: number } };
                        text: string;
                    }>;
                    scannedFiles?: number;
                    skippedFiles?: number;
                    problem?: string;
                    cancelled?: boolean;
                    truncated?: boolean;
                }>("rsl/structuralSearch", { pattern }, token)
            );

            if (answer?.problem) {
                channel.appendLine("Образец не разобран: " + answer.problem);

                return;
            }

            for (const hit of answer?.hits || []) {
                channel.appendLine(
                    Uri.parse(hit.uri).fsPath + ":" +
                    (hit.range.start.line + 1) + "  " +
                    hit.text.replace(/\s+/gu, " ")
                );
            }

            channel.appendLine(
                "Найдено " + (answer?.hits?.length || 0) +
                "; прочитано файлов " + (answer?.scannedFiles || 0) +
                ", отсеяно до чтения " + (answer?.skippedFiles || 0) +
                (answer?.cancelled ? "; поиск отменён" : "") +
                (answer?.truncated ? "; показано не всё" : "")
            );
        })
    );
}

function registerReplace(
    context: ExtensionContext,
    client: LanguageClient
): void {
    /*
     * Замена по структуре: продолжение структурного поиска.
     *
     * Двумя шагами. Сначала подготовка — она находит совпадения и
     * складывает правки, но ничего не применяет; пользователь читает
     * предпросмотр. Потом применение — оно сверяет содержимое каждого
     * файла заново: за время чтения файл могли поправить, и старые
     * диапазоны указывают уже не туда.
     */
    context.subscriptions.push(
        commands.registerCommand("rsl.structuralReplace", async () => {
            const pattern = await window.showInputBox({
                title: "RSL: структурная замена — образец",
                prompt: "Что искать; $имя — один аргумент, $имя... — остальные",
                placeHolder: "ExecMacroFile($file, $args...)"
            });

            if (!pattern) {
                return;
            }

            const replacement = await window.showInputBox({
                title: "RSL: структурная замена — на что",
                prompt: "Чем заменить; заполнители переносятся дословно",
                placeHolder: "ExecMacro2($file, $args...)"
            });

            if (!replacement) {
                return;
            }

            const channel = window.createOutputChannel(
                "RSL-plus: структурная замена"
            );

            channel.appendLine("Образец: " + pattern);
            channel.appendLine("Замена:  " + replacement);
            channel.show(true);

            const prepared = await window.withProgress(
                {
                    location: ProgressLocation.Window,
                    title: "RSL: структурная замена",
                    cancellable: true
                },
                (_progress, token) => client.sendRequest<{
                    previews?: Array<{
                        uri: string;
                        range: { start: { line: number } };
                        before: string;
                        after: string;
                    }>;
                    files?: number;
                    replacements?: number;
                    scannedFiles?: number;
                    skippedFiles?: number;
                    overlapping?: number;
                    problem?: string;
                    cancelled?: boolean;
                    truncated?: boolean;
                    /* Номер подготовленного: его называет применение. */
                    replaceId?: string;
                }>(
                    "rsl/structuralReplace",
                    { pattern, replacement },
                    token
                )
            );

            if (prepared?.problem) {
                channel.appendLine("Не разобрано: " + prepared.problem);

                return;
            }

            for (const preview of prepared?.previews || []) {
                channel.appendLine(
                    Uri.parse(preview.uri).fsPath + ":" +
                    (preview.range.start.line + 1) + eolFree(preview.before) +
                    "  ->  " + eolFree(preview.after)
                );
            }

            channel.appendLine(
                "Замен " + (prepared?.replacements || 0) +
                " в " + (prepared?.files || 0) + " файлах" +
                "; прочитано файлов " + (prepared?.scannedFiles || 0) +
                ", отсеяно до чтения " + (prepared?.skippedFiles || 0) +
                (prepared?.overlapping
                    ? "; вложенных совпадений пропущено " +
                        prepared.overlapping
                    : "") +
                (prepared?.cancelled ? "; отменено" : "") +
                (prepared?.truncated ? "; подготовлено не всё" : "")
            );

            if (!prepared?.replacements) {
                return;
            }

            if (!prepared.replaceId) {
                channel.appendLine(
                    "Применять нечего: сервер не подготовил замену."
                );

                return;
            }

            const choice = await window.showWarningMessage(
                "RSL: применить " + prepared.replacements +
                    " замен в " + prepared.files + " файлах?",
                { modal: true },
                "Применить"
            );

            if (choice !== "Применить") {
                channel.appendLine("Не применено.");

                return;
            }

            const applied = await client.sendRequest<{
                edit?: unknown;
                files?: number;
                replacements?: number;
                staleFiles?: string[];
                problem?: string;
            }>(
                "rsl/structuralReplaceApply",
                { replaceId: prepared.replaceId }
            );

            if (applied?.problem) {
                channel.appendLine("Не применено: " + applied.problem);

                return;
            }

            for (const stale of applied?.staleFiles || []) {
                channel.appendLine(
                    "Пропущен: файл изменился после подготовки — " +
                    Uri.parse(stale).fsPath
                );
            }

            if (!applied?.edit) {
                channel.appendLine("Применять нечего.");

                return;
            }

            const converted = await client.protocol2CodeConverter
                .asWorkspaceEdit(applied.edit as never);
            const done = converted
                ? await workspace.applyEdit(converted)
                : false;

            channel.appendLine(
                done
                    ? "Применено замен " + (applied.replacements || 0) +
                        " в " + (applied.files || 0) + " файлах."
                    : "Правка отклонена редактором: файл изменился."
            );
        })
    );
}

/** Код одной строкой: в списке замен переносы только мешают. */
function eolFree(text: string): string {
    return "  " + text.replace(/\s+/gu, " ").trim();
}
