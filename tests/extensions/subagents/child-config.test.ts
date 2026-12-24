/**
 * child-config（子代理运行配置读写）集成测试：真实 Harness + MemoryStorage +
 * faux provider（resume.test.ts 同构夹具）。
 *
 * 断言面：
 * - 读：存储的模型/档位 + 按当前模型算出的可选档位（模型不在注册表回落标准五档）；
 * - 写：一次 configure 提交；只换模型不调档位；返回写后的读结果；
 * - 校验：请求体形状 400；模型不存在 404；档位不支持 400——失败时存储不变；
 * - 归属：非正整数/超安全整数 id / 无 profile 的会话 / 跨主会话 → 404（读写同门）；
 * - 生效边界：写入从「下一次模型请求」起生效（空闲线 + 工具轮运行中线）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock } = vi.hoisted(() => ({ getAgentMock: vi.fn() }));
const { bridgeHolder } = vi.hoisted(() => ({ bridgeHolder: { bridge: undefined as unknown } }));
const { withSessionDocsMock } = vi.hoisted(() => ({ withSessionDocsMock: vi.fn() }));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
    configure,
    createRegistry,
    defineExtension,
    defineTool,
    Harness,
    MemoryStorage,
    AgentDoc,
    type ConversationId,
} from "@earendil-works/pi-durable";

const state = vi.hoisted(() => ({ dataRoot: "" }));

function pinResourceLayer(): void {}

function installSubagentCtx() {
    setSubagentContext({
        id: "subagents",
        log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
        paths: {
            get rootDir() { return state.dataRoot; },
            get dataDir() { return join(state.dataRoot, "extension-data", "subagents"); },
            agentDir: (agentId: string) => join(state.dataRoot, "agents", agentId),
            agentWorkspaceDir: (agentId: string) => join(state.dataRoot, "agents", agentId, "ws"),
            resolveWorkspaceDir: (agentId: string, cfg?: { workspaceDir?: string }) =>
                cfg?.workspaceDir || join(state.dataRoot, "agents", agentId, "ws"),
        },
        agents: { renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`, get: getAgentMock, has: () => true, load: (id: string) => ({ id, name: id }), getSkills: async () => [], getExtensionCatalogGlobal: () => [] },
        models: {
            ensureBuilt: async () => (bridgeHolder.bridge as { build: () => Promise<void> } | undefined)?.build(),
            getModel: (p: string, m: string) => (bridgeHolder.bridge as { models?: { getModel: (p: string, m: string) => unknown } } | undefined)?.models?.getModel(p, m),
            thinkingLevels: (model: { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined) => {
                if (!model) return ["off", "minimal", "low", "medium", "high"];
                if (!model.reasoning) return ["off"];
                const levels = ["off", "minimal", "low", "medium", "high"];
                return levels.filter((l) => model.thinkingLevelMap?.[l] !== null);
            },
            renderModelSection: (model: { provider: string; modelId: string }) =>
                `## 模型\n当前模型: ${model.provider}/${model.modelId}`,
            resolveEffectiveThinkingLevel: (
                model: { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined,
                requested?: string,
            ) => {
                const levels = !model
                    ? ["off", "minimal", "low", "medium", "high"]
                    : !model.reasoning
                        ? ["off"]
                        : ["off", "minimal", "low", "medium", "high"].filter((l) => model.thinkingLevelMap?.[l] !== null);
                const lvl = requested ?? "off";
                return levels.includes(lvl) ? lvl : levels[0]!;
            },
        },
        sessions: {
            withSessionDocs: withSessionDocsMock,
            readMeta: () => undefined,
            readAgentId: async () => "coder",
            resolveSessionScopeId: async (_a: unknown, id: unknown) => id,
        },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        host: { contracts: { getNoSubsessionExtensionIds: () => ["subagents"] } },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
}
installSubagentCtx();
beforeEach(() => installSubagentCtx());

import { readChildConfig, writeChildConfig, getSubagentConfig, putSubagentConfig } from "@/extensions/subagents/child-config.js";
import { SubagentProfile } from "@/extensions/subagents/subagent-docs.js";

const CTX: Context = BACKGROUND_CONTEXT;
/** 归属校验用的父会话 id（profile.parentSessionId 直写，不经 encodeSessionId） */
const PARENT = "coder-1";

interface Fixture {
    faux: ReturnType<typeof fauxProvider>;
    harness: InstanceType<typeof Harness>;
    close: () => Promise<void>;
}

async function openHarness(
    responses: FauxResponseStep[],
    extraExtensions: ReturnType<typeof defineExtension>[] = [],
): Promise<Fixture> {
    const models = createModels();
    // faux-1 声明 reasoning：faux 缺省 false，而本文件的核心断言（thinkingLevels
    // 按模型计算）需要 reasoning 模型路径（非 reasoning 只有 off，测不到档位面）
    const faux = fauxProvider({
        models: [
            { id: "faux-1", reasoning: true },
            { id: "faux-2" },
            { id: "faux-no-off", reasoning: true, thinkingLevelMap: { off: null, minimal: null } },
        ],
    });
    models.setProvider(faux.provider);
    // pi-ai 1.10.0 fauxProvider 构造模型对象时只拷贝固定字段，会丢弃 thinkingLevelMap；
    // 本文件要测「off:null 禁 off 模型」的夹紧路径，必须在模型对象上显式补回
    const noOff = faux.models.find((m) => m.id === "faux-no-off");
    if (!noOff) throw new Error("fixture: faux-no-off model missing");
    noOff.thinkingLevelMap = { off: null, minimal: null };
    faux.setResponses(responses);
    // 桩 modelBridge：build 即成功（不读真实 auth.json/models.json），models 即
    // 夹具实例（模型存在性判定与请求解析同源）
    bridgeHolder.bridge = { build: async () => {}, models } as unknown as typeof import("@/agent/llm/model-bridge.js").modelBridge;

    const registry = createRegistry();
    for (const ext of extraExtensions) registry.install(ext);
    // 关闭引擎层重试（resume.test.ts 同款：被测面不是重试策略）
    const harness = await Harness.open(new MemoryStorage(), {
        models, registry,
        settings: { retry: { enabled: false } },
    }, CTX);
    return {
        faux,
        harness,
        close: async () => { await harness.close(CTX); },
    };
}

/** 直接建子会话（ownerless + SubagentProfile + configure，brief 规定的夹具路径，
 *  不经 subagents 工具——本测试只测配置读写面）。 */
async function createChild(
    harness: InstanceType<typeof Harness>,
    opts?: { parentSessionId?: string; profile?: boolean; modelId?: string; thinkingLevel?: string },
): Promise<ConversationId> {
    return harness.commit(async (tx) => {
        const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
        if (opts?.profile !== false) {
            const profile = await tx.doc(SubagentProfile, conv.id);
            profile.parentSessionId = opts?.parentSessionId ?? PARENT;
            profile.parentAgentId = "coder";
            profile.subagentId = "researcher";
            profile.name = "Researcher";
            profile.slot = `child-config:${String(conv.id)}`;
            profile.systemPrompt = "";
            profile.skills = { type: "none" };
        }
        await configure(tx, conv.id, {
            model: { provider: "faux", modelId: opts?.modelId ?? "faux-1" },
            thinkingLevel: opts?.thinkingLevel ?? "low",
        });
        return conv.id;
    }, CTX);
}

/** 子会话 assistant 消息全量（entries 顺序不保证时间正序——断言一律按文本/工具名定位）。 */
async function childAssistants(harness: InstanceType<typeof Harness>, childId: ConversationId): Promise<any[]> {
    const conv = (await harness.conversation(childId, CTX))!;
    const page = await conv.entries({}, 50, undefined, CTX);
    return page.items.flatMap((e) => e.model ?? []).filter((m: any) => m.role === "assistant");
}

/** assistant 消息的 text 块拼接（按文本定位断言用）。 */
function textOf(message: any): string {
    return ((message.content ?? []) as Array<{ type: string; text?: string }>)
        .filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
}

describe("child-config：子代理运行配置读写", () => {
    let dataRoot = "";

    beforeEach(() => {
        getAgentMock.mockReturnValue(undefined);
        dataRoot = mkdtempSync(join(tmpdir(), "seedagent-child-config-"));
        state.dataRoot = dataRoot;
        pinResourceLayer();
    });

    afterEach(async () => {
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-child-config-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("读：返回存储的模型/档位与按模型算出的可选档位", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            expect(await readChildConfig(fixture.harness, PARENT, String(childId))).toEqual({ ok: true, config: {
                provider: "faux", model: "faux-1", thinkingLevel: "low",
                thinkingLevels: ["off", "minimal", "low", "medium", "high"],
            } });
        } finally {
            await fixture.close();
        }
    });

    it("写模型：pi.agent 更新，存储档位不动，读视图收敛到新模型合法档位", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { provider: "faux", model: "faux-2" });
            // 读视图与主会话一致：非 reasoning 模型只支持 off，不回显 levels 之外的 "low"
            expect(r).toMatchObject({ ok: true, config: { model: "faux-2", thinkingLevel: "off", thinkingLevels: ["off"] } });
            // 存储侧档位不动（只换模型不改写 pi.agent.thinkingLevel）
            const snap = await fixture.harness.snapshot(AgentDoc, childId, CTX);
            expect(snap?.model?.modelId).toBe("faux-2");
            expect(snap?.thinkingLevel).toBe("low");
        } finally {
            await fixture.close();
        }
    });

    it("读视图夹紧：禁 off 模型（off:null，如 gpt-6.3-astra）存量 off 档位收敛到首个合法档位", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness, { modelId: "faux-no-off", thinkingLevel: "off" });
            expect(await readChildConfig(fixture.harness, PARENT, String(childId))).toEqual({
                ok: true,
                config: {
                    provider: "faux",
                    model: "faux-no-off",
                    thinkingLevel: "low",
                    thinkingLevels: ["low", "medium", "high"],
                },
            });
        } finally {
            await fixture.close();
        }
    });

    it("写档位：pi.agent.thinkingLevel 更新", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { thinkingLevel: "high" });
            expect(r).toMatchObject({ ok: true, config: { model: "faux-1", thinkingLevel: "high" } });
            expect((await fixture.harness.snapshot(AgentDoc, childId, CTX))?.thinkingLevel).toBe("high");
        } finally {
            await fixture.close();
        }
    });

    it("模型不存在 → 404，配置不变", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { provider: "faux", model: "nope" });
            expect(r).toMatchObject({ ok: false, status: 404 });
            expect((await fixture.harness.snapshot(AgentDoc, childId, CTX))?.model?.modelId).toBe("faux-1");
        } finally {
            await fixture.close();
        }
    });

    it("档位不支持 → 400，配置不变", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { thinkingLevel: "xhigh" });
            expect(r).toMatchObject({ ok: false, status: 400 });
            expect((await fixture.harness.snapshot(AgentDoc, childId, CTX))?.thinkingLevel).toBe("low");
        } finally {
            await fixture.close();
        }
    });

    it("非法请求体 → 400", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            for (const body of [{}, { provider: "faux" }, { model: "faux-2" }, null, [], "x",
                { thinkingLevel: 3 }, { provider: "", model: "" }, { systemPrompt: "x" }]) {
                expect(await writeChildConfig(fixture.harness, PARENT, String(childId), body))
                    .toMatchObject({ ok: false, status: 400 });
            }
        } finally {
            await fixture.close();
        }
    });

    it("归属校验 → 404", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness);
            const stranger = await createChild(fixture.harness, { parentSessionId: "coder-999" });
            const plain = await createChild(fixture.harness, { profile: false });
            for (const badSub of ["abc", "0", String(plain), String(stranger)]) {
                expect(await readChildConfig(fixture.harness, PARENT, badSub)).toMatchObject({ ok: false, status: 404 });
                expect(await writeChildConfig(fixture.harness, PARENT, badSub, { thinkingLevel: "high" }))
                    .toMatchObject({ ok: false, status: 404 });
            }
            // 跨主会话：用别人的 parentSessionId 读真子会话同样 404
            expect(await readChildConfig(fixture.harness, "coder-999", String(childId)))
                .toMatchObject({ ok: false, status: 404 });
        } finally {
            await fixture.close();
        }
    });

    it("超大 subId（超安全整数范围）→ 404 而非 500", async () => {
        const fixture = await openHarness([]);
        try {
            // Number.isInteger 放过 1e20 级数字，放行后引擎 snapshot 按该数取
            // ConversationId 键会抛 TypeError → 500 泄露内部文案；isSafeInteger
            // 在 resolveChild 入口拦下，与普通非法 id 同走 404（读写同门）
            for (const badSub of ["1e21", String(Number.MAX_SAFE_INTEGER + 1), "100000000000000000001"]) {
                expect(await readChildConfig(fixture.harness, PARENT, badSub)).toMatchObject({ ok: false, status: 404 });
                expect(await writeChildConfig(fixture.harness, PARENT, badSub, { thinkingLevel: "high" }))
                    .toMatchObject({ ok: false, status: 404 });
            }
        } finally {
            await fixture.close();
        }
    });

    it("非 reasoning 模型（faux-2）：可选档位仅 off，写入非 off 档 → 400（pi-ai 门控）", async () => {
        const fixture = await openHarness([]);
        try {
            // faux-2 未声明 reasoning（faux 缺省 false）——1.6.0 换 pi-ai
            // getSupportedThinkingLevels 后非 reasoning 模型档位面只剩 off
            const childId = await createChild(fixture.harness, { modelId: "faux-2" });
            const read = await readChildConfig(fixture.harness, PARENT, String(childId));
            expect(read).toMatchObject({ ok: true, config: {
                provider: "faux", model: "faux-2",
                thinkingLevels: ["off"],
            } });
            // 写入面拒绝注定被 SDK clamp 的档位（拒绝而非静默 clamp 是既有设计意图）
            const write = await writeChildConfig(fixture.harness, PARENT, String(childId), { thinkingLevel: "high" });
            expect(write).toMatchObject({ ok: false, status: 400 });
            // off 始终可用
            const off = await writeChildConfig(fixture.harness, PARENT, String(childId), { thinkingLevel: "off" });
            expect(off).toMatchObject({ ok: true, config: { thinkingLevel: "off" } });
        } finally {
            await fixture.close();
        }
    });

    it("当前模型不在注册表：thinkingLevels 回落标准五档，仍可改档位", async () => {
        const fixture = await openHarness([]);
        try {
            const childId = await createChild(fixture.harness, { modelId: "gone" });
            const read = await readChildConfig(fixture.harness, PARENT, String(childId));
            expect(read).toMatchObject({ ok: true, config: {
                provider: "faux", model: "gone",
                thinkingLevels: ["off", "minimal", "low", "medium", "high"],
            } });
            const write = await writeChildConfig(fixture.harness, PARENT, String(childId), { thinkingLevel: "medium" });
            expect(write).toMatchObject({ ok: true, config: { model: "gone", thinkingLevel: "medium" } });
        } finally {
            await fixture.close();
        }
    });

    it("空闲写入：下一条消息的请求用新模型", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxText("第一轮")]),
            fauxAssistantMessage([fauxText("第二轮")]),
        ]);
        try {
            const childId = await createChild(fixture.harness);
            const conv = (await fixture.harness.conversation(childId, CTX))!;
            const first = await conv.submit({ type: "input", content: "第一问" }, CTX);
            expect((await first.wait(CTX)).status).toBe("done");

            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { provider: "faux", model: "faux-2" });
            expect(r).toMatchObject({ ok: true, config: { model: "faux-2" } });

            const second = await conv.submit({ type: "input", content: "第二问" }, CTX);
            expect((await second.wait(CTX)).status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            const assistants = await childAssistants(fixture.harness, childId);
            expect(assistants.find((m) => textOf(m).includes("第一轮"))?.model).toBe("faux-1");
            expect(assistants.find((m) => textOf(m).includes("第二轮"))?.model).toBe("faux-2");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("运行中写入：工具轮结束后的下一次请求用新模型", async () => {
        // 阻塞工具 gate：execute 通知已进入 → 等放行 promise。写入发生在工具阻塞
        // 期（子会话 run 进行中），断言同一 run 的下一次模型请求已用新模型。
        let release!: () => void;
        const released = new Promise<void>((resolve) => { release = resolve; });
        let notifyEntered!: () => void;
        const entered = new Promise<void>((resolve) => { notifyEntered = resolve; });
        const gateExt = defineExtension({
            name: "child-config-gate",
            tools: [defineTool({
                name: "gate",
                description: "test fixture: blocks until released",
                parameters: { type: "object", properties: {} },
                execute: async () => {
                    notifyEntered();
                    await released;
                    return { output: [{ type: "text", text: "gated" }] };
                },
            })],
        });
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("gate", {}, { id: "call-gate-1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("done")]),
        ], [gateExt]);
        try {
            const childId = await createChild(fixture.harness);
            const conv = (await fixture.harness.conversation(childId, CTX))!;
            const submission = await conv.submit({ type: "input", content: "跑起来" }, CTX); // 不 wait
            await entered; // gate 已进入（首个模型请求已用旧模型完成，工具轮阻塞中）
            const r = await writeChildConfig(fixture.harness, PARENT, String(childId), { provider: "faux", model: "faux-2" });
            expect(r).toMatchObject({ ok: true, config: { model: "faux-2" } });
            release();
            expect((await submission.wait(CTX)).status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            const assistants = await childAssistants(fixture.harness, childId);
            const gateCall = assistants.find((m) =>
                ((m.content ?? []) as Array<{ type: string; name?: string }>).some((c) => c.type === "toolCall" && c.name === "gate"));
            expect(gateCall?.model).toBe("faux-1");
            expect(assistants.find((m) => textOf(m).includes("done"))?.model).toBe("faux-2");
        } finally {
            release(); // 防挂：断言失败路径也放行，让 close 能结算
            await fixture.close();
        }
    }, 30_000);

    it("切换模型时同步更新已有 pi.agent.instructions 中的 ## 模型 段（无 instructions 时不凭空写入）", async () => {
        const fixture = await openHarness([]);
        try {
            const childWithModelSection = await createChild(fixture.harness);
            await fixture.harness.commit((tx) => configure(tx, childWithModelSection, {
                instructions: "你是研究员。\n\n## 运行时\n会话: coder-1\n\n## 模型\n当前模型: faux/faux-1",
            }), CTX);
            const r1 = await writeChildConfig(fixture.harness, PARENT, String(childWithModelSection), {
                provider: "faux",
                model: "faux-2",
            });
            expect(r1).toMatchObject({ ok: true, config: { provider: "faux", model: "faux-2" } });
            const agentAfterReplace = await fixture.harness.snapshot(AgentDoc, childWithModelSection, CTX);
            expect(agentAfterReplace?.instructions).toBe(
                "你是研究员。\n\n## 运行时\n会话: coder-1\n\n## 模型\n当前模型: faux/faux-2",
            );

            // 原 instructions 不含 ## 模型 段时补齐
            const childLegacy = await createChild(fixture.harness);
            await fixture.harness.commit((tx) => configure(tx, childLegacy, {
                instructions: "旧子代理提示词",
            }), CTX);
            await writeChildConfig(fixture.harness, PARENT, String(childLegacy), {
                provider: "faux",
                model: "faux-2",
            });
            const agentAfterAppend = await fixture.harness.snapshot(AgentDoc, childLegacy, CTX);
            expect(agentAfterAppend?.instructions).toBe("旧子代理提示词\n\n## 模型\n当前模型: faux/faux-2");

            // 原 instructions 为 undefined 时不凭空写入
            const childEmpty = await createChild(fixture.harness);
            await writeChildConfig(fixture.harness, PARENT, String(childEmpty), {
                provider: "faux",
                model: "faux-2",
            });
            const agentEmpty = await fixture.harness.snapshot(AgentDoc, childEmpty, CTX);
            expect(agentEmpty?.instructions).toBeUndefined();
        } finally {
            await fixture.close();
        }
    });
});

describe("get/putSubagentConfig：agent 已删的 404 折叠（防路径泄露）", () => {
    it("withSessionDocs 抛「Agent config not found: <绝对路径>」→ 统一 404 同文案，路径不出现在响应", async () => {
        withSessionDocsMock.mockRejectedValueOnce(new Error("Agent config not found: /root/.seedagent/agents/ghost/config.yaml"));
        await expect(getSubagentConfig("main-1", "sub-1")).resolves.toEqual({
            ok: false, status: 404, error: "会话不存在或已删除。",
        });
        withSessionDocsMock.mockRejectedValueOnce(new Error("Agent config not found: /root/.seedagent/agents/ghost/config.yaml"));
        await expect(putSubagentConfig("main-1", "sub-1", {})).resolves.toEqual({
            ok: false, status: 404, error: "会话不存在或已删除。",
        });
    });

    it("前缀同源才算折叠面：「Agent config not found: xx」以外的错误原样上抛（不吞真实故障）", async () => {
        withSessionDocsMock.mockRejectedValueOnce(new Error("Conversation not exist: main-1"));
        await expect(getSubagentConfig("main-1", "sub-1")).rejects.toThrow("Conversation not exist");
        withSessionDocsMock.mockRejectedValueOnce(new Error("磁盘 I/O 错误"));
        await expect(putSubagentConfig("main-1", "sub-1", {})).rejects.toThrow("磁盘 I/O 错误");
    });

    it("withSessionDocs 返 undefined（会话 id 解码失败/已删）→ 同 404", async () => {
        withSessionDocsMock.mockResolvedValueOnce(undefined);
        await expect(getSubagentConfig("bad-session", "sub-1")).resolves.toMatchObject({
            ok: false, status: 404,
        });
    });
});
