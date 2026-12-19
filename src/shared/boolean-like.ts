/**
 * Parse common boolean-like values.
 * - boolean => returned as-is
 * - supported string token => parsed boolean
 * - anything else => undefined
 */
export function parseBooleanLike(value: unknown): boolean | undefined {
    if (typeof value === "boolean") {
        return value;
    }

    if (typeof value !== "string") {
        return undefined;
    }

    const normalized = value.trim().toLowerCase();

    if (["true", "on", "1", "yes", "y"].includes(normalized)) {
        return true;
    }

    if (["false", "off", "0", "no", "n"].includes(normalized)) {
        return false;
    }

    return undefined;
}
