import {
    commands,
    window,
    type ExtensionContext,
    type OutputChannel
} from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";
import { sendRslRequest } from "../rslRequests";
import type { RslInspectorKind } from "../../../shared/protocol/serverStatus";

/* Окно вывода одно на окно VS Code, а не новое при каждом запуске. */
let memoryChannel: OutputChannel | undefined;

/** Отчёты о состоянии сервера: память и то, по чему он отвечал. */
export function registerInspectors(
    context: ExtensionContext,
    client: LanguageClient
): void {
    /*
     * Что сервер держит в памяти.
     *
     * Общая цифра heap не отвечает ни на вопрос «кто занял», ни на вопрос
     * «почему выросло»: постоянных структур много, и каждая молча добавляет к
     * сумме. Отчёт показывает их по отдельности.
     */
    context.subscriptions.push(
        commands.registerCommand("rsl.showServerStatus", () => {
            const channel = memoryChannel ??=
                window.createOutputChannel("RSL-plus: память");

            void sendRslRequest(client, "rsl/serverStatus").then(
                answer => {
                    channel.appendLine(answer?.report || "Сервер не ответил");
                    channel.show(true);
                },
                error => {
                    channel.appendLine(
                        "RSL: не удалось получить состояние сервера: " + error
                    );
                    channel.show(true);
                }
            );
        })
    );

    /*
     * Инспекторы: показывают состояние, по которому сервер отвечал.
     *
     * Работают только по команде и на обычную работу не влияют — ни кэшей не
     * греют, ни индексации не запускают. Нужны там, где ответ выглядит
     * неверным: между текстом и ответом лежат замыкание Import, ревизии
     * интерфейсов и кэши, и без такого отчёта разбираться в этом тяжело.
     */
    const inspectors: Array<[string, RslInspectorKind, string]> = [
        ["rsl.showSyntaxTree", "syntaxTree", "Синтаксическое дерево"],
        ["rsl.showSymbolTree", "symbolTree", "Дерево символов"],
        ["rsl.showModuleInterface", "moduleInterface", "Интерфейс модуля"],
        ["rsl.showImportClosure", "importClosure", "Замыкание Import"],
        ["rsl.explainSymbol", "explainSymbol", "Символ под курсором"],
        ["rsl.explainType", "explainType", "Тип под курсором"]
    ];

    for (const [command, kind, title] of inspectors) {
        context.subscriptions.push(
            commands.registerCommand(command, () => {
                const editor = window.activeTextEditor;

                if (!editor) {
                    void window.showInformationMessage(
                        "RSL: откройте файл, о котором спрашиваете"
                    );

                    return;
                }

                const channel = window.createOutputChannel(
                    "RSL-plus: " + title
                );

                void sendRslRequest(client, "rsl/inspect", {
                    kind,
                    uri: editor.document.uri.toString(),
                    offset: editor.document.offsetAt(editor.selection.active)
                }).then(
                    answer => {
                        channel.appendLine(
                            answer?.report || "Сервер не ответил"
                        );
                        channel.show(true);
                    },
                    error => {
                        channel.appendLine("RSL: отчёт не получен: " + error);
                        channel.show(true);
                    }
                );
            })
        );
    }
}
