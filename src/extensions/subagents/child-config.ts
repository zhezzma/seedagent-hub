/**
 * child-config：子代理运行配置（模型/思考档）的主人读写面——任意已存在子代理
 * 会话 pi.agent 文档的模型/思考档唯一主人写入口（LLM 工具面不设配置字段，
 * 见设计文档反目标；主会话 /model 不联动子会话）。
 *
 * 生效边界：改动从子代理「下一次模型请求」起生效——引擎每个 generation 的
 * prepare 现读 pi.agent（工具轮结束/重试都回 prepare），正在进行的那次请求
 * 不受影响。不检查 busy：运行中改正是本功能的用途。
 *
 * 结构（归属校验/校验文案对位既有实现）：
 * - readChildConfig/writeChildConfig：核心函数，harness 由调用方传入（测试直
 *   接传真实 Harness；HTTP 面经 sessionOps.withSessionDocs 取得，与后台 stop
 *   路由同一条通道，background.ts stopBackgroundAgent 同模式）。
 * - getSubagentConfig/putSubagentConfig：HTTP 适配器（withSessionDocs 包装 +
 *   会话不存在 404 兜底）。
 *
 * 校验语义对位主会话 /model、/thinking（session-settings.ts applySessionModel/
 * applySessionThinkingLevel）：模型注册表构建失败 500、模型不存在 404、档位不
 * 支持 400，文案同源；只换模型不调整档位（不支持的档位由 provider 层 clamp）。
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { configure, AgentDoc, type ConversationId, type Session } from "@earendil-works/pi-durable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getSubagentContext, isAgentConfigNotFoundError } from "./ctx.js";
import { SubagentProfile } from "./subagent-docs.js";

/** 上下文一律 BACKGROUND_CONTEXT（工具/路由外的主人文档访问，background.ts 同约定）。 */
const CTX: Context = BACKGROUND_CONTEXT;

/** 子代理运行配置读视图（HTTP payload 同形状）。 */
export interface ChildConfigView {
    /** pi.agent.model.provider（未设置时缺省）。 */
    provider?: string;
    /** pi.agent.model.modelId（未设置时缺省）。 */
    model?: string;
    /** 存储的思考档；缺省按引擎 resolveAgent 语义取 "off"。 */
    thinkingLevel: string;
    /** 按当前模型算出的可选档位（模型不在注册表回落标准五档）。 */
    thinkingLevels: string[];
}

/** 读写共用结果形状：ok:false 携带 HTTP 状态码与面向主人的错误文案。 */
export type ChildConfigResult =
    | { ok: true; config: ChildConfigView }
    | { ok: false; status: 400 | 404 | 500; error: string };

/** ── 归属解析（读写同门）────────────────────────────────────────────────── */

/** subId → 子会话归属判定：安全正整数 + SubagentProfile 存在、subagentId 非空、
 *  parentSessionId 匹配，否则 404（跨主会话一律拒绝，resume 隔离同理）。
 *  用 isSafeInteger 而非 isInteger：1e20 级数字虽是 integer 但超安全整数范围，
 *  放行会引擎 snapshot 按 ConversationId 取键抛 TypeError → 500 泄露内部文案。
 *  读 profile 用 snapshot 不用 tx.doc——后者对不存在文档会建空草稿。 */
async function resolveChild(
    harness: Pick<Session, "snapshot">,
    parentSessionId: string,
    subId: string,
): Promise<{ ok: true; id: ConversationId } | { ok: false; status: 404; error: string }> {
    const id = Number(subId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return { ok: false, status: 404, error: "子代理不存在或不属于该会话。" };
    }
    const profile = await harness.snapshot(SubagentProfile, id as ConversationId, CTX);
    if (!profile || !profile.subagentId || profile.parentSessionId !== parentSessionId) {
        return { ok: false, status: 404, error: "子代理不存在或不属于该会话。" };
    }
    return { ok: true, id: id as ConversationId };
}

/** ── 请求体解析（内部纯函数）────────────────────────────────────────────── */

/** 通过解析的配置变更（provider/model 恒成对）。 */
type ChildConfigChange = { provider?: string; model?: string; thinkingLevel?: string };

/** 请求体形状校验：非数组对象；只允许 provider/model/thinkingLevel 三键（其余键
 *  拒绝——宁拒不吞，回显 ≠ 存储比报错更糟）；provider/model 成对且均为非空
 *  字符串；thinkingLevel 非空字符串；至少给一组。 */
function parseConfigBody(body: unknown): { ok: true; change: ChildConfigChange } | { ok: false; error: string } {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        return { ok: false, error: "请求体必须是 JSON 对象。" };
    }
    const record = body as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (key !== "provider" && key !== "model" && key !== "thinkingLevel") {
            return { ok: false, error: `不支持的配置字段：${key}` };
        }
    }
    const change: ChildConfigChange = {};
    if (record.provider !== undefined || record.model !== undefined) {
        // provider 与 model 必须成对出现（只给一个无法定位模型）
        if (typeof record.provider !== "string" || record.provider === ""
            || typeof record.model !== "string" || record.model === "") {
            return { ok: false, error: "provider 与 model 必须成对提供，均为非空字符串。" };
        }
        change.provider = record.provider;
        change.model = record.model;
    }
    if (record.thinkingLevel !== undefined) {
        if (typeof record.thinkingLevel !== "string" || record.thinkingLevel === "") {
            return { ok: false, error: "thinkingLevel 必须是非空字符串。" };
        }
        change.thinkingLevel = record.thinkingLevel;
    }
    if (change.provider === undefined && change.thinkingLevel === undefined) {
        return { ok: false, error: "至少提供 provider/model 或 thinkingLevel 之一。" };
    }
    return { ok: true, change };
}

/** ── 模型注册表与档位（读/写共用）────────────────────────────────────────── */

/** 注册表就绪：读和写都要先 build（算可选档位要用当前模型）。失败 → 500，
 *  文案同 applySessionModel。 */
async function buildModelRegistry(): Promise<{ ok: true } | { ok: false; status: 500; error: string }> {
    try {
        await getSubagentContext().models.ensureBuilt();
        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            status: 500,
            error: `模型注册表不可用: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

/** 将 instructions 中的 `## 模型` 段同步到新模型（无 instructions 时返回 undefined，不凭空写入）。 */
function syncInstructionsModelSection(
    instructions: string | undefined,
    model: { provider: string; modelId: string },
): string | undefined {
    if (!instructions) return undefined;
    const nextSection = getSubagentContext().models.renderModelSection(model);
    if (!nextSection) return undefined;
    // 锚定末尾：buildSubagentInstructions 恒将模型段置于最末；不锚定则正文里的
    // 字面示例（如「## 模型\n当前模型: ...」）会被误替换且真段残留（audit P1-7）
    const modelSectionRe = /(^|\n\n)## 模型\n当前模型: [^\n]*$/;
    if (modelSectionRe.test(instructions)) {
        return instructions.replace(modelSectionRe, (_match, prefix: string) => `${prefix}${nextSection}`);
    }
    return `${instructions}\n\n${nextSection}`;
}

/** pi.agent → ChildConfigView。与主会话读视图一致，通过 resolveEffectiveThinkingLevel 收敛到合法档位，避免对禁 off 模型（如 gpt-6.3-astra）或非 reasoning 模型回显非法档位。 */
async function readConfigView(
    harness: Pick<Session, "snapshot">,
    childId: ConversationId,
): Promise<ChildConfigView> {
    const ctx = getSubagentContext();
    const agent = await harness.snapshot(AgentDoc, childId, CTX);
    const ref = agent?.model;
    const model = ref ? ctx.models.getModel(ref.provider, ref.modelId) : undefined;
    const thinkingLevels = ctx.models.thinkingLevels(model as never);
    return {
        ...(ref ? { provider: ref.provider, model: ref.modelId } : {}),
        thinkingLevel: ctx.models.resolveEffectiveThinkingLevel(model as never, agent?.thinkingLevel),
        thinkingLevels,
    };
}

/** ── 核心读写（harness 由调用方传入）────────────────────────────────────── */

/** 读一个子代理会话的运行配置。 */
export async function readChildConfig(
    harness: Pick<Session, "snapshot">,
    parentSessionId: string,
    subId: string,
): Promise<ChildConfigResult> {
    const child = await resolveChild(harness, parentSessionId, subId);
    if (!child.ok) return child;
    const registry = await buildModelRegistry();
    if (!registry.ok) return registry;
    return { ok: true, config: await readConfigView(harness, child.id) };
}

/** 写一个子代理会话的模型/思考档：一次 configure 提交，返回写后的读结果。
 *  只换模型时不调整档位（主会话 /model 同语义）；不支持清空模型（子代理没有
 *  模型就跑不了）。 */
export async function writeChildConfig(
    harness: Pick<Session, "snapshot" | "commit">,
    parentSessionId: string,
    subId: string,
    body: unknown,
): Promise<ChildConfigResult> {
    const parsed = parseConfigBody(body);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error };
    const child = await resolveChild(harness, parentSessionId, subId);
    if (!child.ok) return child;
    const registry = await buildModelRegistry();
    if (!registry.ok) return registry;

    // 成对语义由 parseConfigBody 保证：provider 存在 ⇔ model 存在（一并取出，
    // 避免分支内对兄弟属性 narrow 不生效）
    const newModel = parsed.change.provider !== undefined && parsed.change.model !== undefined
        ? { provider: parsed.change.provider, modelId: parsed.change.model }
        : undefined;
    // 写后的模型：本次给的优先；只改档位时用当前存储值（其不在注册表不算错，
    // 档位按标准五档校验——存量会话配置漂移不该挡住改档位）
    const current = await harness.snapshot(AgentDoc, child.id, CTX);
    const provider = newModel?.provider ?? current?.model?.provider;
    const modelId = newModel?.modelId ?? current?.model?.modelId;
    const ctx = getSubagentContext();
    const target = provider !== undefined && modelId !== undefined
        ? ctx.models.getModel(provider, modelId)
        : undefined;
    if (newModel !== undefined && target === undefined) {
        return { ok: false, status: 404, error: `找不到模型：${newModel.provider}/${newModel.modelId}` };
    }
    if (parsed.change.thinkingLevel !== undefined) {
        const levels = ctx.models.thinkingLevels(target as never);
        if (!levels.includes(parsed.change.thinkingLevel as ModelThinkingLevel)) {
            return { ok: false, status: 400, error: `无效的思考级别。有效值: ${levels.join(", ")}` };
        }
    }

    // 子代理剥离了 seed-resources，模型自识段落在 pi.agent.instructions：
    // 切换模型时若已有 instructions，同步更新/补齐 `## 模型` 段，避免残留旧模型名
    const nextInstructions = newModel !== undefined ? syncInstructionsModelSection(current?.instructions, newModel) : undefined;
    await harness.commit((tx) => configure(tx, child.id, {
        ...(newModel !== undefined ? { model: newModel } : {}),
        ...(nextInstructions !== undefined ? { instructions: nextInstructions } : {}),
        ...(parsed.change.thinkingLevel !== undefined
            ? { thinkingLevel: parsed.change.thinkingLevel as ModelThinkingLevel }
            : {}),
    }), CTX);
    return readChildConfig(harness, parentSessionId, subId);
}

/** ── HTTP 适配器（server-routes.ts 消费）─────────────────────────────────── */

/** GET /sessions/:sessionId/subagents/:subId/config 的后端：withSessionDocs
 *  取得 harness（agent 激活锁内），会话 id 解码失败（undefined）统一 404
 *  「会话不存在或已删除」（stopBackgroundAgent 同文案口径）。
 *  agent 本体已删（目录/config 不在）时 enginePool.ensure 内 agentConfigLoader
 *  会抛「Agent config not found: <绝对路径>」——原样透 500 会泄露服务端路径，
 *  语义上也是「会话不存在」，统一折回 404 同文案。 */
export async function getSubagentConfig(sessionId: string, subId: string): Promise<ChildConfigResult> {
    let result: ChildConfigResult | undefined;
    try {
        result = await getSubagentContext().sessions.withSessionDocs(sessionId, (harness) =>
            readChildConfig(harness, sessionId, subId));
    } catch (err) {
        if (isAgentConfigNotFoundError(err)) {
            return { ok: false, status: 404, error: "会话不存在或已删除。" };
        }
        throw err;
    }
    if (result === undefined) return { ok: false, status: 404, error: "会话不存在或已删除。" };
    return result;
}

/** PUT /sessions/:sessionId/subagents/:subId/config 的后端（同形：含 agent
 *  已删的 404 折叠，见 getSubagentConfig 注）。 */
export async function putSubagentConfig(sessionId: string, subId: string, body: unknown): Promise<ChildConfigResult> {
    let result: ChildConfigResult | undefined;
    try {
        result = await getSubagentContext().sessions.withSessionDocs(sessionId, (harness) =>
            writeChildConfig(harness, sessionId, subId, body));
    } catch (err) {
        if (isAgentConfigNotFoundError(err)) {
            return { ok: false, status: 404, error: "会话不存在或已删除。" };
        }
        throw err;
    }
    if (result === undefined) return { ok: false, status: 404, error: "会话不存在或已删除。" };
    return result;
}
