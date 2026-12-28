import { installTestPool, workerProvider } from "./model-pool-fixture.js";
/**
 * subagents 后台模式集成测试（官方 example 23 对位）：真实 Harness +
 * MemoryStorage + faux provider（路由式响应，消除父子请求顺序竞态）+ 本仓
 * subagents extension。
 *
 * 断言面：
 * - e2e：spawn 工具调用立即返回（父会话 run 不等子会话）→ Reporter 投递任务 →
 *   子会话回答 → 报告以 [bg-subagent-report] user input 回到父会话并驱动新 run；
 * - 注册表文档：BackgroundAgents 落位（name/conversationId/lastStatus/reported）；
 * - 防递归：后台子会话解析出的工具集不含 subagent；子会话 owner 边沿在（anchor）；
 * - 生命周期：status 清单 → send 追加消息（第二份报告）→ stop（会话保留仍可 send）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { getSubagentContext, setSubagentContext } from "@/extensions/subagents/ctx.js";

const { getAgentMock, wsBroadcastMock } = vi.hoisted(() => ({
    getAgentMock: vi.fn(),
    wsBroadcastMock: vi.fn(),
}));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import {
    configure,
    createRegistry,
    defineDoc,
    defineExtension,
    defineTool,
    Harness,
    MemoryStorage,
    type ConversationId,
} from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { getLiveSubagentTraceStatus, setLiveSubagentTraceStatus } from "@/extensions/subagents/executor.js";
import { createSubagentTraceRoutes } from "@/extensions/subagents/server-routes.js";
import { sendInteraction, readInteraction } from "@/extensions/subagents/interaction.js";

const configManager = {
    getExtensionSetting: (_ext: string, _key: string): unknown => undefined,
};
const state = vi.hoisted(() => ({ dataRoot: "" }));
const SeedAgentIdentity = defineDoc<{ agentId?: string }>({
    kind: "seed.agentIdentity",
    version: 1,
    scope: "session",
    history: "latest",
    initial: () => ({}),
    checkpointWhen: () => false,
});
const seedConversationSetup = async () => {};
function pinResourceLayer(): void {}

function readSkillsFromDisk() {
    const dir = join(state.dataRoot, "skills");
    if (!existsSync(dir)) return [];
    const out: Array<{ name: string; description: string; content: string; filePath: string; sourceInfo: { source: string } }> = [];
    for (const name of readdirSync(dir)) {
        const filePath = join(dir, name, "SKILL.md");
        if (!existsSync(filePath)) continue;
        const raw = readFileSync(filePath, "utf8");
        const desc = /description:\s*(.+)/.exec(raw)?.[1]?.trim() ?? "";
        out.push({ name, description: desc, content: raw, filePath, sourceInfo: { source: "global" } });
    }
    return out;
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
        agents: { renderRuntime: (sessionId: string) => `## 运行时\n会话: ${sessionId}\n数据目录: /data`, get: getAgentMock, has: () => true, load: (id: string) => ({ id, name: id }), getSkills: async () => readSkillsFromDisk(), getExtensionCatalogGlobal: () => [] },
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
        events: { emit: vi.fn(), broadcast: wsBroadcastMock },
        host: { contracts: { getNoSubsessionExtensionIds: () => ["subagents"] } },
        config: {
            get: () => {
                const mode = configManager.getExtensionSetting("subagents", "backgroundDeliveryMode");
                return mode !== undefined ? { backgroundDeliveryMode: mode } : {};
            },
            update: vi.fn(),
            host: () => ({ disabledExtensions: [] }),
        },
    } as unknown as ExtensionContext);
});

import { extension } from "@/extensions/subagents/index.js";
import { BackgroundAnchor, BackgroundReporter, runBackgroundAction, stopBackgroundAgent, subagentEventSource } from "@/extensions/subagents/background.js";
import { readBackgroundWorkEvent } from "@/shared/background-work-state.js";
import { BackgroundAgents, SubagentProfile } from "@/extensions/subagents/subagent-docs.js";

const CTX: Context = BACKGROUND_CONTEXT;

/** 父 agent 身份 + 预设子代理（data/agents/coder/subagents/researcher.md）。 */
function seedWorkspace(): string {
    const root = mkdtempSync(join(tmpdir(), "seedagent-bg-"));
    state.dataRoot = root;
    const subagentsDir = join(root, "agents", "coder", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    // agentConfigLoader 读 JSON；空配置足够
    writeFileSync(join(root, "agents", "coder", "agent.yaml"), "{}", "utf8");
    writeFileSync(join(subagentsDir, "researcher.md"), [
        "---",
        "id: researcher",
        "name: Researcher",
        "description: Finds facts",
        "tools:",
        "  type: inherit",
        "skills:",
        "  type: inherit",
        "---",
        "",
        "You are a meticulous researcher. Answer concisely.",
        "",
    ].join("\n"), "utf8");
    // 全局层技能（inherit 策略可见面）：初始 alpha，技能漂移用例中途换 beta
    const skillMd = (name: string): string =>
        `---\nname: ${name}\ndescription: ${name} skill\n---\n\n# ${name} body\n`;
    mkdirSync(join(root, "skills", "alpha"), { recursive: true });
    writeFileSync(join(root, "skills", "alpha", "SKILL.md"), skillMd("alpha"), "utf8");
    return root;
}

/** 技能漂移：alpha → beta（ResourceLayer 指纹重扫后 send/复用边界的新快照）。 */
function driftSkillsToBeta(): void {
    rmSync(join(state.dataRoot, "skills", "alpha"), { recursive: true, force: true });
    mkdirSync(join(state.dataRoot, "skills", "beta"), { recursive: true });
    writeFileSync(
        join(state.dataRoot, "skills", "beta", "SKILL.md"),
        "---\nname: beta\ndescription: beta skill\n---\n\n# beta body\n",
        "utf8",
    );
}

/** 子会话 agent 的三面（instructions/扩展名/工具名）。 */
async function childAgentFaces(harness: InstanceType<typeof Harness>, conversationId: string) {
    const conv = await harness.conversation(Number(conversationId) as ConversationId, CTX);
    const agent = await conv!.agent(CTX);
    return {
        instructions: agent.instructions,
        extensions: agent.extensions.map((e) => e.name),
        tools: agent.tools.map((t) => t.name),
    };
}

interface Fixture {
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    close: () => Promise<void>;
    /** 假时钟读写（仅投递窗口用例的 Harness 注入 now） */
    fakeNow?: { value: number };
}

/** 路由键 → assistant 响应（user 输入文本匹配即返回；toolResult 优先级最高）。 */
type RouteMap = Record<string, AssistantMessage>;

/**
 * 路由式 faux（ex23 手法）：按最后一条非 system 消息判别请求归属，消除父/子
 * 会话请求顺序竞态。toolResult（父会话工具结果后的收尾）统一回 ack；user 文本
 * 按 RouteMap 前缀/包含匹配；命中 [bg-subagent-report] 的报告消化兜底。
 * hangOnToolResult（可选）：toolResult 路由等 gate 放行——制造「主会话 busy」
 * 窗口（报告排队/撤回/重投用例）；与 abort 信号竞速（faux factory 不感知
 * signal，需自行 race，否则 abort 的 waitForIdle 挂死）。
 */
function routeResponses(routes: RouteMap, hangOnToolResult?: Promise<void>, holdText?: string): FauxResponseStep[] {
    const route: FauxResponseStep = async (request, options) => {
        const last = request.messages.findLast((message) => message.role !== "system")!;
        const content = typeof last.content === "string"
            ? [{ type: "text" as const, text: last.content }]
            : last.content;
        const text = content.flatMap((part: { type: string; text?: string }) =>
            part.type === "text" ? [part.text ?? ""] : []).join("");
        if (text === "slow first") await new Promise(resolve => setTimeout(resolve,250));
        if (holdText && text === holdText && hangOnToolResult) {
            await Promise.race([
                hangOnToolResult,
                new Promise<never>((_, reject) => options?.signal?.addEventListener("abort",
                    () => reject(new Error("faux gate aborted")), { once: true })),
            ]);
        }
        if (last.role === "toolResult") {
            if (hangOnToolResult) {
                await Promise.race([
                    hangOnToolResult,
                    new Promise<never>((_, reject) => {
                        options?.signal?.addEventListener("abort", () => reject(new Error("faux gate aborted")), { once: true });
                    }),
                ]);
            }
            return fauxAssistantMessage([fauxText("好的，安排确认。")]);
        }
        if (text.includes("[bg-subagent-report]")) return fauxAssistantMessage([fauxText("收到后台报告。")]);
        for (const [key, response] of Object.entries(routes)) {
            if (key.startsWith("^") ? text.startsWith(key.slice(1)) : text.includes(key)) return response;
        }
        return fauxAssistantMessage([fauxText("已安排。")]);
    };
    return Array.from({ length: 80 }, () => route);
}

async function openHarness(
    routes: RouteMap,
    hangOnToolResult?: Promise<void>,
    options?: { fakeClock?: boolean; sqlite?: string; holdText?: string; responses?: FauxResponseStep[] },
): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    models.setProvider(workerProvider());
    faux.setResponses(options?.responses ?? routeResponses(routes, hangOnToolResult, options?.holdText));

    const registry = createRegistry();
    registry.install(extension);

    const fakeNow = { value: Date.now() };
    const harness = await Harness.open(
        options?.sqlite ? await openNodeSqliteStorage(options.sqlite) : new MemoryStorage(),
        { models, registry, ...(options?.fakeClock ? { now: () => fakeNow.value } : {}), conversationCreated: seedConversationSetup },
        CTX,
    );
    const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    await root.commit(async (tx) => {
        (await tx.doc(SeedAgentIdentity)).agentId = "coder";
    }, CTX);
    Object.assign(getSubagentContext().sessions, {
        withSessionDocs: async (_id: string, cb: (h: Harness, id: ConversationId) => unknown) => cb(harness, root.id),
        withDockedBranchDocs: async (_id: string, cb: (h: Harness, id: ConversationId) => unknown) => cb(harness, root.id),
    });
    return {
        harness,
        rootId: root.id,
        close: async () => { await harness.close(CTX); },
        ...(options?.fakeClock ? { fakeNow } : {}),
    };
}

/** 轮询直到条件成立（默认 10s 上限）。 */
async function until(check: () => Promise<boolean>, ms = 10_000): Promise<boolean> {
    for (let i = 0; i < ms / 100; i++) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await check();
}

/** 父会话全部条目的文本投影（user/assistant/toolResult 分桶，顺序无关断言用）。 */
async function parentTranscriptText(fixture: Fixture): Promise<{ user: string[]; assistant: string[]; toolResult: string[] }> {
    const conversation = await fixture.harness.conversation(fixture.rootId, CTX);
    const page = await conversation!.entries({}, 100, undefined, CTX);
    const user: string[] = [];
    const assistant: string[] = [];
    const toolResult: string[] = [];
    for (const entry of page.items) {
        for (const message of entry.model ?? []) {
            const text = typeof message.content === "string"
                ? message.content
                : (Array.isArray(message.content) ? message.content : [])
                    .flatMap((part: { type: string; text?: string }) => part.type === "text" ? [part.text ?? ""] : [])
                    .join("");
            if (message.role === "user") user.push(text);
            else if (message.role === "assistant") assistant.push(text);
            else if (message.role === "toolResult") toolResult.push(text);
        }
    }
    return { user, assistant, toolResult };
}

/** 存储侧找后台子会话（root 之外的会话 = anchor 名下的 child）。 */
async function findBackgroundChild(fixture: Fixture): Promise<{ id: ConversationId | undefined; owner: unknown }> {
    return fixture.harness.commit(async (tx) => {
        const page = await tx.scanConversations({}, 50);
        const record = page.items.find((c) => String(c.id) !== String(fixture.rootId));
        return { id: record?.id, owner: record?.owner };
    }, CTX);
}

/** 找 root 会话里 content 含 key 的 toolResult 消息的 details（工具卡轨迹入口断言用：
 *  客户端 ToolInvocation 的 canViewTrace 以 details.results[].subagentSessionId
 *  判定——status/send/stop/spawn 四个后台动作的工具卡都要能开轨迹抽屉）。 */
async function toolResultDetailsByText(fixture: Fixture, key: string): Promise<any> {
    return fixture.harness.commit(async (tx: any) => {
        const page = await tx.scanEntries({ conversationId: fixture.rootId }, 100);
        for (const entry of page.items) {
            for (const message of entry.model ?? []) {
                if (message.role !== "toolResult") continue;
                const text = typeof message.content === "string"
                    ? message.content
                    : (Array.isArray(message.content) ? message.content : [])
                        .flatMap((part: { type: string; text?: string }) => part.type === "text" ? [part.text ?? ""] : [])
                        .join("");
                if (text.includes(key)) return message.details ?? null;
            }
        }
        return null;
    }, CTX);
}

import { beforeEach as _noopBeforeEach } from "vitest";

describe("subagents 后台模式（真实 Harness，example 23 对位）", () => {
    let dataRoot = "";

    beforeEach(() => {
        getAgentMock.mockReturnValue(undefined);
        wsBroadcastMock.mockClear();
        dataRoot = seedWorkspace();
        pinResourceLayer();
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-bg-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it.each(["Dev", "", "other/hidden"])('dynamic model "%s" selects a provider or rejects before creation', async model => {
        installTestPool();
        const call = fauxToolCall("subagent", {
            mode: "background", agent: { name: "worker", systemPrompt: "test", model }, message: "test",
        });
        const fixture = await openHarness({ "start": fauxAssistantMessage([call], { stopReason: "toolUse" }) });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await (await root.submit({ type: "input", content: "start" }, CTX)).wait(CTX);
            const id = (await findBackgroundChild(fixture)).id;
            if (model === "Dev") {
                expect(id).toBeDefined();
                const child = (await fixture.harness.conversation(id!, CTX))!;
                expect((await child.agent(CTX)).model).toEqual({ provider: "worker", modelId: "x/y" });
                const details = await toolResultDetailsByText(fixture, "已在后台启动");
                expect(details.results[0].selectedModelRef).toBe("worker/x/y");
                expect(details.results[0].actualModelRef).toBeUndefined();
            } else {
                expect(id).toBeUndefined();
                expect(JSON.stringify((await root.entries({}, 20, undefined, CTX)).items)).toContain("本次未创建子代理");
                const bg = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
                expect(Object.keys(bg?.reporters ?? {})).toEqual([]);
                expect(Object.keys(bg?.agents ?? {})).toEqual([]);
            }
        } finally { await fixture.close(); }
    });

    it("wait yields immediately, preserves user input, and automatically wakes for both background reports", async () => {
        let releaseFirst!: () => void;
        let releaseSecond!: () => void;
        const first = new Promise<void>(resolve => { releaseFirst = resolve; });
        const second = new Promise<void>(resolve => { releaseSecond = resolve; });
        const wait = () => fauxAssistantMessage([fauxToolCall("subagent_wait", {})], { stopReason: "toolUse" });
        const route: FauxResponseStep = async (request, options) => {
            const last = request.messages.findLast(message => message.role !== "system")!;
            const text = typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("");
            if (text.startsWith("Task: first") || text.startsWith("Task: second")) {
                await Promise.race([
                    text.startsWith("Task: first") ? first : second,
                    new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })),
                ]);
                return fauxAssistantMessage([fauxText(text.includes("first") ? "first result" : "second result")]);
            }
            if (text === "start wait test") return fauxAssistantMessage([
                fauxToolCall("subagent", { mode: "background", agent: "researcher", name: "one", message: "first" }),
                fauxToolCall("subagent", { mode: "background", agent: "researcher", name: "two", message: "second" }),
            ], { stopReason: "toolUse" });
            if (last.role === "toolResult" && last.toolName === "subagent") return wait();
            if (text.startsWith("[bg-subagent-report]") && text.includes("first result")) return wait();
            if (text.startsWith("[bg-subagent-report]") && text.includes("second result")) return wait();
            if (last.role === "toolResult" && last.toolName === "subagent_wait") {
                return fauxAssistantMessage([fauxText("No more pending reports")]);
            }
            return fauxAssistantMessage([fauxText("User input answered")]);
        };
        const fixture = await openHarness({}, undefined, { responses: Array.from({ length: 40 }, () => route) });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            const start = await root.submit({ type: "input", content: "start wait test" }, CTX);
            expect((await start.wait(CTX)).status).toBe("done");
            let transcript = await parentTranscriptText(fixture);
            expect(transcript.toolResult.filter(text => text.includes("已让出"))).toHaveLength(1);
            expect(transcript.assistant).not.toContain("No more pending reports");
            expect(transcript.user.filter(text => text.startsWith("[bg-subagent-report]"))).toHaveLength(0);
            // The user may send another message before a worker finishes.
            expect((await (await root.submit({ type: "input", content: "user continues" }, CTX)).wait(CTX)).status).toBe("done");
            expect((await parentTranscriptText(fixture)).assistant).toContain("User input answered");
            releaseFirst();
            expect(await until(async () => (await parentTranscriptText(fixture)).toolResult.filter(text => text.includes("已让出")).length === 2)).toBe(true);
            releaseSecond();
            expect(await until(async () => (await parentTranscriptText(fixture)).assistant.includes("No more pending reports"))).toBe(true);
            transcript = await parentTranscriptText(fixture);
            expect(transcript.user.filter(text => text.startsWith("[bg-subagent-report]"))).toHaveLength(2);
            expect(transcript.toolResult.filter(text => text.includes("已让出"))).toHaveLength(2);
            expect(transcript.toolResult.filter(text => text.includes("没有待交付"))).toHaveLength(1);
        } finally { releaseFirst(); releaseSecond(); await fixture.close(); }
    }, 30_000);

    it.each(["steer", "followUp"])("rapid report queued before wait (%s): final boundary wakes new run, placed report does not yield again", async mode => {
        const spy = vi.spyOn(configManager, "getExtensionSetting").mockImplementation((ext, key) =>
            ext === "subagents" && key === "backgroundDeliveryMode" ? mode : undefined);
        let fixture!: Fixture;
        const wait = () => fauxAssistantMessage([fauxToolCall("subagent_wait", {})], { stopReason: "toolUse" });
        const route: FauxResponseStep = async request => {
            const last = request.messages.findLast(message => message.role !== "system")!;
            const text = typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("");
            if (text === "rapid report") return fauxAssistantMessage([fauxToolCall("subagent", {
                mode: "background", agent: "researcher", name: "quick", message: "quick",
            })], { stopReason: "toolUse" });
            if (text.startsWith("Task:")) return fauxAssistantMessage([fauxText("quick answer")]);
            if (last.role === "toolResult" && last.toolName === "subagent") {
                // Gate the model request until the child has already finished and its report is durably queued.
                expect(await until(async () => fixture.harness.commit(async tx => {
                    const reporter = (await tx.scanTasks({ conversationId: fixture.rootId, kind: BackgroundReporter.definition.name }, 20)).items[0];
                    return reporter !== undefined && (await tx.submissionByRequest(fixture.rootId, "bg-report:" + reporter.id))?.status === "queued";
                }, CTX))).toBe(true);
                return wait();
            }
            if (text.startsWith("[bg-subagent-report]")) return wait();
            return fauxAssistantMessage([fauxText("Finished after report")]);
        };
        fixture = await openHarness({}, undefined, { responses: Array.from({ length: 30 }, () => route) });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            expect((await (await root.submit({ type: "input", content: "rapid report" }, CTX)).wait(CTX)).status).toBe("done");
            expect(await until(async () => (await parentTranscriptText(fixture)).assistant.includes("Finished after report"))).toBe(true);
            const transcript = await parentTranscriptText(fixture);
            expect(transcript.toolResult.filter(text => text.includes("已让出"))).toHaveLength(1);
            expect(transcript.toolResult.filter(text => text.includes("没有待交付"))).toHaveLength(1);
            expect(transcript.user.filter(text => text.startsWith("[bg-subagent-report]"))).toHaveLength(1);
        } finally { spy.mockRestore(); await fixture.close(); }
    }, 30_000);

    it("wait without an in-flight report does not terminate, including after a stopped worker", async () => {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const wait = () => fauxAssistantMessage([fauxToolCall("subagent_wait", {})], { stopReason: "toolUse" });
        const route: FauxResponseStep = async (request, options) => {
            const last = request.messages.findLast(message => message.role !== "system")!;
            const text = typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("");
            if (text.startsWith("Task:")) {
                await Promise.race([gate, new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))]);
                return fauxAssistantMessage([fauxText("Unexpected answer")]);
            }
            if (text === "spawn worker") return fauxAssistantMessage([fauxToolCall("subagent", { mode: "background", name: "stop-me", agent: "researcher", message: "hold" })], { stopReason: "toolUse" });
            if (text === "stop worker") return fauxAssistantMessage([fauxToolCall("subagent", { mode: "background", action: "stop", name: "stop-me" })], { stopReason: "toolUse" });
            if (text === "wait now") return wait();
            if (last.role === "toolResult" && last.toolName === "subagent_wait") return fauxAssistantMessage([fauxText("No waiting needed")]);
            return fauxAssistantMessage([fauxText("Acknowledged")]);
        };
        const fixture = await openHarness({}, undefined, { responses: Array.from({ length: 30 }, () => route) });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            const say = async (content: string) => (await root.submit({ type: "input", content }, CTX)).wait(CTX);
            await say("wait now");
            expect((await parentTranscriptText(fixture)).assistant.filter(text => text === "No waiting needed")).toHaveLength(1);
            await say("spawn worker");
            await say("stop worker");
            await say("wait now");
            const transcript = await parentTranscriptText(fixture);
            expect(transcript.toolResult.filter(text => text.includes("没有待交付"))).toHaveLength(2);
            expect(transcript.assistant.filter(text => text === "No waiting needed")).toHaveLength(2);
            expect(transcript.user.filter(text => text.startsWith("[bg-subagent-report]"))).toHaveLength(0);
        } finally { release(); await fixture.close(); }
    }, 30_000);

    it("waiting run and background report survive SQLite restart without repeating the task", async () => {
        const db = join(dataRoot, "wait-restart.sqlite");
        const never = new Promise<void>(() => {});
        const route: FauxResponseStep = async (request, options) => {
            const last = request.messages.findLast(message => message.role !== "system")!;
            const text = typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("");
            if (text === "restart wait") return fauxAssistantMessage([fauxToolCall("subagent", { mode: "background", agent: "researcher", name: "persistent", message: "resume after restart" })], { stopReason: "toolUse" });
            if (text.startsWith("Task:")) {
                await Promise.race([never, new Promise<never>((_, reject) => options?.signal?.addEventListener("abort", () => reject(new Error("closed")), { once: true }))]);
                return fauxAssistantMessage([fauxText("Unexpected answer")]);
            }
            if (last.role === "toolResult" && last.toolName === "subagent") return fauxAssistantMessage([fauxToolCall("subagent_wait", {})], { stopReason: "toolUse" });
            return fauxAssistantMessage([fauxText("Unexpected extra parent request")]);
        };
        let fixture = await openHarness({}, undefined, { sqlite: db, responses: Array.from({length:30},()=>route) });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            expect((await (await root.submit({type:"input", content:"restart wait"}, CTX)).wait(CTX)).status).toBe("done");
            expect((await parentTranscriptText(fixture)).toolResult.some(text => text.includes("已让出"))).toBe(true);
            await fixture.close();
            fixture = await openHarness({"^Task:":fauxAssistantMessage([fauxText("restarted answer")])}, undefined, { sqlite: db });
            fixture.harness.resume();
            expect(await until(async () => (await parentTranscriptText(fixture)).assistant.includes("收到后台报告。"))).toBe(true);
            const transcript = await parentTranscriptText(fixture);
            expect(transcript.user.filter(text => text.includes("[bg-subagent-report]") && text.includes("restarted answer"))).toHaveLength(1);
            expect(transcript.toolResult.filter(text => text.includes("已让出"))).toHaveLength(1);
            const childId = (await findBackgroundChild(fixture)).id!;
            const child = (await fixture.harness.conversation(childId, CTX))!;
            const entries = await child.entries({}, 100, undefined, CTX);
            expect(entries.items.flatMap(entry => entry.model ?? []).filter(message => message.role === "user" && JSON.stringify(message.content).includes("resume after restart"))).toHaveLength(1);
        } finally { await fixture.close(); }
    }, 30_000);

    it("e2e：spawn（缺省 name 自动 bg-1）立即返回，报告自动回传并驱动新 run", async () => {
        const spawnCall = fauxToolCall("subagent", {
            mode: "background",
            action: "spawn",
            agent: "researcher",
            message: "找三个质数",
        }, { id: "call-bg-1" });
        const fixture = await openHarness({
            "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
            "^Task:": fauxAssistantMessage([fauxText("2, 3, and 5.")]),
        });
        try {
            const submission = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "启动后台子代理" }, CTX);
            const settled = await submission.wait(CTX);
            expect(settled.status).toBe("done");

            // ① 工具结果已回流（spawn 立即返回文案），首个 run 不含子代理回答
            const firstToolResults = (await parentTranscriptText(fixture)).toolResult;
            expect(firstToolResults.join("\n")).toContain("已在后台启动");
            // ①.5 工具卡轨迹入口：details.results 带 subagentSessionId（客户端 ToolInvocation
            // 的 canViewTrace 判定键——点击工具卡即开轨迹抽屉，与前台同链路）
            const toolDetails = await fixture.harness.commit(async (tx: any) => {
                const page = await tx.scanTasks({}, 50);
                const toolTask = page.items.find((t: any) => t.kind === "pi.tool");
                const entryId = toolTask?.state?.outcome?.result?.entryId;
                const page2 = await tx.scanEntries({ conversationId: fixture.rootId }, 100);
                const entry = page2.items.find((e: any) => String(e.id) === String(entryId));
                return (entry?.model?.[0]?.details ?? null) as { results?: Array<{ subagentSessionId?: string }> } | null;
            }, CTX);
            expect(toolDetails?.mode).toBe("background");
            expect(Array.isArray(toolDetails?.results)).toBe(true);
            expect(typeof toolDetails?.results?.[0]?.subagentSessionId).toBe("string");
            // bgName 随行（卡片 bg-N 徽标）；现态：启动瞬间 Reporter 可能尚未起跑
            //（background:true 消息在主 run 结束后才投递）——working/idle 均合法
            expect(toolDetails?.results?.[0]).toMatchObject({ bgName: "bg-1" });
            expect(["working", "idle"]).toContain(toolDetails?.results?.[0]?.status);

            // ② 报告自动回传：[bg-subagent-report] user input + 父会话消化
            const reported = await until(async () => {
                const transcript = await parentTranscriptText(fixture);
                return transcript.user.some((t) => t.startsWith("[bg-subagent-report] name=bg-1 status=completed"))
                    && transcript.assistant.some((t) => t.includes("收到后台报告"));
            });
            expect(reported).toBe(true);
            const transcript = await parentTranscriptText(fixture);
            const reportEntry = transcript.user.find((t) => t.startsWith("[bg-subagent-report] name=bg-1 status=completed"));
            expect(reportEntry).toContain("2, 3, and 5.");
            // 报告自带身份：首行标注本轮输入（主会话 busy 期报告排队晚出队时，主代理
            // 据此判断旧报告不含其后 send 的回答，避免重复派活）
            expect(reportEntry).toContain("（本轮输入：Task: 找三个质数");

            // ③ 注册表文档：name → conversationId/lastStatus/reported
            const doc = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            expect(doc?.agents["bg-1"]).toBeDefined();
            expect(doc?.agents["bg-1"].subagentId).toBe("researcher");
            expect(doc?.agents["bg-1"].lastStatus).toBe("completed");
            expect(doc?.agents["bg-1"].reported.length).toBeGreaterThanOrEqual(1);
            expect(doc?.agents["bg-1"].lastTask).toContain("找三个质数");

            // ④ 后台子会话：owner 边沿在（anchor 名下）；防递归（tools remove）
            const child = await findBackgroundChild(fixture);
            expect(child.id).toBeDefined();
            expect(child.owner).toBeDefined();
            const childConversation = child.id === undefined
                ? undefined
                : await fixture.harness.conversation(child.id, CTX);
            expect(childConversation).toBeDefined();
            const childAgent = await childConversation!.agent(CTX);
            expect(childAgent.tools.map((t) => t.name)).not.toContain("subagent");
            // 2026-11 重构：黑名单剥 subagents；instructions 直写（SYSTEM + 创建时
            // 技能快照 alpha + 运行时段锚 child id）
            expect(childAgent.extensions.map((e) => e.name)).not.toContain("subagents");
            expect(childAgent.instructions).toContain("meticulous researcher");
            expect(childAgent.instructions).toContain("<name>alpha</name>");
            expect(childAgent.instructions).toContain(String(child.id));

            // ⑤ 轨迹权威 = durable SQLite（不再双写 DATA_DIR/subagents/ v4 侧车）
            const childEntries = await childConversation!.entries({}, 20, undefined, CTX);
            const childTexts = childEntries.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "assistant" ? m.content.filter((c: any) => c.type === "text").map((c: any) => c.text) : []));
            expect(childTexts.join("\n")).toContain("2, 3, and 5.");
            expect(existsSync(join(dataRoot, "subagents"))).toBe(false);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("send 边界刷新 instructions：技能漂移后新快照（alpha→beta），锚点仍原会话", async () => {
        const spawnCall = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "worker", message: "首活",
        }, { id: "call-drift-1" });
        const sendCall = fauxToolCall("subagent", {
            mode: "background", action: "send", name: "worker", message: "追加活",
        }, { id: "call-drift-2" });
        const fixture = await openHarness({
            "启动": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
            "追加": fauxAssistantMessage([sendCall], { stopReason: "toolUse" }),
            "^Task:": fauxAssistantMessage([fauxText("done.")]),
            "追加活": fauxAssistantMessage([fauxText("second done.")]),
        });
        try {
            const say = async (text: string): Promise<void> => {
                await (await (await fixture.harness.conversation(fixture.rootId, CTX))!
                    .submit({ type: "input", content: text }, CTX)).wait(CTX);
            };
            await say("启动后台");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=worker status=completed"));
            })).toBe(true);
            const workerConversationId = (await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX))?.agents.worker?.conversationId ?? "";

            // 漂移后 send：同事务刷新 instructions（技能新快照 beta；身份/锚点不变）
            driftSkillsToBeta();
            await say("追加提问");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.toolResult.some((x) => x.includes("已发送给 \"worker\""));
            })).toBe(true);
            const faces = await childAgentFaces(fixture.harness, workerConversationId);
            expect(faces.instructions).toContain("<name>beta</name>");
            expect(faces.instructions).not.toContain("alpha");
            expect(faces.instructions).toContain("meticulous researcher");
            expect(faces.instructions).toContain(workerConversationId);
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("复用分支同样刷新 instructions（显式 name 重 spawn → 消息投既有工人 + 新快照）", async () => {
        const spawn1 = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "holder", message: "首活",
        }, { id: "call-reuse-1" });
        const spawn2 = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "holder", message: "二活",
        }, { id: "call-reuse-2" });
        const fixture = await openHarness({
            "启动": fauxAssistantMessage([spawn1], { stopReason: "toolUse" }),
            "再来": fauxAssistantMessage([spawn2], { stopReason: "toolUse" }),
            "^Task:": fauxAssistantMessage([fauxText("ok.")]),
            "二活": fauxAssistantMessage([fauxText("ok again.")]),
        });
        try {
            const say = async (text: string): Promise<void> => {
                await (await (await fixture.harness.conversation(fixture.rootId, CTX))!
                    .submit({ type: "input", content: text }, CTX)).wait(CTX);
            };
            await say("启动后台");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=holder status=completed"));
            })).toBe(true);
            const holderConversationId = (await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX))?.agents.holder?.conversationId ?? "";

            // 漂移后同 name 再 spawn：复用分支（不建新工人）也刷新 instructions
            driftSkillsToBeta();
            await say("再来一次");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.toolResult.some((x) => x.includes("已存在，消息已投递给它"));
            })).toBe(true);
            const faces = await childAgentFaces(fixture.harness, holderConversationId);
            expect(faces.instructions).toContain("<name>beta</name>");
            expect(faces.instructions).not.toContain("alpha");
            // 复用不建新工人：子会话仍是原会话
            expect(faces.instructions).toContain(holderConversationId);
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("报告回传后 WS 广播 ext.subagent_report（idle 期对话列表的刷新触发器）", async () => {
        // 主会话 idle（客户端 SSE 已断）时，报告注入是服务端自发 submit：对话列表
        // 的唯一实时数据源是 SSE 流，idle 期无人拉取。本断言锁定两仓契约：报告
        // submit 完成后广播 ext_event/ext.subagent_report（sessionId = 父会话），
        // 客户端收到后拉一次 /messages（报告气泡落位）并按 isStreaming 附着流。
        const spawnCall = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", message: "找三个质数",
        }, { id: "call-bg-notify" });
        const fixture = await openHarness({
            "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
            "^Task:": fauxAssistantMessage([fauxText("2, 3, and 5.")]),
        });
        try {
            const submission = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "启动后台子代理" }, CTX);
            await submission.wait(CTX);

            // 报告已回传并消化（报告先落位，广播后发）
            expect(await until(async () => {
                const transcript = await parentTranscriptText(fixture);
                return transcript.user.some((t) => t.startsWith("[bg-subagent-report] name=bg-1 status=completed"))
                    && transcript.assistant.some((t) => t.includes("收到后台报告"));
            })).toBe(true);

            // WS 广播已发出（面板状态线 subagent_state 之外的消息面通知）
            const reportNotify = wsBroadcastMock.mock.calls.find(([payload]: unknown[]) =>
                (payload as { event?: string })?.event === "ext.subagent_report");
            expect(reportNotify).toBeDefined();
            const payload = reportNotify![0] as { sessionId?: string; data?: { name?: string; status?: string } };
            // 对外 sessionId 编码（agentId-会话号）：trace 落盘目录同源
            expect(payload.sessionId).toBe("coder-1");
            expect(payload.data?.name).toBe("bg-1");
            expect(payload.data?.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("生命周期：status 清单 → send 追加（第二份报告）→ stop（会话保留）", async () => {
        const spawnCall = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "reader", message: "总结",
        }, { id: "call-bg-2" });
        const statusCall = fauxToolCall("subagent", { mode: "background", action: "status" }, { id: "call-bg-3" });
        const sendCall = fauxToolCall("subagent", {
            mode: "background", action: "send", name: "reader", message: "鲸叫什么？",
        }, { id: "call-bg-4" });
        const stopCall = fauxToolCall("subagent", { mode: "background", action: "stop", name: "reader" }, { id: "call-bg-5" });
        const resendCall = fauxToolCall("subagent", {
            mode: "background", action: "send", name: "reader", message: "请再答一次鲸的问题",
        }, { id: "call-bg-6" });
        const fixture = await openHarness({
            "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
            "查看状态": fauxAssistantMessage([statusCall], { stopReason: "toolUse" }),
            "追加提问": fauxAssistantMessage([sendCall], { stopReason: "toolUse" }),
            "停止": fauxAssistantMessage([stopCall], { stopReason: "toolUse" }),
            "再问一次": fauxAssistantMessage([resendCall], { stopReason: "toolUse" }),
            "^Task:": fauxAssistantMessage([fauxText("A whale.")]),
            "请再答一次": fauxAssistantMessage([fauxText("Moby Dick, again.")]),
            "鲸叫什么": fauxAssistantMessage([fauxText("Moby Dick.")]),
        });
        try {
            const say = async (text: string): Promise<void> => {
                await (await (await fixture.harness.conversation(fixture.rootId, CTX))!
                    .submit({ type: "input", content: text }, CTX)).wait(CTX);
            };
            await say("启动后台子代理");
            // 第一份报告到达并消化
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=reader status=completed") && x.includes("A whale."));
            })).toBe(true);

            // status：清单含 reader（completed/idle 均可）
            await say("查看状态");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.toolResult.some((x) => x.includes("reader"));
            })).toBe(true);
            // status 工具卡轨迹入口：details.results 带 reader 的 subagentSessionId
            // （status 只读清单此前漏填 traceResults → 工具卡无轨迹入口打不开抽屉）
            const readerConversationId = (await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX))?.agents.reader?.conversationId;
            const statusDetails = await toolResultDetailsByText(fixture, "后台子代理（可用 send");
            expect(statusDetails?.mode).toBe("background");
            expect(statusDetails?.results?.some((r: any) => r?.subagentSessionId === readerConversationId)).toBe(true);
            // 现态随行（卡片状态图标/抽屉 tab 徽标；此时首份报告已到 → completed）
            expect(statusDetails?.results?.some((r: any) => r?.subagentSessionId === readerConversationId && r?.status === "completed")).toBe(true);
            // bg 名随行（bg-N 与 ephemeral 子代理名对不上号，卡片行展示名靠它）
            expect(statusDetails?.results?.some((r: any) => r?.subagentSessionId === readerConversationId && r?.bgName === "reader")).toBe(true);

            // send：追加消息 → 第二份报告（send 的消息不带 Task: 前缀，子会话有记忆）
            await say("追加提问");
            // 登记即 working：send 提交后 collect 的 LiveDoc 判定有调度竞态（reporter
            // 任务已建而子会话 run 未开），推 idle/旧终态会让面板卡「空闲」整个工作
            // 期（下一帧要到 settle）——工具返回时推送的快照必须把目标工人标 working
            const sendStateFrame = wsBroadcastMock.mock.calls.filter(([payload]: unknown[]) =>
                (payload as { event?: string })?.event === "ext.subagent_state"
                && Array.isArray((payload as { data?: { agents?: unknown[] } })?.data?.agents)
                && (payload as { data: { agents: Array<{ name: string; status: string }> } }).data.agents
                    .some(a => a.name === "reader" && a.status === "working"),
            );
            expect(sendStateFrame.length).toBeGreaterThanOrEqual(1);
            const pushed = sendStateFrame[0]![0] as { event: string; data: unknown };
            expect(readBackgroundWorkEvent(pushed)?.get(readerConversationId!)).toBe("working");
            const snapshot = await subagentEventSource.snapshot("coder", encodeSessionId("coder", fixture.rootId));
            expect(readBackgroundWorkEvent(snapshot![0]!)?.has(readerConversationId!)).toBe(true);
            expect((snapshot![0]!.data as { agents: Array<{ conversationId: string; status: string }> }).agents.map(({conversationId, status}) => ({conversationId, status}))).toEqual((snapshot![0]!.data as { backgroundWork: unknown }).backgroundWork);
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=reader status=completed") && x.includes("Moby Dick."));
            })).toBe(true);
            const doc = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            expect(doc?.agents.reader.reported.length).toBeGreaterThanOrEqual(2);

            // stop：返回停止文案（会话保留；doc 条目仍在）
            await say("停止");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.toolResult.some((x) => x.includes("已停止"));
            })).toBe(true);
            // 停止即 aborted：与 send 登记即 working 同构——abort 后 collect 有竞态
            //（LiveDoc 清理中→working；已清而 lastStatus 旧值→completed），返回/推送的
            // 快照必须把目标工人标 aborted，否则卡片对、状态条错（按钮线直接吃返回体）
            const stopStateDetails = await toolResultDetailsByText(fixture, "已停止");
            const stoppedEntry = (stopStateDetails?.agents as Array<{ name: string; status: string }> | undefined)
                ?.find(a => a.name === "reader");
            expect(stoppedEntry?.status).toBe("aborted");
            // stop 工具卡轨迹入口：details.results 指向被停工人的子会话；
            // status 显式 aborted（不取收集值防旧 lastStatus 误导）+ bgName 随行
            const stopDetails = await toolResultDetailsByText(fixture, "已停止");
            expect(stopDetails?.results?.some((r: any) => r?.subagentSessionId === readerConversationId)).toBe(true);
            expect(stopDetails?.results?.[0]).toMatchObject({ bgName: "reader", status: "aborted" });
            const docAfterStop = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            expect(docAfterStop?.agents.reader).toBeDefined();
            // stop 后仍可 send（会话保留语义）：send 返回已发送（子会话空闲，正常回答）
            await say("再问一次");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.toolResult.some((x) => x.includes("已发送给 \"reader\""));
            })).toBe(true);
            // send 工具卡轨迹入口：details.results 指向目标工人的子会话；
            // 现态/bgName 随行（卡片行与状态条同源不漂移）
            const sendDetails = await toolResultDetailsByText(fixture, "已发送给 \"reader\"");
            expect(sendDetails?.results?.some((r: any) => r?.subagentSessionId === readerConversationId)).toBe(true);
            expect(sendDetails?.results?.[0]).toMatchObject({ bgName: "reader" });
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=reader status=completed") && x.includes("Moby Dick, again."));
            }, 15_000)).toBe(true);
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("status 带 name 只查该工人（不再整墙刷历史工人）；不存在时报现有名单", async () => {
        const spawnCall = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "reader", message: "总结",
        }, { id: "call-s1" });
        const statusOneCall = fauxToolCall("subagent", { mode: "background", action: "status", name: "reader" }, { id: "call-s2" });
        const statusMissCall = fauxToolCall("subagent", { mode: "background", action: "status", name: "ghost" }, { id: "call-s3" });
        const fixture = await openHarness({
            "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
            "查单个": fauxAssistantMessage([statusOneCall], { stopReason: "toolUse" }),
            "查不存在": fauxAssistantMessage([statusMissCall], { stopReason: "toolUse" }),
            "总结": fauxAssistantMessage([fauxText("A whale.")]),
        });
        try {
            const say = async (text: string): Promise<void> => {
                await (await (await fixture.harness.conversation(fixture.rootId, CTX))!
                    .submit({ type: "input", content: text }, CTX)).wait(CTX);
            };
            await say("启动后台子代理");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=reader status=completed"));
            })).toBe(true);

            // 带 name：只返回该工人一行（不再全会话清单整墙刷）
            await say("查单个");
            const oneDetails = await toolResultDetailsByText(fixture, "reader（agent=");
            expect(oneDetails?.results).toHaveLength(1);
            expect(oneDetails?.results?.[0]).toMatchObject({ bgName: "reader", status: "completed" });

            // 不存在的 name：明确报错并列出现有名单（不静默返回空清单）
            await say("查不存在");
            const missDetails = await toolResultDetailsByText(fixture, "没有名为");
            expect(missDetails?.results ?? []).toHaveLength(0);
        } finally {
            await fixture.close();
        }
    }, 60_000);
it("任务优先：重复执行同 prompt → bg-1/bg-2 各自报告；显式 name → 幂等复用（不建新工人）", async () => {
        const spawnA = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", message: "写天空",
        }, { id: "call-dup-1" });
        const spawnB = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", message: "写海洋",
        }, { id: "call-dup-2" });
        const spawnNamed = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: "researcher", name: "keeper", message: "写火山",
        }, { id: "call-dup-3" });
        const spawnNamedAgain = fauxToolCall("subagent", {
            mode: "background", action: "spawn", agent: { name: "other", systemPrompt: "ignored", model: "unavailable" }, name: "keeper", message: "再写一篇湖泊",
        }, { id: "call-dup-4" });
        const fixture = await openHarness({
            "第一次": fauxAssistantMessage([spawnA], { stopReason: "toolUse" }),
            "第二次": fauxAssistantMessage([spawnB], { stopReason: "toolUse" }),
            "起名": fauxAssistantMessage([spawnNamed], { stopReason: "toolUse" }),
            "同名": fauxAssistantMessage([spawnNamedAgain], { stopReason: "toolUse" }),
            "写天空": fauxAssistantMessage([fauxText("天空是蓝的。")]),
            "写海洋": fauxAssistantMessage([fauxText("海洋也是蓝的。")]),
            "写火山": fauxAssistantMessage([fauxText("火山是红的。")]),
            "再写一篇湖泊": fauxAssistantMessage([fauxText("湖泊是青的。")]),
        });
        try {
            const say = async (text: string): Promise<void> => {
                await (await (await fixture.harness.conversation(fixture.rootId, CTX))!
                    .submit({ type: "input", content: text }, CTX)).wait(CTX);
            };
            // 两次不传 name 的 spawn → bg-1 / bg-2 两个独立任务
            await say("第一次");
            await say("第二次");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=bg-1 status=completed") && x.includes("天空是蓝的。"))
                    && t.user.some((x) => x.startsWith("[bg-subagent-report] name=bg-2 status=completed") && x.includes("海洋也是蓝的。"));
            })).toBe(true);
            let doc = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            expect(Object.keys(doc?.agents ?? {}).sort()).toEqual(["bg-1", "bg-2"]);

            // 显式 name=keeper spawn → 建工人；再同名 spawn → 幂等复用（同 conversationId，不报错）
            await say("起名");
            expect(await until(async () => {
                const t = await parentTranscriptText(fixture);
                return t.user.some((x) => x.startsWith("[bg-subagent-report] name=keeper status=completed") && x.includes("火山是红的。"));
            })).toBe(true);
            doc = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            const keeperId = doc?.agents.keeper?.conversationId;
            expect(keeperId).toBeDefined();

            await say("同名");
            // 复用文案（非报错）；reused 行 = 工人原配置 id + bgName（复用语义：本次携带配置被忽略）
            const t = await parentTranscriptText(fixture);
            expect(t.toolResult.some((x) => x.includes("已存在，消息已投递给它"))).toBe(true);
            const reuseDetails = await toolResultDetailsByText(fixture, "已存在，消息已投递给它");
            expect(reuseDetails?.results?.[0]).toMatchObject({ bgName: "keeper", subagentSessionId: keeperId });
            // 第二条消息也回传（同一工人，有记忆地续写）
            expect(await until(async () => {
                const t2 = await parentTranscriptText(fixture);
                return t2.user.some((x) => x.startsWith("[bg-subagent-report] name=keeper status=completed") && x.includes("湖泊是青的。"));
            })).toBe(true);
            doc = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            expect(doc?.agents.keeper?.conversationId).toBe(keeperId);
            // 自动编号未被显式名干扰：仍只有 bg-1/bg-2 + keeper
            expect(Object.keys(doc?.agents ?? {}).sort()).toEqual(["bg-1", "bg-2", "keeper"]);
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("报告被会话中止撤回 → report 相升位重投 → 送达（机器回执不随 abort 丢失）", async () => {
        // 复现生产 bug 形态：主会话 busy（spawn 工具结果后的收尾请求挂 gate）→
        // 子代理 settle → 报告 queued → 用户 abort 撤回（旧 requestId 作废）→
        // report 相检测撤回换 :re1 重投 → idle 落位 → 父会话消化
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const spawnCall = fauxToolCall("subagent", {
            mode: "background",
            action: "spawn",
            agent: "researcher",
            message: "找三个质数",
        }, { id: "call-bg-withdraw-1" });
        const fixture = await openHarness(
            {
                "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
                "^Task:": fauxAssistantMessage([fauxText("2, 3, and 5.")]),
            },
            gate,
        );
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await root.submit({ type: "input", content: "启动后台子代理" }, CTX);

            // 等 Reporter 任务落库（spawn 工具执行时创建），取 taskId 作 requestId 锚
            const found = await until(async () => {
                const page = await fixture.harness.commit((tx: any) => tx.scanTasks({}, 50), CTX);
                return page.items.some((t: any) => t.kind === "seed.subagent.bg-reporter");
            }, 15_000);
            expect(found).toBe(true);
            const page = await fixture.harness.commit((tx: any) => tx.scanTasks({}, 50), CTX);
            const reporterTaskId = page.items.find((t: any) => t.kind === "seed.subagent.bg-reporter")!.id;
            const REQUEST_ID = `bg-report:${String(reporterTaskId)}`;

            // 子代理 settle → 报告首投 → 主会话 busy（toolResult 收尾挂 gate）→ queued
            const queued = await until(async () => {
                const record = await fixture.harness.commit(
                    (tx: any) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
                );
                return record?.status === "queued";
            }, 15_000);
            expect(queued).toBe(true);

            // 用户 abort：撤回 queued 报告（复现 bug：unanswered 且无 entry，
            // 旧 requestId 永久作废）；后台 anchor/reporter/子会话不受级联
            await root.abort(CTX);
            const withdrawn = await fixture.harness.commit(
                (tx: any) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
            );
            expect(withdrawn?.status).toBe("unanswered");
            expect(withdrawn?.reason).toBe("aborted");
            expect(withdrawn?.entry).toBeUndefined();

            // report 相短睡唤醒后检测撤回 → 升位重投 :re1 → idle 落位 → 父会话消化
            releaseGate();
            const reported = await until(async () => {
                const transcript = await parentTranscriptText(fixture);
                return transcript.user.some((t) => t.startsWith("[bg-subagent-report] name=bg-1 status=completed"))
                    && transcript.assistant.some((t) => t.includes("收到后台报告"));
            }, 20_000);
            expect(reported).toBe(true);

            // 新 requestId 已落 transcript；旧 id 永久作废（unanswered 死记录）
            const re1 = await fixture.harness.commit(
                (tx: any) => tx.submissionByRequest(fixture.rootId, `${REQUEST_ID}:re1`), CTX,
            );
            expect(re1?.entry).toBeDefined();
            const dead = await fixture.harness.commit(
                (tx: any) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
            );
            expect(dead?.status).toBe("unanswered");

            // Reporter 终态 completed（送达后才收尾）
            const settled = await fixture.harness.waitForTask(reporterTaskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            releaseGate();
            await fixture.close();
        }
    }, 45_000);

    it("报告排队等待不烧投递窗口：快进超窗后撤回仍重投（GYJClient-21925 回归）", async () => {
        // 复现 GYJClient-21925 形态（report 相同款）：报告排在长 busy 主会话后
        // > 2 分钟，旧版窗口从首投起算把排队等待也烧掉——abort 撤回后的唤醒
        // 直接超窗放弃吞通知。新语义：queued 是健康等待，每周期重锚
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const spawnCall = fauxToolCall("subagent", {
            mode: "background",
            action: "spawn",
            agent: "researcher",
            message: "找三个质数",
        }, { id: "call-bg-window-1" });
        const fixture = await openHarness(
            {
                "启动后台": fauxAssistantMessage([spawnCall], { stopReason: "toolUse" }),
                "^Task:": fauxAssistantMessage([fauxText("2, 3, and 5.")]),
            },
            gate,
            { fakeClock: true },
        );
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await root.submit({ type: "input", content: "启动后台子代理" }, CTX);

            const found = await until(async () => {
                const page = await fixture.harness.commit((tx: any) => tx.scanTasks({}, 50), CTX);
                return page.items.some((t: any) => t.kind === "seed.subagent.bg-reporter");
            }, 15_000);
            expect(found).toBe(true);
            const page = await fixture.harness.commit((tx: any) => tx.scanTasks({}, 50), CTX);
            const reporterTaskId = page.items.find((t: any) => t.kind === "seed.subagent.bg-reporter")!.id;
            const REQUEST_ID = `bg-report:${String(reporterTaskId)}`;

            // 子代理 settle → 报告首投 → 主会话 busy（gate）→ queued
            const queued = await until(async () => {
                const record = await fixture.harness.commit(
                    (tx: any) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
                );
                return record?.status === "queued";
            }, 15_000);
            expect(queued).toBe(true);

            // 排队等待超过 2 分钟窗口。sleeping 唤醒是真实定时器（延迟按假时钟
            // 差计算），一次性大跳不会加速定时器——先等一轮真实唤醒（queued 分支
            // 重锚），再跳 3 分钟等下一轮唤醒。旧版窗口从首投起算：此轮唤醒即超窗
            // 放弃吞通知；新版 queued 重锚不烧窗口——Reporter 不得终态
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            fixture.fakeNow!.value += 3 * 60_000;
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            const mid = await fixture.harness.commit(
                async (tx: any) => (await tx.scanTasks({}, 50) as { items: Array<{ id: string; status: string }> }).items.find((t) => t.id === reporterTaskId),
                CTX,
            );
            expect(mid).toBeDefined(); // scanTasks 找不到任务时 not.toBe 会空泛通过
            expect(mid.status).not.toBe("terminal");

            // abort 撤回（旧 id 作废）→ gate 放行 + 时钟快进：下一轮真实唤醒
            // （≤5s）时重投窗口未烧（上轮刚重锚）→ :re1 重投 → idle 落位 → 父会话消化
            await root.abort(CTX);
            releaseGate();
            fixture.fakeNow!.value += 10_000;
            const reported = await until(async () => {
                const transcript = await parentTranscriptText(fixture);
                return transcript.user.some((t) => t.startsWith("[bg-subagent-report] name=bg-1 status=completed"))
                    && transcript.assistant.some((t) => t.includes("收到后台报告"));
            }, 20_000);
            expect(reported).toBe(true);

            const re1 = await fixture.harness.commit(
                (tx: any) => tx.submissionByRequest(fixture.rootId, `${REQUEST_ID}:re1`), CTX,
            );
            expect(re1?.entry).toBeDefined();
            const settled = await fixture.harness.waitForTask(reporterTaskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            releaseGate();
            await fixture.close();
        }
    }, 45_000);

    it("后台交付模式：默认 steer 在主会话当前工具轮后（postTools）立即插入；设为 followUp 则等主会话本轮全部完成（final）再交付", async () => {
        const runScenario = async (mode: "steer" | "followUp"): Promise<{ sawReportBeforeTurnEnd: boolean; totalMainAnswers: number }> => {
            const spy = vi.spyOn(configManager, "getExtensionSetting").mockImplementation((ext, key) =>
                ext === "subagents" && key === "backgroundDeliveryMode" ? mode : undefined);
            let releaseSlowTool: () => void = () => {};
            const slowToolGate = new Promise<void>((resolve) => { releaseSlowTool = resolve; });
            let slowToolStarted!: () => void;
            const slowToolStartedPromise = new Promise<void>((resolve) => { slowToolStarted = resolve; });

            const slowExt = defineExtension({
                name: "test-slow-tool",
                tools: [
                    defineTool({
                        name: "slow_work",
                        description: "simulates ongoing main-session work",
                        parameters: Type.Object({}),
                        async execute() {
                            slowToolStarted();
                            await slowToolGate;
                            return { output: [{ type: "text", text: "slow_work_done" }] };
                        },
                    }),
                ],
            });

            let sawReportBeforeTurnEnd = false;
            let mainAnswers = 0;
            const spawnCall = fauxToolCall("subagent", {
                mode: "background",
                action: "spawn",
                agent: "researcher",
                message: "后台调研任务",
            }, { id: `call-deliv-spawn-${mode}` });
            const slowCall = fauxToolCall("slow_work", {}, { id: `call-deliv-slow-${mode}` });

            const models = createModels();
            const faux = fauxProvider();
            models.setProvider(faux.provider);
            const route: FauxResponseStep = async (request) => {
                const last = request.messages.findLast((m) => m.role !== "system")!;
                const content = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
                const text = content.flatMap((p: { type: string; text?: string }) => p.type === "text" ? [p.text ?? ""] : []).join("");

                if (text.startsWith("Task: 后台调研任务")) {
                    return fauxAssistantMessage([fauxText("后台结论已出。")]);
                }
                if (last.role === "user" && text.includes("开始双阶段主线")) {
                    return fauxAssistantMessage([spawnCall], { stopReason: "toolUse" });
                }
                if (last.role === "toolResult" && (last as { toolName?: string }).toolName === "subagent") {
                    // 主会话不结束，继续干活（调 slow_work）
                    return fauxAssistantMessage([slowCall], { stopReason: "toolUse" });
                }
                if (last.role === "toolResult" && (last as { toolName?: string }).toolName === "slow_work") {
                    // slow_work 结束后没看到 steer 插入的报告 → 说明报告仍在 followUp 排队
                    mainAnswers++;
                    return fauxAssistantMessage([fauxText("主线先完工。")]);
                }
                if (last.role === "user" && text.includes("[bg-subagent-report]")) {
                    const prev = request.messages.filter((m) => m.role !== "system").at(-2);
                    if (prev?.role === "toolResult" && (prev as { toolName?: string }).toolName === "slow_work") {
                        // 紧接在 slow_work 的 toolResult 后（postTools 边界），同一轮内直接看到报告！
                        sawReportBeforeTurnEnd = true;
                    }
                    mainAnswers++;
                    return fauxAssistantMessage([fauxText("已吸收后台报告并收尾。")]);
                }
                return fauxAssistantMessage([fauxText("ok")]);
            };
            faux.setResponses(Array.from({ length: 40 }, () => route));

            const registry = createRegistry();
            registry.install(extension);
            registry.install(slowExt);
            const harness = await Harness.open(new MemoryStorage(), { models, registry, conversationCreated: seedConversationSetup }, CTX);
            try {
                const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
                await root.commit(async (tx) => {
                    (await tx.doc(SeedAgentIdentity)).agentId = "coder";
                }, CTX);

                const sub = await root.submit({ type: "input", content: "开始双阶段主线" }, CTX);
                // 等主会话进入 slow_work 且后台 Reporter 把报告投递进主会话队列（queued）
                await slowToolStartedPromise;
                const queued = await until(async () => {
                    const page = await harness.commit((tx: any) => tx.scanTasks({}, 50), CTX);
                    const rep = page.items.find((t: any) => t.kind === "seed.subagent.bg-reporter");
                    if (!rep) return false;
                    const rec = await harness.commit((tx: any) => tx.submissionByRequest(root.id, `bg-report:${String(rep.id)}`), CTX);
                    return rec?.status === "queued";
                }, 15_000);
                expect(queued).toBe(true);

                // 放行 slow_work，触发 postTools 边界
                releaseSlowTool();
                await sub.wait(CTX);
                await harness.waitForIdle(CTX);

                return { sawReportBeforeTurnEnd, totalMainAnswers: mainAnswers };
            } finally {
                releaseSlowTool();
                spy.mockRestore();
                await harness.close(CTX);
            }
        };

        // steer（默认）：postTools 边界立即插入，主会话在 slow_work 返回后当场看到报告，单轮收尾
        const steerRes = await runScenario("steer");
        expect(steerRes.sawReportBeforeTurnEnd).toBe(true);
        expect(steerRes.totalMainAnswers).toBe(1);

        // followUp（排队等待）：postTools 边界不插入，主会话先答完本轮再开新轮消化报告
        const followUpRes = await runScenario("followUp");
        expect(followUpRes.sawReportBeforeTurnEnd).toBe(false);
        expect(followUpRes.totalMainAnswers).toBe(2);
    }, 30_000);
});

describe("subagents 后台保留键防线（写侧）", () => {
    it("spawn name=__proto__ → 入口拒绝：不走 state.agents 原型 setter（条目丢失+污染原型），也不误读 Object.prototype", async () => {
        // 守卫在 spawn 分支最前、api 未触——空 stub 即可纯单测；
        // 读侧 lookupAgent 已 hasOwn（hasOwn 版另有 200 用例回归面）
        const result = await runBackgroundAction({} as never, BACKGROUND_CONTEXT, {
            parentAgentId: "a",
            parentSession: undefined,
            subagents: [],
            action: "spawn",
            agentId: "researcher",
            name: "__proto__",
            message: "x",
            parentSessionId: "s",
        });
        expect(result.isError).toBe(true);
        expect(result.text).toContain("__proto__");
    });
});

describe("BackgroundReporter report 相首次投递窗口锚回归（停机 ≥2 分钟不跳过首次投递）", () => {
    function makeReportHarness(opts: {
        now: () => number;
        main?: { admit: ReturnType<typeof vi.fn> } | undefined;
        existingRecord?: unknown;
    }) {
        const committed: unknown[] = [];
        const runtime = {
            taskId: 42,
            conversationId: 100 as ConversationId,
            now: opts.now,
            commit: vi.fn(async (fn: (tx: unknown) => unknown) => {
                const next = await fn({
                    submissionByRequest: vi.fn(async () => opts.existingRecord),
                });
                if (next !== undefined) committed.push(next);
            }),
            conversation: vi.fn(async () => opts.main),
        };
        const baseReporter = {
            input: {
                name: "bg-1",
                action: "spawn" as const,
                conversationId: "200",
                subagentId: "researcher",
                message: "调研任务",
                followUp: false,
                parentSessionId: "coder-100",
                task: "调研任务",
            },
            state: {
                checkpoint: {
                    phase: "report" as const,
                    report: "[bg-subagent-report] name=bg-1 status=completed\n结论",
                    reportBody: "结论",
                    status: "completed" as const,
                    requestId: "bg-report:42",
                    attempt: 0,
                    lastAttemptAt: 0,
                },
            },
        };
        return { runtime, baseReporter, committed };
    }

    it("lastAttemptAt=0（deliver 转 report 初始哨兵）：即使停机超 2 分钟恢复，首次进入 report 相仍至少尝试投递一次", async () => {
        const admit = vi.fn(async () => 999);
        // 模拟 deliver 落盘后停机 10 分钟（远超 2 分钟窗口）才恢复进入 report 相
        const now = 1_700_000_000_000 + 10 * 60_000;
        const { runtime, baseReporter, committed } = makeReportHarness({
            now: () => now,
            main: { admit },
        });

        await (BackgroundReporter.definition.phases.report as unknown as (r: unknown, rt: unknown, ctx: Context) => Promise<void>)(
            baseReporter,
            runtime,
            CTX,
        );

        expect(admit).toHaveBeenCalledTimes(1);
        expect(admit).toHaveBeenCalledWith(
            expect.any(Object),
            expect.objectContaining({
                type: "input",
                requestId: "bg-report:42",
                content: baseReporter.state.checkpoint.report,
                notify: { taskId: 42, key: "report-settled:0" },
            }),
        );
        expect(committed.at(-1)).toMatchObject({
            status: "sleeping",
            checkpoint: { phase: "report-settled", requestId: "bg-report:42" },
        });
    });

    it("lastAttemptAt=0 且主会话句柄暂不可达（!main）：首次睡眠落盘 lastAttemptAt=windowAnchor，连续超 2 分钟不可达后才超窗放弃", async () => {
        let clock = 1_700_000_000_000;
        const { runtime, baseReporter, committed } = makeReportHarness({
            now: () => clock,
            main: undefined,
        });
        const runReport = BackgroundReporter.definition.phases.report as unknown as (
            r: unknown,
            rt: unknown,
            ctx: Context,
        ) => Promise<void>;

        // 第一轮：lastAttemptAt=0 → 以当前 clock 起锚并落盘 sleeping，不直接超窗放弃
        await runReport(baseReporter, runtime, CTX);
        expect(committed).toHaveLength(1);
        const firstSleep = committed[0] as {
            status: string;
            checkpoint: { lastAttemptAt: number };
        };
        expect(firstSleep.status).toBe("sleeping");
        expect(firstSleep.checkpoint.lastAttemptAt).toBe(clock);

        // 第二轮：推进 2 分钟+1 秒，沿用已落盘的 lastAttemptAt → 连续无法推进超窗放弃
        clock += 2 * 60_000 + 1_000;
        const nextReporter = {
            ...baseReporter,
            state: { checkpoint: firstSleep.checkpoint },
        };
        await runReport(nextReporter, runtime, CTX);
        expect(committed.at(-1)).toMatchObject({
            status: "terminal",
            outcome: { status: "failed" },
        });
    });
});


describe("native background interaction receipts", () => {
    it("cancels accepted-before-admission input and permits a new explicit send (SQLite)", async () => {
        const dir = seedWorkspace();
        const fixture = await openHarness({
            "fresh input": fauxAssistantMessage([fauxText("fresh answer")]),
            "second input": fauxAssistantMessage([fauxText("second answer")]),
        }, new Promise<void>(() => {}), { sqlite: join(dir, "native.sqlite"), holdText: "hold child" });
        const { harness, rootId } = fixture;
        const sessionId = encodeSessionId("coder", rootId);
        try {
            const ctx = getSubagentContext();
            Object.assign(ctx.sessions, {
                readMeta: (_reader: unknown, cid: ConversationId) => ({ ownerSessionId: String(cid), deleted: false }),
                getOwnerSessionId: (meta: { ownerSessionId: string }) => meta.ownerSessionId,
            });
            Object.assign(ctx.host, { isShuttingDown: () => false });
            Object.assign(ctx.agents, { isExtensionDisabled: () => false });
            const childId = await harness.commit(async tx => {
                const anchor = await tx.createTask(BackgroundAnchor, null, {
                    ownership: { kind: "conversation" }, conversationId: rootId, background: true,
                });
                const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
                Object.assign(await tx.doc(SubagentProfile, child.id), {
                    parentSessionId: sessionId, parentConversationId: String(rootId), parentAgentId: "coder",
                    subagentId: "researcher", slot: "bg:" + String(anchor), name: "Researcher", systemPrompt: "Worker",
                    skills: { type: "none" },
                });
                await configure(tx, child.id, { model: { provider: "faux", modelId: "faux-1" }, instructions: "Worker" });
                (await tx.doc(BackgroundAgents, rootId)).agents.reader = {
                    conversationId: String(child.id), subagentId: "researcher", name: "Researcher", createdAt: Date.now(), reported: [],
                };
                return child.id;
            }, CTX);
            const send = (requestId: string, message: string) => sendInteraction(sessionId, String(childId), { requestId, message, followUp: true });
            const read = (requestId: string) => readInteraction(sessionId, String(childId), requestId);
            const first = await send("stopped", "must never run");
            expect(first).toMatchObject({ ok: true, view: {status: "accepted"} });
            expect(await send("stopped", "must never run")).toEqual(first);
            expect(await harness.commit(tx => tx.submissionByRequest(childId, "bg-ui:stopped"), CTX)).toBeUndefined();
            expect(await stopBackgroundAgent(sessionId, "reader")).toMatchObject({ok: true});
            expect(await read("stopped")).toMatchObject({ok:true, view:{status:"unanswered", reason:"aborted"}});
            expect(await send("stopped", "must never run")).toMatchObject({ok:true, view:{status:"unanswered", reason:"aborted"}});
            expect(await harness.commit(tx => tx.submissionByRequest(childId, "bg-ui:stopped"), CTX)).toBeUndefined();
            expect(await send("fresh", "fresh input")).toMatchObject({ok:true});
            harness.resume();
            expect(await until(async () => {
                const result = await read("fresh");
                return result.ok && result.view.status === "done";
            })).toBe(true);
            expect(await read("fresh")).toMatchObject({ok:true, view:{status:"done", submission:{requestId:"bg-ui:fresh"}}});
            const child = await harness.conversation(childId, CTX);
            const page = await child!.entries({}, 100, undefined, CTX);
            expect(JSON.stringify(page.items)).toContain("fresh answer");
            expect(JSON.stringify(page.items)).not.toContain("must never run");
            // Concurrent UI requests preserve separate native IDs and exact answer entries.
            const results = await Promise.all([send("concurrent1", "fresh input"), send("concurrent2", "second input")]);
            expect(results.every(result => result.ok)).toBe(true);
            expect(await until(async () => {
                const [a,b] = await Promise.all([read("concurrent1"), read("concurrent2")]);
                return a.ok && b.ok && a.view.status === "done" && b.view.status === "done";
            })).toBe(true);
            const [a,b] = await harness.commit(async tx => {
                const first = await tx.submissionByRequest(childId, "bg-ui:concurrent1");
                const second = await tx.submissionByRequest(childId, "bg-ui:concurrent2");
                return [await tx.entry(first!.answer!), await tx.entry(second!.answer!)];
            }, CTX);
            expect(a!.id).not.toBe(b!.id);
            expect(JSON.stringify(a!.model)).toContain("fresh answer");
            expect(JSON.stringify(b!.model)).toContain("second answer");
            const app = createSubagentTraceRoutes();
            const tracePath = `/sessions/${sessionId}/subagents/${childId}`;
            const readTrace = async () => {
                const res = await app.request(tracePath);
                expect(res.status).toBe(200);
                return (await res.json()).payload;
            };
            expect(await until(async () => (await readTrace()).done === true)).toBe(true);
            expect(await readTrace()).toMatchObject({ done: true, turns: 3 });
            expect(getLiveSubagentTraceStatus(sessionId,String(childId))?.turns).toBe(3);
            // A cold/expired cache must yield the same cumulative turns.
            const clock = vi.spyOn(Date,"now").mockReturnValue(Date.now()+31*60_000);
            expect(getLiveSubagentTraceStatus(sessionId,String(childId))).toBeUndefined();
            clock.mockRestore();
            expect(await readTrace()).toMatchObject({ done:true, turns:3 });

            // The second native follow-up is still running when the first reporter settles.
            expect(await send("trace-first","slow first")).toMatchObject({ok:true});
            expect(await until(async()=> (await harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:trace-first"),CTX))?.status==="placed")).toBe(true);
            expect(await send("trace-second","hold child")).toMatchObject({ok:true});
            expect(await until(async()=>{
                const first=await harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:trace-first"),CTX);
                const second=await harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:trace-second"),CTX);
                return first?.status==="done" && second?.status==="placed";
            })).toBe(true);
            await new Promise(resolve=>setTimeout(resolve,150));
            expect(getLiveSubagentTraceStatus(sessionId,String(childId))).toMatchObject({done:false,turns:4});
            expect(await readTrace()).toMatchObject({done:false,turns:4});
            // The HTTP path must not trust an obsolete terminal cache from a prior reporter.
            setLiveSubagentTraceStatus(sessionId,String(childId),{status:"completed",done:true,turns:1});
            expect(await readTrace()).toMatchObject({done:false,status:"running",turns:4});
            setLiveSubagentTraceStatus(sessionId,String(childId),{status:"aborted",done:false,turns:4});
            expect(await readTrace()).toMatchObject({done:false,status:"running",turns:4});
            const list = await app.request(`/sessions/${sessionId}/subagents`);
            expect(list.status).toBe(200);
            expect((await list.json()).payload.subagents).toEqual(expect.arrayContaining([expect.objectContaining({running:true,status:"running"})]));
            expect(await stopBackgroundAgent(sessionId,"reader")).toMatchObject({ok:true});
            expect(await until(async() => (await readTrace()).done === true)).toBe(true);


            // Stop after an input is actually placed must abort the native run.
            expect(await send("placed", "hold child")).toMatchObject({ok:true});
            expect(await until(async () => (await read("placed")).ok &&
                (await harness.commit(tx => tx.submissionByRequest(childId, "bg-ui:placed"), CTX))?.status === "placed")).toBe(true);
            expect(await stopBackgroundAgent(sessionId, "reader")).toMatchObject({ok:true});
            expect(await until(async () => {
                const receipt = await read("placed");
                return receipt.ok && receipt.view.status === "unanswered";
            })).toBe(true);
            expect(await read("placed")).toMatchObject({ok:true, view:{status:"unanswered", submission:{reason:"aborted"}}});
            // Scheduler is active: let native admission and stop race deliberately.
            for (let i=0;i<3;i++) {
                const requestId="race"+i;
                expect(await send(requestId,"hold child")).toMatchObject({ok:true});
                expect(await stopBackgroundAgent(sessionId,"reader")).toMatchObject({ok:true});
                expect(await until(async()=>{
                    const result=await read(requestId);
                    return result.ok&&result.view.status==="unanswered";
                })).toBe(true);
                const native=await harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:"+requestId),CTX);
                if (native) expect(native).toMatchObject({status:"unanswered",reason:"aborted"});
            }


            // The parent dock moving to a different branch cannot grant send rights.
            const other = await harness.createConversation({ownership:{kind:"ownerless"}, agent:{model:{provider:"faux",modelId:"faux-1"}}}, CTX);
            const currentLease = ctx.sessions.withDockedBranchDocs;
            Object.assign(ctx.sessions, {
                withDockedBranchDocs: async (_id: string, cb: (h: Harness, id: ConversationId) => unknown) => cb(harness, other.id),
            });
            expect(await read("fresh")).toMatchObject({ok:true,view:{canSend:false,status:"done"}});
            expect(await send("wrong-branch", "not authorized")).toMatchObject({ok:false,status:409});
            Object.assign(ctx.sessions,{withDockedBranchDocs:currentLease});
            // Simulate a deleted/recreated Agent DB between preflight and admission;
            // a different Harness can contain numerically identical conversation IDs.
            const sameIds = await openHarness({}, undefined, {sqlite:join(dir,"replacement.sqlite")});
            try {
                expect(sameIds.rootId).toBe(rootId);
                await sameIds.harness.commit(async tx => {
                    const anchor = await tx.createTask(BackgroundAnchor, null, {ownership:{kind:"conversation"},conversationId:rootId,background:true});
                    const child = await tx.createConversation({ownership:{kind:"task",taskId:anchor}});
                    expect(child.id).toBe(childId);
                    Object.assign(await tx.doc(SubagentProfile,child.id), {
                        parentSessionId:sessionId,parentConversationId:String(rootId),parentAgentId:"coder",
                        subagentId:"researcher",slot:"bg:"+String(anchor),name:"Researcher",systemPrompt:"New worker",
                        skills:{type:"none"},
                    });
                    (await tx.doc(BackgroundAgents,rootId)).agents.reader = {
                        conversationId:String(child.id),subagentId:"researcher",name:"Researcher",createdAt:Date.now(),reported:[],
                    };
                },CTX);
                let leases=0;
                Object.assign(ctx.sessions,{
                    withDockedBranchDocs: async (_id:string, cb:(h:Harness,id:ConversationId)=>unknown) => cb(++leases===1?harness:sameIds.harness,rootId),
                });
                expect(await send("old-db","do not send to replacement")).toMatchObject({ok:false,status:409});
                expect(await sameIds.harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:old-db"),CTX)).toBeUndefined();
                expect(await sameIds.harness.commit(async tx=>(await tx.scanTasks({conversationId:rootId,kind:BackgroundReporter.definition.name},10)).items,CTX)).toHaveLength(0);
            } finally {
                await sameIds.close();
            }
        } finally {
            await fixture.close();
            rmSync(dir,{recursive:true,force:true});
        }
    }, 20_000);
    it("resumes a sleeping native report after reopening SQLite without replaying the child", async () => {
        const dir = seedWorkspace();
        const db = join(dir, "restart.sqlite");
        let fixture = await openHarness({"child once":fauxAssistantMessage([fauxText("only one answer")])},
            new Promise<void>(()=>{}), {sqlite:db,holdText:"hold parent"});
        const rootId=fixture.rootId;
        const sessionId=encodeSessionId("coder",rootId);
        const ctx=getSubagentContext();
        Object.assign(ctx.sessions,{
            readMeta:(_reader:unknown,cid:ConversationId)=>({ownerSessionId:String(cid),deleted:false}),
            getOwnerSessionId:(meta:{ownerSessionId:string})=>meta.ownerSessionId,
        });
        Object.assign(ctx.host,{isShuttingDown:()=>false});
        Object.assign(ctx.agents,{isExtensionDisabled:()=>false});
        const mode = vi.spyOn(configManager,"getExtensionSetting").mockImplementation((_ext,key)=>key==="backgroundDeliveryMode"?"followUp":undefined);
        try {
            const root=await fixture.harness.conversation(rootId,CTX);
            const childId=await fixture.harness.commit(async tx=>{
                const anchor=await tx.createTask(BackgroundAnchor,null,{ownership:{kind:"conversation"},conversationId:rootId,background:true});
                const child=await tx.createConversation({ownership:{kind:"task",taskId:anchor}});
                Object.assign(await tx.doc(SubagentProfile,child.id),{
                    parentSessionId:sessionId,parentConversationId:String(rootId),parentAgentId:"coder",
                    subagentId:"researcher",slot:"bg:"+String(anchor),name:"Researcher",systemPrompt:"Worker",skills:{type:"none"},
                });
                await configure(tx,child.id,{model:{provider:"faux",modelId:"faux-1"},instructions:"Worker"});
                (await tx.doc(BackgroundAgents,rootId)).agents.reader={
                    conversationId:String(child.id),subagentId:"researcher",name:"Researcher",createdAt:Date.now(),reported:[],
                };
                return child.id;
            },CTX);
            const parentHeld=await root!.submit({type:"input",content:"hold parent",requestId:"parent-held"},CTX);
            expect(parentHeld).toBeDefined();
            expect(await until(async()=> (await fixture.harness.commit(tx=>tx.submissionByRequest(rootId,"parent-held"),CTX))?.status==="placed")).toBe(true);
            const accepted=await sendInteraction(sessionId,String(childId),{message:"child once",requestId:"restart",followUp:true});
            expect(accepted).toMatchObject({ok:true,view:{reporterId:expect.any(String)}});
            if (!accepted.ok) throw new Error("registration failed");
            const reporterId=Number(accepted.view.reporterId) as any;
            expect(await until(async()=>{
                const task=await fixture.harness.getTask(reporterId,CTX);
                return task?.state.status==="sleeping"&&(task.state.checkpoint as {phase?:string})?.phase==="report-settled";
            })).toBe(true);
            const before=await fixture.harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:restart"),CTX);
            expect(before?.status).toBe("done");
            await fixture.close();
            fixture=await openHarness({},undefined,{sqlite:db});
            fixture.harness.resume();
            expect(await until(async()=>(await fixture.harness.getTask(reporterId,CTX))?.state.status==="terminal")).toBe(true);
            const after=await fixture.harness.commit(tx=>tx.submissionByRequest(childId,"bg-ui:restart"),CTX);
            expect(after).toEqual(before);
            const transcript=await parentTranscriptText(fixture);
            expect(transcript.user.filter(content=>content.includes("[bg-subagent-report]") && content.includes("only one answer"))).toHaveLength(1);
            expect((await fixture.harness.getTask(reporterId,CTX))?.state).toMatchObject({status:"terminal",outcome:{status:"completed"}});
        } finally {
            mode.mockRestore();
            await fixture.close();
            rmSync(dir,{recursive:true,force:true});
        }
    },20_000);

});
