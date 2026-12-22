import type { CancellationToken, Diagnostic } from "vscode-languageserver/node";

import { buildRslQualityReport } from "../quality/qualityReport";
import { formatRslQualityText, reportSource } from "../quality/qualityText";
import type {
    IRslLanguageFeatureEnvironment
} from "./languageFeatureEnvironment";
import { parsedRequestDocument } from "./requestHelpers";

interface IRslQualityParams {
    textDocument: { uri: string };
    /** Нет — отчёт обо всём файле. */
    position?: { line: number; character: number };
}

/** Проверка после правки занимает доли секунды; дольше отчёт не ждёт. */
const PROBLEMS_WAIT_MS = 2000;
const PROBLEMS_POLL_MS = 50;

async function awaitProblems(
    current: () => Diagnostic[] | undefined,
    cancellationToken: CancellationToken
): Promise<Diagnostic[] | undefined> {
    const deadline = Date.now() + PROBLEMS_WAIT_MS;
    let problems = current();

    while (
        !problems && Date.now() < deadline &&
        !cancellationToken.isCancellationRequested
    ) {
        await new Promise(resolve => setTimeout(resolve, PROBLEMS_POLL_MS));
        problems = current();
    }

    return problems;
}

/** Отчёт о качестве файла или блока кода. */
export function registerRslQuality(
    environment: IRslLanguageFeatureEnvironment
): void {
    const { connection, index } = environment;

    /* Качество кода: по команде, в Problems и в фон не попадает. */
    connection.onRequest(
        "rsl/quality",
        async (
            params: IRslQualityParams,
            cancellationToken: CancellationToken
        ) => {
            const document = await parsedRequestDocument(
                environment, params, cancellationToken
            );
            const { getProblems } = environment;
            const problems = document && getProblems &&
                await awaitProblems(
                    () => getProblems(document.uri),
                    cancellationToken
                );
            /* После ожидания: текст за это время могли изменить. */
            const module = document && index.getCurrentModule(
                document.uri,
                document.version
            );

            if (!document || !module) {
                return null;
            }

            const settings = environment.getSettings(document.uri);
            const report = await buildRslQualityReport(module, {
                offset: params.position &&
                    document.offsetAt(params.position),
                settings: settings.quality,
                problems,
                isCancelled: () =>
                    cancellationToken.isCancellationRequested
            });

            return report
                ? { report, text: formatRslQualityText(
                    report,
                    reportSource(module, report)
                ) }
                : null;
        }
    );
}
