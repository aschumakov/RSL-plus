/** Текст описания: LSP передаёт его строкой либо объектом MarkupContent. */
export function documentationText(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }

    return value && typeof value === "object" && "value" in value
        ? String((value as { value?: unknown }).value || "")
        : String(value || "");
}
