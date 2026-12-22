import { errorMessage } from "../core/errorText";
import { buildRslInlayHints } from "./inlayHintProvider";
import type {
    IRslLanguageFeatureEnvironment
} from "./languageFeatureEnvironment";
import { buildRslParameterInlayHints } from "./parameterInlayHints";
import { requestIsStale } from "./requestHelpers";

/*
 * Как часто разрешено просить клиента перезапросить подсказки типов. Разбор
 * нескольких открытых файлов даёт такие события пачкой.
 */
const INLAY_REFRESH_COALESCE_MS = 300;

/** Подсказки типов и имён параметров прямо в коде. */
export class RslInlayHintFeature {
    /** Файлы, которым отдали пустые подсказки: модель тогда не была готова. */
    private readonly pending = new Set<string>();
    private refreshTimer: NodeJS.Timeout | undefined;

    constructor(private environment: IRslLanguageFeatureEnvironment) {}

    register(): void {
        const { connection, documents, index, resolver } = this.environment;

        connection.languages.inlayHint.on(async (
            params,
            cancellationToken
        ) => {
            const document = documents.get(params.textDocument.uri);
            const hintSettings = document
                ? this.environment.getSettings(document.uri).inlayHints
                : undefined;

            if (
                !document ||
                !hintSettings ||
                (!hintSettings.variableTypes && !hintSettings.parameterNames)
            ) {
                return [];
            }

            this.environment.noteInteractiveActivity?.();
            const version = document.version;
            const span = this.environment.performance?.enabled
                ? this.environment.performance.start("inlayHints", {
                    uri: document.uri,
                    version,
                    lines: params.range.end.line - params.range.start.line
                })
                : undefined;
            const module = index.getCurrentModule(document.uri, version);

            /*
             * Разбор не форсируется: подсказки приходят на каждое нажатие
             * клавиши, и ожидание модели здесь снимало склейку правок. Пока
             * модели нет — подсказок нет, а по её готовности клиента просят
             * запросить их заново (notifyParsed).
             */
            if (!module) {
                this.environment.requestDocumentParse?.(document);
                this.pending.add(document.uri);
                if (span) {
                    this.environment.performance!.end(span, {
                        provisional: true,
                        hints: 0
                    });
                }
                return [];
            }

            if (requestIsStale(document, version, cancellationToken)) {
                if (span) {
                    this.environment.performance!.end(span, {
                        cancelled: true,
                        hints: 0
                    });
                }
                return [];
            }

            const stale = (): boolean =>
                requestIsStale(document, version, cancellationToken);
            const hints = [
                ...(hintSettings.variableTypes
                    ? buildRslInlayHints(module, resolver, params.range, stale)
                    : []),
                /*
                 * Имена параметров считаются по тому же снимку и тому же
                 * диапазону: разбор не форсируется, видимые строки не
                 * расширяются.
                 */
                ...(hintSettings.parameterNames
                    ? buildRslParameterInlayHints(
                        module,
                        resolver,
                        params.range,
                        stale
                    )
                    : [])
            ];

            if (span) {
                this.environment.performance!.end(span, {
                    cancelled: false,
                    hints: hints.length
                });
            }

            return hints;
        });
    }

    /**
     * Подсказки типов были запрошены до готовности модели и вернулись пустыми.
     *
     * Сам клиент о готовности не знает, и без этой просьбы подсказки появились
     * бы только со следующей правкой документа. Запросы объединяются: разбор
     * нескольких открытых файлов даёт их пачкой.
     */
    notifyParsed(uri: string): void {
        if (!this.pending.delete(uri) || this.refreshTimer) {
            return;
        }

        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            try {
                const result = this.environment.connection.languages
                    .inlayHint?.refresh?.();
                void Promise.resolve(result).catch(error =>
                    this.environment.log(
                        `Inlay hint refresh failed: ${errorMessage(error)}`
                    )
                );
            } catch (error) {
                this.environment.log(
                    `Inlay hint refresh failed: ${errorMessage(error)}`
                );
            }
        }, INLAY_REFRESH_COALESCE_MS);
    }

    dispose(): void {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
    }
}
