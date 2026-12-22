import type { IRslPosition, IRslRange } from "./position";

/** Блок кода вокруг курсора; повторный запрос расширяет выделение. */
export interface IRslCurrentBlockRangeParams {
    textDocument: { uri: string };
    position: IRslPosition;
    currentRange?: IRslRange;
}

export interface IRslStubRequest {
    uri: string;
}

export interface IRslStubAnswer {
    text?: string;
    error?: string;
}
