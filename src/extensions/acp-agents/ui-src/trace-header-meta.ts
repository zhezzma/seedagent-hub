export interface AcpTraceHeaderMeta {
    model: string;
    thoughtLevel: string;
    mode: string;
}

export const TERMINAL_TRACE_STATUSES = new Set([
    "completed",
    "error",
    "aborted",
    "interrupted",
    "idle",
]);

const LEGACY_THOUGHT_TOKEN_RE = /^(?:off|none|minimal|low|medium|med|high|xhigh|max|auto|\d+k?)$/i;

export function normalizeMetaText(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

export function emptyTraceHeaderMeta(): AcpTraceHeaderMeta {
    return { model: "", thoughtLevel: "", mode: "" };
}

export function parseLegacyModelPair(
    rawModel: string,
    rawThought: string,
    hasExplicitThoughtKey: boolean,
): { model: string; thoughtLevel: string } {
    if (hasExplicitThoughtKey || rawThought || !rawModel) {
        return { model: rawModel, thoughtLevel: rawThought };
    }
    const match = /^(.+?)\s*\(([^()]+)\)$/.exec(rawModel);
    if (!match) return { model: rawModel, thoughtLevel: rawThought };
    const baseModel = match[1].trim();
    const token = match[2].trim();
    if (!baseModel || !token || !LEGACY_THOUGHT_TOKEN_RE.test(token)) {
        return { model: rawModel, thoughtLevel: rawThought };
    }
    return { model: baseModel, thoughtLevel: token };
}

export function extractInitialTabMeta(meta: Record<string, unknown> | undefined): AcpTraceHeaderMeta {
    const safeMeta = meta ?? {};
    const parsed = parseLegacyModelPair(
        normalizeMetaText(safeMeta.model),
        normalizeMetaText(safeMeta.thoughtLevel),
        "thoughtLevel" in safeMeta,
    );
    return {
        model: parsed.model,
        thoughtLevel: parsed.thoughtLevel,
        mode: normalizeMetaText(safeMeta.mode),
    };
}

export function applyLiveRuntimePatch(
    prev: AcpTraceHeaderMeta,
    patch: Record<string, unknown>,
): { next: AcpTraceHeaderMeta; touched: boolean } {
    let model = prev.model;
    let thoughtLevel = prev.thoughtLevel;
    let mode = prev.mode;
    let touched = false;

    if ("model" in patch) {
        model = patch.model === null ? "" : normalizeMetaText(patch.model);
        touched = true;
    }
    if ("thoughtLevel" in patch) {
        thoughtLevel = patch.thoughtLevel === null ? "" : normalizeMetaText(patch.thoughtLevel);
        touched = true;
    }
    if ("mode" in patch) {
        mode = patch.mode === null ? "" : normalizeMetaText(patch.mode);
        touched = true;
    }

    return {
        next: { model, thoughtLevel, mode },
        touched,
    };
}
