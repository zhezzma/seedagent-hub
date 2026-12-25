/**
 * model-selection.ts — Shared backend helpers for extension settings routes:
 * - Secret masking (`SECRET_FIELD_MASK`, `maskSecret`, `resolveMaskedSecret`)
 * - Model catalog lookup & validation (authorized list for GET, full registry for PUT)
 * - Strict JSON body parsing helper for Hono settings routes
 */
import { fail, type ExtensionModelsDomain } from "@seedagent/sdk";
import { compareProviders } from "@earendil-works/pi-ai/providers/preferred";
import type { Context } from "hono";

export const SECRET_FIELD_MASK = "••••••••（已保存，未修改则保持不变）";

export function maskSecret(raw: string | undefined): string {
    return raw ? SECRET_FIELD_MASK : "";
}

export function resolveMaskedSecret(
    submitted: unknown,
    stored: string | undefined,
    opts?: { trim?: boolean },
): string {
    if (typeof submitted !== "string") return "";
    const normalized = opts?.trim === false ? submitted : submitted.trim();
    if (normalized === SECRET_FIELD_MASK) return stored ?? "";
    return normalized;
}

export type ModelCatalogMap = Record<string, string[]>;

export interface ModelGroupOption {
    provider: string;
    models: Array<{ id: string; name: string }>;
}

export function lookupProviderModels(
    catalog: ModelCatalogMap | null | undefined,
    provider: string,
): string[] | undefined {
    if (!catalog || !provider || !Object.hasOwn(catalog, provider)) return undefined;
    return catalog[provider];
}

export function parseModelRef(raw: unknown): { provider: string; model: string } | undefined {
    if (typeof raw !== "string") return undefined;
    const slash = raw.indexOf("/");
    if (slash <= 0 || slash >= raw.length - 1) return undefined;
    const provider = raw.slice(0, slash).trim();
    const model = raw.slice(slash + 1).trim();
    return provider && model ? { provider, model } : undefined;
}

function catalogFromEntries(entries: unknown[]): ModelCatalogMap {
    const out: ModelCatalogMap = {};
    for (const item of entries as Array<{ provider?: unknown; models?: unknown }>) {
        if (typeof item?.provider !== "string") continue;
        const models = Array.isArray(item.models)
            ? item.models
                .map((m) => (typeof m === "string" ? m : String((m as { id?: unknown })?.id ?? "")))
                .filter(Boolean)
            : [];
        out[item.provider] = models;
    }
    return out;
}

export function groupsFromEntries(entries: unknown[]): ModelGroupOption[] {
    const out: ModelGroupOption[] = [];
    for (const item of entries as Array<{ provider?: unknown; models?: unknown }>) {
        if (typeof item?.provider !== "string") continue;
        const models: Array<{ id: string; name: string }> = [];
        if (Array.isArray(item.models)) {
            for (const m of item.models) {
                if (typeof m === "string" && m) {
                    models.push({ id: m, name: m });
                } else if (m && typeof m === "object") {
                    const id = String((m as { id?: unknown }).id ?? "");
                    if (!id) continue;
                    const nameRaw = (m as { name?: unknown }).name;
                    models.push({ id, name: typeof nameRaw === "string" && nameRaw ? nameRaw : id });
                }
            }
        }
        out.push({ provider: item.provider, models });
    }
    // pi-ai 1.12.0 上游排序：preferred partner（radius/openrouter）优先，其余按字母序
    //（本函数纯同步无 registry，name 回退 id，与旧按 id 排序行为一致）。
    out.sort((a, b) => compareProviders({ id: a.provider, name: a.provider }, { id: b.provider, name: b.provider }));
    return out;
}

function truncateHint(text: string, max = 360): string {
    return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export async function listAuthorizedModelGroups(
    models?: Pick<ExtensionModelsDomain, "listAuthorizedCatalog"> & Partial<Pick<ExtensionModelsDomain, "ensureBuilt">>,
    opts?: { type?: "chat" | "classifier" },
): Promise<ModelGroupOption[]> {
    if (!models) return [];
    try {
        await models.ensureBuilt?.();
        const entries = opts?.type
            ? await models.listAuthorizedCatalog({ type: opts.type })
            : await models.listAuthorizedCatalog();
        return groupsFromEntries(entries);
    } catch {
        return [];
    }
}

async function readRegistryModelCatalog(
    models?: Pick<ExtensionModelsDomain, "listCatalog"> & Partial<Pick<ExtensionModelsDomain, "ensureBuilt">>,
    opts?: { type?: "chat" | "classifier" },
): Promise<ModelCatalogMap | null> {
    if (!models) return null;
    try {
        await models.ensureBuilt?.();
        const entries = opts?.type
            ? await models.listCatalog({ type: opts.type })
            : await models.listCatalog();
        const catalog = catalogFromEntries(entries);
        if (opts?.type !== "classifier" && Object.keys(catalog).length === 0) {
            return null;
        }
        return catalog;
    } catch {
        return null;
    }
}

export type ModelSelectionResult =
    | { ok: true; provider: string; model: string }
    | { ok: false; message: string };

/**
 * Validate a `"provider/model"` string or `{ provider, model }` object against the full model registry.
 * Preserves unchanged previous model when the registry is temporarily unavailable; fails closed for edits.
 */
export async function validateModelSelection(
    selection: { provider?: unknown; model?: unknown } | string,
    previous?: { provider?: string; model?: string },
    models?: Pick<ExtensionModelsDomain, "listCatalog"> & Partial<Pick<ExtensionModelsDomain, "ensureBuilt">>,
    opts?: { type?: "chat" | "classifier" },
): Promise<ModelSelectionResult> {
    let provider: string | undefined;
    let model: string | undefined;
    if (typeof selection === "string") {
        const parsed = parseModelRef(selection);
        provider = parsed?.provider;
        model = parsed?.model;
    } else if (selection && typeof selection === "object") {
        provider = typeof selection.provider === "string" ? selection.provider.trim() : undefined;
        model = typeof selection.model === "string" ? selection.model.trim() : undefined;
    }
    if (!provider || !model) {
        return { ok: false, message: "提供者与模型为必填项" };
    }

    const catalog = await readRegistryModelCatalog(models, opts);
    if (!catalog) {
        if (
            opts?.type !== "classifier"
            && previous?.provider?.trim() === provider
            && previous?.model?.trim() === model
        ) {
            return { ok: true, provider, model };
        }
        return { ok: false, message: "模型注册表未就绪，暂无法校验提供者与模型" };
    }

    const modelIds = lookupProviderModels(catalog, provider);
    if (!modelIds) {
        const available = Object.keys(catalog).sort().join(", ");
        const suffix = opts?.type === "classifier" ? available || "（无，注册表无 classifier 模型）" : available;
        return {
            ok: false,
            message: `provider "${provider}" 不在模型注册表中。可用：${truncateHint(suffix)}`,
        };
    }
    if (!modelIds.includes(model)) {
        return {
            ok: false,
            message: `model "${model}" 不在 provider ${provider} 的清单中。可用：${truncateHint(modelIds.join(", ") || "（无可用模型）")}`,
        };
    }

    return { ok: true, provider, model };
}

export async function parseJsonBody(
    c: Context,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: Response }> {
    let parsed: unknown;
    try {
        parsed = await c.req.json();
    } catch {
        return { ok: false, response: fail(c, "Invalid JSON body", 400) };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, response: fail(c, "Request body must be a JSON object", 400) };
    }
    return { ok: true, body: parsed as Record<string, unknown> };
}
