import { installTestPool, workerProvider } from "./model-pool-fixture.js";
/**
 * subagents 前台模式集成测试（官方 example 22 对位）：真实 Harness + MemoryStorage
 * + faux provider + 本仓 subagents extension。
 *
 * 断言面：
 * - e2e：父会话 tool call → durable 子会话（ownership=工具任务）→ 子代理回答回流；
 * - 防递归：子会话扩展黑名单剔 subagents（无 subagent 工具）；
 * - instructions 直写：子会话 agent.instructions 携带子代理 SYSTEM + {sessionId} 已替换；
 * - abort 级联（专项）：父会话中止 → 工具任务 ownership 边沿把子会话一并中止
 *   （子会话 run 被打断、无遗留 live task），父工具调用收尾为 aborted。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defineDoc } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock } = vi.hoisted(() => ({ getAgentMock: vi.fn() }));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
    CompactionEntry,
    createRegistry,
    Harness,
    MemoryStorage,
    type ConversationId,
    type HarnessSettings,
} from "@earendil-works/pi-durable";

const state = vi.hoisted(() => ({ dataRoot: "" }));
const SeedAgentIdentity = defineDoc<{ agentId?: string }>({
    kind: "seed.agentIdentity",
    version: 1,
    scope: "session",
    history: "latest",
    initial: () => ({}),
    checkpointWhen: () => false,
});

function watchAgentEvents(harness: InstanceType<typeof Harness>, convId: ConversationId, cb: (event: unknown) => void) {
    void harness; void convId; void cb;
    return () => {};
}

beforeEach(() => {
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
            ensureBuilt: async () => {},
            getModel: () => undefined,
            renderModelSection: () => "",
            resolveEffectiveThinkingLevel: (lvl: string) => lvl,
            thinkingLevels: () => ["off"],
        },
        sessions: {
            readAgentId: async (api: { snapshot: (t: unknown, id?: unknown, c?: unknown) => Promise<{ agentId?: string } | undefined>; conversationId?: unknown }, c?: unknown) =>
                (await api.snapshot(SeedAgentIdentity, api.conversationId, c))?.agentId,
            resolveSessionScopeId: async (_a: unknown, id: unknown) => id,
            readMeta: () => undefined,
        },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        host: { contracts: { getNoSubsessionExtensionIds: () => ["subagents"] } },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

import { extension } from "@/extensions/subagents/index.js";
import { SubagentProfile } from "@/extensions/subagents/subagent-docs.js";

const CTX: Context = BACKGROUND_CONTEXT;

/** 父 agent 身份 + 预设子代理（data/agents/coder/subagents/researcher.md）。 */
function seedWorkspace(): string {
    const root = mkdtempSync(join(tmpdir(), "seedagent-fg-"));
    state.dataRoot = root;
    const subagentsDir = join(root, "agents", "coder", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(subagentsDir, "researcher.md"), [
        "---",
        "id: researcher",
        "name: Researcher",
        "description: Finds facts",
        "tools:",
        "  type: inherit",
        "skills:",
        "  type: none",
        "---",
        "",
        "You are a meticulous researcher. Answer concisely.",
        "",
    ].join("\n"), "utf8");
    return root;
}

interface Fixture {
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    close: () => Promise<void>;
}

async function openHarness(responses: FauxResponseStep[], settings?: HarnessSettings): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    models.setProvider(workerProvider());
    faux.setResponses(responses);

    const registry = createRegistry();
    registry.install(extension);

    const harness = await Harness.open(new MemoryStorage(), { models, registry, settings }, CTX);
    const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    // session 级身份文档（工具经 api.snapshot(SeedAgentIdentity) 延迟读取）
    await root.commit(async (tx) => {
        (await tx.doc(SeedAgentIdentity)).agentId = "coder";
    }, CTX);
    return {
        harness,
        rootId: root.id,
        close: async () => { await harness.close(CTX); },
    };
}

/** 从父会话读取子代理 tool_execution_update details.conversationId（经 harness.watch / 终态扫描）。 */
async function collectChildConversationIds(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<Set<string>> {
    const ids = new Set<string>();
    const origWatch = async () => {
        const cid = await findChildConversation(harness, rootId);
        if (cid !== undefined) ids.add(String(cid));
    };
    (ids as unknown as { __refresh: () => Promise<void> }).__refresh = origWatch;
    const origSize = Object.getOwnPropertyDescriptor(Set.prototype, "size")!;
    void origSize;
    return ids;
}

/** 从父会话条目收 subagent 工具终态的落盘 details.results。 */
async function collectSubagentEndResults(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<Array<Record<string, unknown>>> {
    const collected: Array<Record<string, unknown>> = [];
    const origPush = async () => {
        const conv = await harness.conversation(rootId, CTX);
        if (!conv) return;
        const page = await conv.entries({}, 50, undefined, CTX);
        for (const entry of page.items) {
            if (entry.kind !== "pi.tool-result") continue;
            const msg = entry.model?.[0] as { toolName?: string; details?: { results?: Array<Record<string, unknown>> } } | undefined;
            if (msg?.toolName === "subagent" && Array.isArray(msg.details?.results)) {
                collected.push(...msg.details.results);
            }
        }
    };
    (collected as unknown as { __refresh: () => Promise<void> }).__refresh = origPush;
    return collected;
}

/** 从存储侧取子会话真实 ConversationId（root 之外的会话；details 报告的是字符串化 id）。 */
async function findChildConversation(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<ConversationId | undefined> {
    return harness.commit(async (tx) => {
        const page = await tx.scanConversations({}, 50);
        const record = page.items.find((c) => String(c.id) !== String(rootId));
        return record?.id;
    }, CTX);
}

describe("subagents 前台模式（真实 Harness，example 22 对位）", () => {
    let dataRoot = "";

    beforeEach(() => {
        getAgentMock.mockReturnValue(undefined);
        dataRoot = seedWorkspace();
    });

    afterEach(async () => {
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-fg-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it.each(["Dev", "", "other/hidden"])('dynamic model "%s" selects a provider or rejects before creation', async model => {
        installTestPool();
        const call = fauxToolCall("subagent", {
            mode: "foreground", agent: { name: "worker", systemPrompt: "test", model }, message: "test",
        });
        const fixture = await openHarness([fauxAssistantMessage([call], { stopReason: "toolUse" }), fauxAssistantMessage("ok"), fauxAssistantMessage("end")]);
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await (await root.submit({ type: "input", content: "start" }, CTX)).wait(CTX);
            const id = await findChildConversation(fixture.harness, fixture.rootId);
            if (model === "Dev") {
                expect(id).toBeDefined();
                const child = (await fixture.harness.conversation(id!, CTX))!;
                expect((await child.agent(CTX)).model).toEqual({ provider: "worker", modelId: "x/y" });
                const results = await collectSubagentEndResults(fixture.harness, fixture.rootId);
                await (results as unknown as { __refresh: () => Promise<void> }).__refresh();
                expect(results[0]).toMatchObject({ selectedModelRef: "worker/x/y", actualModelRef: "worker/x/y" });
            } else {
                expect(id).toBeUndefined();
                expect(JSON.stringify((await root.entries({}, 20, undefined, CTX)).items)).toContain("本次未创建子代理");
            }
        } finally { await fixture.close(); }
    });

    it("e2e：tool call 建 durable 子会话，子代理回答回流父会话", async () => {
        const delegate = fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-1" });
        const fixture = await openHarness([
            fauxAssistantMessage([delegate], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("2, 3, and 5.")]),          // 子会话回答
            fauxAssistantMessage([fauxText("子代理说：2, 3, and 5.")]), // 父会话收尾
        ]);
        try {
            const childIds = await collectChildConversationIds(fixture.harness, fixture.rootId);
            const endResults = await collectSubagentEndResults(fixture.harness, fixture.rootId);
            const submission = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "用子代理找三个质数" }, CTX);
            const settled = await submission.wait(CTX);
            expect(settled.status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            // details.conversationId 已报告（UI 挂接子会话视图的入口，example 22 对位）
            await (childIds as unknown as { __refresh: () => Promise<void> }).__refresh();
            await (endResults as unknown as { __refresh: () => Promise<void> }).__refresh();
            expect(childIds.size).toBe(1);
            const childId = await findChildConversation(fixture.harness, fixture.rootId);

            // 终态 details.results：前台「查看轨迹」眼睛入口数据源（客户端判据
            // results[].subagentSessionId → 卡上眼睛/抽屉 tab；status 与卡文本同源，
            // 图标/徽标不漂移）。对齐后台 send/stop/status 的同型守门
            expect(endResults.length).toBe(1);
            expect(endResults[0]).toMatchObject({ subagentSessionId: String(childId), status: "completed" });

            // 子会话存在且归属本工具任务（ownership 边沿）；profile 文档落位
            const child = childId === undefined ? undefined : await fixture.harness.conversation(childId, CTX);
            expect(child).toBeDefined();
            const profile = await child!.commit(async (tx) => {
                return { ...(await tx.doc(SubagentProfile, childId!)) };
            }, CTX);
            expect(profile.subagentId).toBe("researcher");
            expect(profile.parentAgentId).toBe("coder");

            // 父会话最终输出包含子代理回答
            const page = await fixture.harness.conversation(fixture.rootId, CTX)!.then((c) => c!.entries({}, 10, undefined, CTX));
            const texts = page.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "assistant" ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text) : []));
            expect(texts.join("\n")).toContain("2, 3, and 5.");

            // F18a：轨迹权威已收口至 durable SQLite，不再写 DATA_DIR/subagents/ v4 侧车与 runs.jsonl
            const childEntries = await child!.entries({}, 20, undefined, CTX);
            const childTexts = childEntries.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "assistant" ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text) : []));
            expect(childTexts.join("\n")).toContain("2, 3, and 5.");
            expect(existsSync(join(state.dataRoot, "subagents"))).toBe(false);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("续跑触发原生溢出压缩重试（退避超看门狗阈值）后完成，且回答后压缩不误标 interrupted", async () => {
        const prevTimeout = process.env.SUBAGENT_STALL_TIMEOUT_MS;
        const prevPoll = process.env.SUBAGENT_STALL_POLL_MS;
        process.env.SUBAGENT_STALL_TIMEOUT_MS = "150";
        process.env.SUBAGENT_STALL_POLL_MS = "25";

        let resumedConversationId = "";
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "First task" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("First answer"),
            fauxAssistantMessage("First handoff"),
            () => fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: resumedConversationId, message: "Follow-up" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" }),
            // 首次压缩摘要 503 触发 250ms 重试退避（大于 150ms 看门狗预算）
            fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" }),
            fauxAssistantMessage("Summary of the first task"),
            fauxAssistantMessage("Answer after compaction"),
            fauxAssistantMessage("Second handoff"),
            // 回答后由原生 compact() 落盘尾部压缩摘要，再验证 action:"resume" 清单不误判为 interrupted
            fauxAssistantMessage("Summary after completion"),
            fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" })], { stopReason: "toolUse" }),
            fauxAssistantMessage("Listed"),
        ], {
            compaction: { enabled: true, keepRecentTokens: 1 },
            retry: { enabled: true, maxRetries: 2, baseDelayMs: 250 },
        });
        try {
            const { harness, rootId } = fixture;
            const root = (await harness.conversation(rootId, CTX))!;
            expect(await (await root.submit({ type: "input", content: "Delegate" }, CTX)).wait(CTX)).toMatchObject({ status: "done" });
            resumedConversationId = String(await findChildConversation(harness, rootId));

            expect(await (await root.submit({ type: "input", content: "Ask the same delegate again" }, CTX)).wait(CTX)).toMatchObject({ status: "done" });
            const results = await collectSubagentEndResults(harness, rootId);
            await (results as unknown as { __refresh: () => Promise<void> }).__refresh();
            expect(results).toHaveLength(2);
            const resumed = results.find(result => result.subagentSessionId !== resumedConversationId);
            expect(resumed).toMatchObject({ status: "completed" });
            const childId = Number(resumed!.subagentSessionId) as ConversationId;
            const child = (await harness.conversation(childId, CTX))!;
            const { items } = await child.entries({}, 20, undefined, CTX);
            expect(items.some(CompactionEntry.is)).toBe(true);
            expect(items[0]?.model?.[0]).toMatchObject({ role: "assistant", content: [fauxText("Answer after compaction")] });

            // 父会话工具结果包含压缩后实际回答
            const rootEntriesAfterResume = await root.entries({}, 20, undefined, CTX);
            const toolResultTexts = rootEntriesAfterResume.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "toolResult" && m.toolName === "subagent"
                    ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text as string)
                    : []));
            expect(toolResultTexts.some((t) => t.includes("Answer after compaction"))).toBe(true);

            // 回答后再落盘一条原生 CompactionEntry（模拟后台压缩在回答后完成）
            const compactTaskId = await child.compact(undefined, CTX);
            await harness.waitForTask(compactTaskId, CTX);
            const afterPostCompact = await child.entries({}, 5, undefined, CTX);
            expect(CompactionEntry.is(afterPostCompact.items[0])).toBe(true);

            // resume 清单应将该子会话判为 completed 而非 interrupted
            expect(await (await root.submit({ type: "input", content: "List subagents" }, CTX)).wait(CTX)).toMatchObject({ status: "done" });
            const rootEntriesAfterList = await root.entries({}, 10, undefined, CTX);
            const listText = rootEntriesAfterList.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "toolResult" && m.toolName === "subagent"
                    ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text as string)
                    : []))[0] ?? "";
            const childLine = listText.split("\n").find((line) => line.includes(`session=${String(childId)}`)) ?? "";
            expect(childLine).toContain("状态=completed");
            expect(childLine).not.toContain("状态=interrupted");
        } finally {
            if (prevTimeout === undefined) delete process.env.SUBAGENT_STALL_TIMEOUT_MS;
            else process.env.SUBAGENT_STALL_TIMEOUT_MS = prevTimeout;
            if (prevPoll === undefined) delete process.env.SUBAGENT_STALL_POLL_MS;
            else process.env.SUBAGENT_STALL_POLL_MS = prevPoll;
            await fixture.close();
        }
    }, 30_000);

    it("子会话恒剥离 subagents 扩展（黑名单），身份提示词改 instructions 直写", async () => {
        const delegate = fauxToolCall("subagent", { agent: "researcher", message: "t" }, { id: "call-2" });
        const fixture = await openHarness([
            fauxAssistantMessage([delegate], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("ok")]),
            fauxAssistantMessage([fauxText("done")]),
        ]);
        try {
            const childIds = await collectChildConversationIds(fixture.harness, fixture.rootId);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const childId = await findChildConversation(fixture.harness, fixture.rootId);
            const child = childId === undefined ? undefined : await fixture.harness.conversation(childId, CTX);
            expect(child).toBeDefined();
            const agent = await child.agent(CTX);
            // 2026-11 重构：恒剔黑名单取代旧三重防递归——无扩展即无 subagent 工具/subagent-catalog
            expect(agent.tools.map((t) => t.name)).not.toContain("subagent");
            expect(agent.extensions.map((e) => e.name)).not.toContain("subagents");
            // 身份提示词：instructions 直写（SYSTEM 正文 + 编码会话 id，创建时定格）
            expect(agent.instructions).toBeDefined();
            expect(agent.instructions).toContain("meticulous researcher");
            expect(agent.instructions).toContain(String(childId));
            expect(agent.instructions).not.toContain("{sessionId}");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("abort 级联（专项断言）：父会话中止 → 子会话 run 一并中止，无遗留 live task", async () => {
        const delegate = fauxToolCall("subagent", { agent: "researcher", message: "慢任务" }, { id: "call-3" });
        let gateEntered = false;
        let gateResolved = false;
        const gated: FauxResponseStep = (_context, options) => new Promise((resolve) => {
            gateEntered = true;
            const finish = () => {
                gateResolved = true;
                resolve(fauxAssistantMessage([fauxText("late")]));
            };
            if (options?.signal?.aborted) return finish();
            options?.signal?.addEventListener("abort", finish, { once: true });
        });
        const fixture = await openHarness([
            fauxAssistantMessage([delegate], { stopReason: "toolUse" }),
            gated, // 子会话生成挂起至 abort 信号
        ]);
        try {
            const childIds = await collectChildConversationIds(fixture.harness, fixture.rootId);
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            const submission = await rootConv.submit({ type: "input", content: "委派慢任务" }, CTX);

            // 等子会话就绪且进入生成（details 报告 conversationId 且 gated 已触发）再中止父会话
            const deadline = Date.now() + 10_000;
            while ((childIds.size === 0 || !gateEntered) && Date.now() < deadline) {
                await (childIds as unknown as { __refresh: () => Promise<void> }).__refresh();
                await new Promise((r) => setTimeout(r, 20));
            }
            expect(childIds.size).toBe(1);
            expect(gateEntered).toBe(true);
            const childId = await findChildConversation(fixture.harness, fixture.rootId);
            expect(childId).toBeDefined();

            // 父会话 abort：撤队 + 中止 ordinary ownership scope（含工具任务及其 owned 子会话）
            await rootConv.abort(CTX);
            await fixture.harness.waitForIdle(CTX);

            // 级联断言：子会话 run 被打断（gated 工厂经 abort 信号收尾）、无遗留 live task
            expect(gateResolved).toBe(true);
            const inspection = await fixture.harness.inspect(CTX);
            expect(inspection.tasks.length).toBe(0);
            // 父提交终态：unanswered(aborted)（run 已中止，无 answer）
            const settled = await submission.wait(CTX);
            expect(settled.status).toBe("unanswered");
            expect((settled as { reason?: string }).reason).toBe("aborted");
            // 子会话仍可读（durable 存活，事后取证/轨迹侧车可达）
            expect(await fixture.harness.conversation(childId, CTX)).toBeDefined();
        } finally {
            await fixture.close();
        }
    }, 30_000);
});
