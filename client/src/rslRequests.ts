import type { CancellationToken } from "vscode";
import type { LanguageClient } from "vscode-languageclient/node";

import type { IRslRequests } from "../../shared/protocol/requests";

type RequestArguments<Params> = Params extends void
    ? []
    : [params: Params, token?: CancellationToken];

/** Свой запрос к серверу: параметры и ответ — по общему договору. */
export function sendRslRequest<Method extends keyof IRslRequests>(
    client: LanguageClient,
    method: Method,
    ...rest: RequestArguments<IRslRequests[Method]["params"]>
): Promise<IRslRequests[Method]["answer"]> {
    return client.sendRequest(method, ...(rest as [unknown]));
}
