import { parseModelRef } from "../../shared/model-ref.js";
import { listAuthorizedModelGroups, type ModelGroupOption, type ModelSelectionResult } from "../../shared/model-selection.js";
import { getSubagentContext } from "./ctx.js";
import type { BuiltinId, PoolCatalog, PoolEntry, PoolSettings } from "./model-pool-types.js";

export const builtinTags: PoolCatalog["builtinTags"] = [
    { id: "quick", name: "快速任务", description: "适合简单、重复、明确的任务，如文件检索、信息整理、简单修改，优先考虑执行速度。" },
    { id: "coding", name: "编程开发", description: "适合代码编写、功能实现、调试、重构、测试及代码审查。" },
    { id: "reasoning", name: "深度推理", description: "适合复杂问题分析、架构设计、技术决策、疑难问题排查，优先考虑结果质量。" },
];

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function identifier(value: unknown): value is string {
    return typeof value === "string" && !!value.trim() && !/[\r\n\u0000]/.test(value);
}

const empty = (): PoolSettings => ({ autoSelectModel: true, modelPool: [], customTags: [], tagDescriptionOverrides: {} });

type ParsedSettings = { ok: true; value: PoolSettings } | { ok: false; message: string };

/** Both HTTP updates and hand-edited settings cross a trust boundary. Never spread unknown fields into the config. */
export function parsePoolSettings(input: Record<string, unknown>): ParsedSettings {
    const { autoSelectModel = true, modelPool = [], customTags = [], tagDescriptionOverrides = {} } = input;
    if (typeof autoSelectModel !== "boolean" || !Array.isArray(modelPool) || !Array.isArray(customTags) || !record(tagDescriptionOverrides)) {
        return { ok: false, message: "模型池设置格式错误" };
    }
    const value = empty();
    value.autoSelectModel = autoSelectModel;
    for (const [id, text] of Object.entries(tagDescriptionOverrides)) {
        if (!builtinTags.some(tag => tag.id === id) || typeof text !== "string") return { ok: false, message: "无效的内置标签说明" };
        if (text.trim() && text.trim() !== builtinTags.find(tag => tag.id === id)!.description) value.tagDescriptionOverrides[id as BuiltinId] = text.trim();
    }
    const ids = new Set<string>(builtinTags.map(tag => tag.id));
    const names = new Set(builtinTags.map(tag => tag.name.toLowerCase()));
    for (const tag of customTags) {
        if (!record(tag) || !identifier(tag.id) || !identifier(tag.name) || (tag.description !== undefined && typeof tag.description !== "string")) {
            return { ok: false, message: "请填写自定义标签名称并检查说明" };
        }
        const id = tag.id.trim(), name = tag.name.trim(), description = tag.description?.trim();
        if (ids.has(id) || names.has(name.toLowerCase())) return { ok: false, message: `标签重复：${name}` };
        ids.add(id);
        names.add(name.toLowerCase());
        value.customTags.push({ id, name, ...(description && { description }) });
    }
    const refs = new Set<string>(), aliases = new Set<string>();
    for (const row of modelPool) {
        if (!record(row) || !identifier(row.provider) || row.provider.includes("/") || !identifier(row.model)
            || typeof row.enabled !== "boolean" || !Array.isArray(row.tags) || (row.alias !== undefined && typeof row.alias !== "string")) {
            return { ok: false, message: `请检查第 ${value.modelPool.length + 1} 行的模型和标签` };
        }
        const provider = row.provider.trim(), model = row.model.trim(), alias = row.alias?.trim();
        const ref = `${provider}/${model}`;
        if (refs.has(ref)) return { ok: false, message: `模型重复：${ref}` };
        refs.add(ref);
        if (alias) {
            if (!identifier(alias) || alias.includes("/")) return { ok: false, message: "模型别名不能包含 / 或换行" };
            if (aliases.has(alias.toLowerCase())) return { ok: false, message: `模型别名重复：${alias}` };
            aliases.add(alias.toLowerCase());
        }
        if (!row.tags.every(id => ids.has(id))) return { ok: false, message: `模型 ${ref} 引用了不存在的标签` };
        value.modelPool.push({ provider, model, enabled: row.enabled, ...(alias && { alias }), tags: [...new Set<string>(row.tags)] });
    }
    return { ok: true, value };
}

export function readPoolSettings(): PoolSettings {
    const parsed = parsePoolSettings(getSubagentContext().config.get() ?? {});
    return parsed.ok ? parsed.value : empty();
}

export function modelRefs(groups: ModelGroupOption[]): Set<string> {
    return new Set(groups.flatMap(group => group.models.map(m => `${group.provider}/${m.id}`)));
}

export async function getAvailablePool(settings = readPoolSettings()): Promise<PoolEntry[]> {
    const enabled = settings.modelPool.filter(row => row.enabled);
    if (!enabled.length) return [];
    const allowed = modelRefs(await listAuthorizedModelGroups(getSubagentContext().models, { type: "chat" }));
    return enabled.filter(row => allowed.has(`${row.provider}/${row.model}`));
}

export function resolvePoolModel(ref: unknown, pool: readonly PoolEntry[]): ModelSelectionResult {
    const raw = typeof ref === "string" ? ref.trim() : "";
    // # completion inserts `model:provider/model` into the user's message; accept that reference verbatim too,
    // but only as a full reference and after an exact alias match, so a name never falls back to another alias.
    const stripped = raw.startsWith("model:") ? raw.slice(6).trim() : "";
    for (const text of stripped && parseModelRef(stripped) ? [raw, stripped] : [raw]) {
        const parsed = parseModelRef(text);
        const match = text && pool.find(row => row.enabled && (parsed
            ? row.provider === parsed.provider && row.model === parsed.model
            : row.alias?.toLowerCase() === text.toLowerCase()));
        if (match) return { ok: true, provider: match.provider, model: match.model };
    }
    const options = pool.filter(row => row.enabled).map(row => `${row.provider}/${row.model}${row.alias ? `（别名：${row.alias}）` : ""}`).join(", ");
    return { ok: false, message: `指定模型无效、未启用或未获授权，本次未创建子代理。未经用户同意不得换模或改用继承。当前可用：${options || "无"}` };
}

export function formatModelCatalog(settings: PoolSettings, pool: readonly PoolEntry[]): string {
    if (!pool.length) return "";
    const tags = [
        ...builtinTags.map(tag => ({ ...tag, description: settings.tagDescriptionOverrides[tag.id] || tag.description })),
        ...settings.customTags,
    ];
    const referenced = new Set(pool.flatMap(row => row.tags));
    const labels = new Map(tags.map(tag => [tag.id, tag.name]));
    const { autoSelectModel } = settings;
    const lines = [
        "## 动态子代理可用模型（仅新建时的 agent.model）",
        "优先按用户点名选择。model:提供商/模型 中的完整引用须原样传入（去掉 model: 前缀），别名按创建时绑定解析。跨提供商重名或与预设角色重名且意图不清时先澄清。",
        autoSelectModel ? "未点名时可参考任务标签自主选模。标签仅作建议，不合适时省略 model 以继承主会话。"
            : "已关闭自动选择。仅用户明确点名时传 model，否则省略并继承主会话。",
    ];
    for (const row of pool) {
        const tasks = row.tags.map(id => labels.get(id)).filter(Boolean).join("、") || "通用";
        lines.push(`- ${row.provider}/${row.model}${row.alias ? `（别名：${row.alias}）` : ""}${autoSelectModel ? `：${tasks}` : ""}`);
    }
    if (autoSelectModel) {
        for (const tag of tags) {
            if (referenced.has(tag.id) && tag.description) lines.push(`${tag.name}：${tag.description.replace(/\s+/g, " ")}`);
        }
    }
    return lines.join("\n");
}
