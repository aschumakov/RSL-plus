import { randomBytes } from "crypto";
import {
    commands,
    env,
    Position,
    ProgressLocation,
    Range,
    Selection,
    TextEditorRevealType,
    Uri,
    ViewColumn,
    window,
    workspace,
    type CodeAction,
    type Disposable,
    type ExtensionContext,
    type TextDocument,
    type TextEditor,
    type WebviewPanel
} from "vscode";

import type { IEditorCommandEnvironment } from "./editorCommands";
import {
    measureQuality,
    renderQualityHtml,
    type IQualityMetrics
} from "./qualityHtml";
import type { IRslRange, IRslPosition } from "../../shared/protocol/position";
import type {
    IRslQualityAnswer,
    IRslQualityReport
} from "../../shared/protocol/quality";
import { sendRslRequest } from "./rslRequests";

type QualityMessage =
    | { type: "refresh" | "copy" | "file" | "remember" }
    | { type: "go" | "block"; range: IRslRange }
    | { type: "extract" | "compare"; index: number };

const FRAGMENT_SCHEME = "rsl-quality";
/** Так называется действие сервера: см. extractMacro.ts. */
const EXTRACT_TITLE = "RSL: вынести операторы в процедуру";

/**
 * Отчёт о качестве кода во вкладке рядом с файлом.
 *
 * Считается только по команде. Вкладка одна: новый отчёт сменяет прежний,
 * иначе за час работы их накопится десяток.
 */
export function registerQualityView(
    context: ExtensionContext,
    environment: IEditorCommandEnvironment
): void {
    const view = new QualityView(environment);

    context.subscriptions.push(
        view,
        commands.registerCommand("rsl.quality.file", () => view.open(false)),
        commands.registerCommand("rsl.quality.block", () => view.open(true)),
        workspace.onDidChangeTextDocument(event =>
            view.onChange(event.document, event.contentChanges)),
        workspace.onDidCloseTextDocument(document => view.onClose(document)),
        workspace.registerTextDocumentContentProvider(FRAGMENT_SCHEME, {
            provideTextDocumentContent: uri => view.fragment(uri)
        })
    );
}

class QualityView implements Disposable {
    private panel: WebviewPanel | undefined;
    private answer: IRslQualityAnswer | undefined;
    /** Начало макроса или класса; нет — отчёт о файле. */
    private block: IRslPosition | undefined;
    private stale = false;
    /** Номер последнего запроса: ответы приходят и не по порядку. */
    private lastRequest = 0;
    /** Участки, открытые в сравнении: живут, пока оно открыто. */
    private readonly fragments = new Map<string, string>();
    private nextFragment = 0;
    /** Показатели, с которыми сравнивается отчёт: до закрытия окна. */
    private readonly baselines = new Map<string, IQualityMetrics>();

    constructor(private readonly environment: IEditorCommandEnvironment) {}

    dispose(): void {
        this.panel?.dispose();
    }

    fragment(uri: Uri): string {
        return this.fragments.get(uri.query) || "";
    }

    onClose({ uri }: TextDocument): void {
        if (uri.scheme === FRAGMENT_SCHEME) {
            this.fragments.delete(uri.query);
        }
    }

    async open(block: boolean): Promise<void> {
        const editor = window.activeTextEditor;

        if (editor?.document.languageId !== "rsl") {
            window.showInformationMessage(
                "Откройте файл RSL и поставьте в него курсор"
            );

            return;
        }

        await this.show(
            editor.document,
            block ? editor.selection.active : undefined
        );
    }

    /** Правка сдвинула строки: отчёт устарел, а начало блока переехало. */
    onChange(
        document: TextDocument,
        changes: readonly { range: Range; text: string }[]
    ): void {
        if (
            changes.length === 0 ||
            document.uri.toString() !== this.answer?.report.uri
        ) {
            return;
        }

        for (const { range, text } of changes) {
            if (this.block && range.end.line < this.block.line) {
                this.block = {
                    line: this.block.line + text.split("\n").length - 1 -
                        (range.end.line - range.start.line),
                    character: this.block.character
                };
            }
        }

        if (!this.stale) {
            this.stale = true;
            void this.panel?.webview.postMessage({ type: "stale" });
        }
    }

    private async show(
        document: TextDocument,
        position: IRslPosition | undefined
    ): Promise<void> {
        const client = this.environment.getClient();

        if (!client || !this.environment.isClientReady()) {
            window.showInformationMessage("RSL language server ещё запускается");

            return;
        }

        const version = document.version;
        const request = ++this.lastRequest;
        let answer: IRslQualityAnswer | null;

        try {
            answer = await window.withProgress(
                {
                    location: ProgressLocation.Window,
                    title: "RSL: анализ качества кода"
                },
                () => sendRslRequest(client, "rsl/quality", {
                    textDocument: { uri: document.uri.toString() },
                    position: position && {
                        line: position.line,
                        character: position.character
                    }
                })
            );
        } catch (error) {
            console.error("RSL: quality report failed", error);

            if (request !== this.lastRequest) {
                return;
            }

            window.showErrorMessage("Не удалось проанализировать код RSL");

            return;
        }

        /* Пока считался этот отчёт, попросили другой: он и нужен. */
        if (request !== this.lastRequest) {
            return;
        }

        if (!answer) {
            await this.explainEmpty(document, position, version);

            return;
        }

        const { report } = answer;

        /* Сервер мог записать адрес файла иначе: сверяем по адресу редактора. */
        report.uri = document.uri.toString();
        this.answer = answer;
        this.block = position && report.range.start;
        this.stale = document.version !== version;
        this.render(report);
    }

    private async explainEmpty(
        document: TextDocument,
        position: IRslPosition | undefined,
        version: number
    ): Promise<void> {
        if (document.version !== version || !position) {
            window.showInformationMessage(
                "Код изменился во время анализа, запустите его ещё раз"
            );

            return;
        }

        const whole = "Анализ файла";

        if (await window.showInformationMessage(
            "Курсор стоит вне макроса и класса",
            whole
        ) === whole) {
            await this.show(document, undefined);
        }
    }

    private render(report: IRslQualityReport): void {
        if (!this.panel) {
            this.panel = window.createWebviewPanel(
                "rslQuality",
                "",
                { viewColumn: ViewColumn.Beside, preserveFocus: true },
                { enableScripts: true, retainContextWhenHidden: true }
            );
            this.panel.webview.onDidReceiveMessage(message =>
                this.onMessage(message as QualityMessage));
            this.panel.onDidDispose(() => {
                this.panel = undefined;
                this.answer = undefined;
            });
        } else {
            this.panel.reveal(undefined, true);
        }

        this.panel.title = "Качество: " + report.title;

        const key = baselineKey(report);

        /* Без сообщений Problems счёт замечаний неполный: не с чего мерить. */
        if (!report.problemsPending && !this.baselines.has(key)) {
            this.baselines.set(key, measureQuality(report));
        }

        this.panel.webview.html = renderQualityHtml(report, {
            baseline: this.baselines.get(key),
            nonce: randomBytes(16).toString("hex"),
            fileLink: report.scope !== "file"
        });

        if (this.stale) {
            void this.panel.webview.postMessage({ type: "stale" });
        }
    }

    private async onMessage(message: QualityMessage): Promise<void> {
        const answer = this.answer;

        if (!answer) {
            return;
        }

        const document = await workspace.openTextDocument(
            Uri.parse(answer.report.uri)
        );

        switch (message.type) {
            case "refresh":
                await this.show(document, this.block);
                break;
            case "file":
                await this.show(document, undefined);
                break;
            case "block":
                await this.show(document, message.range.start);
                break;
            case "remember":
                this.baselines.delete(baselineKey(answer.report));
                this.render(answer.report);
                break;
            case "copy":
                await env.clipboard.writeText(answer.text);
                window.setStatusBarMessage("Отчёт скопирован", 3000);
                break;
            case "go":
                await reveal(document, message.range);
                break;
            case "extract":
                await this.extract(
                    document,
                    answer.report.findings[message.index]?.extract
                );
                break;
            case "compare":
                await this.compare(
                    document,
                    answer.report.findings[message.index]?.compare
                );
                break;
        }
    }

    /** Правку делает то же действие, что и лампочка редактора. */
    private async extract(
        document: TextDocument,
        range: IRslRange | undefined
    ): Promise<void> {
        if (!range || this.warnStale()) {
            return;
        }

        const version = document.version;
        const actions = await commands.executeCommand<CodeAction[]>(
            "vscode.executeCodeActionProvider",
            document.uri,
            toRange(range),
            "refactor.extract",
            5
        );
        const edit = actions?.find(action =>
            action.title === EXTRACT_TITLE)?.edit;

        if (!edit || document.version !== version) {
            window.showWarningMessage(
                "Этот блок сейчас нельзя вынести, обновите отчёт"
            );

            return;
        }

        if (!await workspace.applyEdit(edit)) {
            window.showErrorMessage("Не удалось вынести блок в процедуру");

            return;
        }

        const line = document.lineAt(range.start.line);
        const name = /\bExtracted\d*(?=\s*\()/u.exec(line.text);
        const start = new Position(range.start.line, name ? name.index : 0);

        await reveal(document, {
            start,
            end: start.translate(0, name ? name[0].length : 0)
        });
        await this.show(document, this.block);
        window.showInformationMessage(
            "Блок вынесен. Дайте процедуре понятное имя: F2 на её названии"
        );
    }

    private async compare(
        document: TextDocument,
        ranges: [IRslRange, IRslRange] | undefined
    ): Promise<void> {
        if (!ranges || this.warnStale()) {
            return;
        }

        const [left, right] = ranges.map(range => {
            const query = String(this.nextFragment++);

            this.fragments.set(query, document.getText(new Range(
                range.start.line,
                0,
                range.end.line,
                range.end.character
            )));

            return Uri.from({
                scheme: FRAGMENT_SCHEME,
                path: `/строка ${range.start.line + 1}.mac`,
                query
            });
        });

        await commands.executeCommand(
            "vscode.diff",
            left,
            right,
            `Повтор: строка ${ranges[0].start.line + 1} и строка ` +
                `${ranges[1].start.line + 1}`,
            { viewColumn: visibleEditor(document)?.viewColumn }
        );
    }

    private warnStale(): boolean {
        if (this.stale) {
            window.showInformationMessage(
                "Код изменился после анализа, сначала обновите отчёт"
            );
        }

        return this.stale;
    }
}

/** Файл, макрос и класс сравниваются каждый со своим прежним отчётом. */
function baselineKey({ uri, scope, title }: IRslQualityReport): string {
    return [uri, scope, title].join("\n");
}

function visibleEditor(document: TextDocument): TextEditor | undefined {
    return window.visibleTextEditors.find(editor =>
        editor.document.uri.toString() === document.uri.toString());
}

async function reveal(
    document: TextDocument,
    range: IRslRange
): Promise<void> {
    const editor = await window.showTextDocument(document, {
        viewColumn: visibleEditor(document)?.viewColumn || ViewColumn.One
    });
    const target = toRange(range);

    editor.selection = new Selection(target.start, target.end);
    editor.revealRange(target, TextEditorRevealType.InCenterIfOutsideViewport);
}

function toRange(range: IRslRange): Range {
    return new Range(
        range.start.line,
        range.start.character,
        range.end.line,
        range.end.character
    );
}
