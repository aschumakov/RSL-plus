import type {
    CancellationToken,
    Connection
} from "vscode-languageserver/node";

import type { IRslRequests } from "../../../shared/protocol/requests";

/** Обработчик своего запроса: параметры и ответ — по общему договору. */
export function onRslRequest<Method extends keyof IRslRequests>(
    connection: Connection,
    method: Method,
    handler: (
        params: IRslRequests[Method]["params"],
        token: CancellationToken
    ) => IRslRequests[Method]["answer"] |
        Promise<IRslRequests[Method]["answer"]>
): void {
    connection.onRequest(method, handler);
}
