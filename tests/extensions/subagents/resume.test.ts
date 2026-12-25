/**
 * subagents 恢复续跑（action:"resume"）集成测试：真实 Harness + MemoryStorage +
 * faux provider（foreground.test.ts 同构夹具）。
 *
 * 断言面：
 * - 清单：{action:"resume"} 无参列出当前主会话名下中断态子代理（含子会话 id / 错误原文），
 *   且清单本身不产生新会话；
 * - 按名恢复：fork 源子会话 → 新子会话承接完整历史（resumedFrom 链 + 原 Task 可见 +
 *   防递归工具集继承）→ 续跑回答回流父会话；runs.jsonl 留 resumed/终态记录；
 * - 放宽面：已完成的子代理（含无输出）也出现在清单里，支持按名/按 session + message
 *   追问继续（不加「中断」前缀）；被续跑过的源保留在清单并标明血缘；分支隔离排除兄弟分支。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@seedagent/sdk";
import { setSubagentContext } from "@/extensions/subagents/ctx.js";
import { getSubagentContext } from "@/extensions/subagents/ctx.js";
import { installTestPool } from "./model-pool-fixture.js";

const { getAgentMock } = vi.hoisted(() => ({ getAgentMock: vi.fn() }));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep, FauxModelDefinition } from "@earendil-works/pi-ai/providers/faux";
import {
    configure,
    createRegistry,
    defineDoc,
    Harness,
    MemoryStorage,
    AgentDoc,
    type ConversationId,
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

function pinResourceLayer(): void {}

const SeedMeta = defineDoc<{ ownerSessionId?: string | number }>({
    kind: "seed.meta",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({}),
    checkpointWhen: () => false,
});

const seedConversationSetup = async (
    tx: { doc: (t: unknown, id?: unknown) => Promise<{ ownerSessionId?: string | number; agentId?: string }> },
    info: { id: ConversationId; parent?: { conversationId: ConversationId }; owner?: { conversationId: ConversationId } },
) => {
    if (info.parent !== undefined) return;
    const myMeta = await tx.doc(SeedMeta, info.id);
    myMeta.ownerSessionId = String(info.id);
};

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
            resolveSessionScopeId: async (
                api: { snapshot: (t: unknown, id?: unknown, c?: unknown) => Promise<{ ownerSessionId?: string | number } | undefined> },
                convId: unknown,
                c?: unknown,
            ) => {
                const meta = await api.snapshot(SeedMeta, convId, c);
                return meta?.ownerSessionId !== undefined ? Number(meta.ownerSessionId) : convId;
            },
            readMeta: async (
                tx: { doc: (t: unknown, id?: unknown) => Promise<{ ownerSessionId?: string | number } | undefined>; snapshot?: (t: unknown, id?: unknown, c?: unknown) => Promise<{ ownerSessionId?: string | number } | undefined> },
                convId: unknown,
                c?: unknown,
            ) => (tx.snapshot ? tx.snapshot(SeedMeta, convId, c) : tx.doc(SeedMeta, convId)),
        },
        events: { emit: vi.fn(), broadcast: vi.fn() },
        host: { contracts: { getNoSubsessionExtensionIds: () => ["subagents"] } },
        config: { get: () => ({}), update: vi.fn(), host: () => ({ disabledExtensions: [] }) },
    } as unknown as ExtensionContext);
});

import { extension } from "@/extensions/subagents/index.js";
import { BackgroundAgents, SubagentProfile } from "@/extensions/subagents/subagent-docs.js";

const CTX: Context = BACKGROUND_CONTEXT;

function seedWorkspace(): string {
    const root = mkdtempSync(join(tmpdir(), "seedagent-resume-"));
    state.dataRoot = root;
    const subagentsDir = join(root, "agents", "coder", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    // agentConfigLoader 读 JSON（save 面 JSON.stringify）；空配置足够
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
    // 全局层技能（inherit 策略的可见面）：round 1 时只有 alpha
    const skillMd = (name: string, description: string): string =>
        `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name} body\n`;
    mkdirSync(join(root, "skills", "alpha"), { recursive: true });
    writeFileSync(join(root, "skills", "alpha", "SKILL.md"), skillMd("alpha", "alpha skill"), "utf8");
    return root;
}

interface Fixture {
    faux: ReturnType<typeof fauxProvider>;
    worker: ReturnType<typeof fauxProvider>;
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    close: () => Promise<void>;
}

async function openHarness(responses: FauxResponseStep[], fauxModels?: FauxModelDefinition[]): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider(fauxModels ? { models: fauxModels } : {});
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    // 模型池用例的第二个提供商（worker/x/y）；其余用例不会请求它
    const worker = fauxProvider({ provider: "worker", api: "worker-api", models: [{ id: "x/y" }] });
    models.setProvider(worker.provider);

    const registry = createRegistry();
    registry.install(extension);

    // 关闭引擎层重试（默认 3 次 + 指数退避会把 e2e 拖到分钟级）：恢复语义的被测面
    // 是「中断后可 fork 续跑」，不是重试策略本身。
    const harness = await Harness.open(new MemoryStorage(), {
        models, registry,
        settings: { retry: { enabled: false } },
        // 生产 wiring 对位（agent-engine-pool）：子会话的 seed.meta.ownerSessionId
        // 由该钩子落位，instructions 运行时段的源链锚点依赖它
        conversationCreated: seedConversationSetup,
    }, CTX);
    const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    await root.commit(async (tx) => {
        (await tx.doc(SeedAgentIdentity)).agentId = "coder";
    }, CTX);
    return {
        faux,
        worker,
        harness,
        rootId: root.id,
        close: async () => { await harness.close(CTX); },
    };
}

/** 根之外的会话（子代理子会话/fork 副本）。 */
async function listNonRootConversations(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<ConversationId[]> {
    return harness.commit(async (tx) => {
        const page = await tx.scanConversations({}, 50);
        return page.items.filter((c) => String(c.id) !== String(rootId)).map((c) => c.id);
    }, CTX);
}

/** 父会话 transcript 里的 toolResult 消息（按 toolName 过滤）。 */
async function readToolResults(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<Array<{ toolName?: string; isError?: boolean; text: string; details?: unknown }>> {
    const conv = (await harness.conversation(rootId, CTX))!;
    const page = await conv.entries({}, 50, undefined, CTX);
    return page.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
        m.role === "toolResult"
            ? [{
                toolName: m.toolName as string | undefined,
                isError: m.isError as boolean | undefined,
                text: (m.content as Array<{ type: string; text?: string }>)
                    .filter((c) => c.type === "text")
                    .map((c) => c.text ?? "")
                    .join("\n"),
                details: m.details as unknown,
            }]
            : []));
}

/** 会话内按文本找 assistant 消息（resume 断言的续跑轮定位器：fork 继承完整
 *  历史，中断前的失败 assistant 也在场，不能按位置取）。 */
async function findAssistantByText(
    harness: InstanceType<typeof Harness>,
    convId: ConversationId,
    needle: string,
): Promise<{ model?: string; provider?: string } | undefined> {
    const conv = (await harness.conversation(convId, CTX))!;
    const page = await conv.entries({}, 50, undefined, CTX);
    return page.items.flatMap((e) => e.model ?? []).find((m: any) => {
        if (m.role !== "assistant") return false;
        const text = typeof m.content === "string" ? m.content
            : (Array.isArray(m.content) ? m.content : [])
                .filter((c: any) => c.type === "text").map((c: any) => c.text ?? "").join("");
        return text.includes(needle);
    }) as { model?: string; provider?: string } | undefined;
}

describe("subagents 恢复续跑（action:\"resume\"）", () => {
    let dataRoot = "";

    beforeEach(() => {
        getAgentMock.mockReturnValue(undefined);
        dataRoot = seedWorkspace();
        pinResourceLayer();
    });

    afterEach(async () => {
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-resume-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("无参 resume：列出中断态子代理（含子会话 id 与错误原文），且不产生新会话", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-a1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ]);
        try {
            const submission = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX);
            expect((await submission.wait(CTX)).status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            const before = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(before).toHaveLength(1);
            const childId = before[0];

            // 第二轮：无参 resume → 清单
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-a2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("已获知候选清单")]),
            ]);
            const submission2 = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX);
            expect((await submission2.wait(CTX)).status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            const results = await readToolResults(fixture.harness, fixture.rootId);
            const listing = results.find((r) => r.toolName === "subagent" && r.text.includes("可恢复的子代理"));
            expect(listing).toBeDefined();
            expect(listing!.isError).toBe(false);
            expect(listing!.text).toContain(String(childId));
            expect(listing!.text).toContain('agent="researcher"');
            expect(listing!.text).toContain("429 too many requests");
            expect(listing!.text).toContain("找三个质数");

            // 前台 spawn 失败输出也附带 session=<childId>，方便模型一跳续跑
            const spawnResult = results.find((r) => r.toolName === "subagent" && r.isError === true);
            expect(spawnResult?.text).toContain(`session=${childId}`);

            // 清单是只读面：不产生新会话
            const after = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(after).toHaveLength(1);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("按名恢复：fork 承接完整历史并续跑，回答回流父会话，runs.jsonl 留 resumed 记录", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-b1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 创建时定格的 instructions：技能索引含 alpha（插种有效性自证——若
            // ResourceLayer 在本测试环境缺席，此处先红，避免后续断言假绿）
            const sourceAgent = await (await fixture.harness.conversation(sourceId, CTX))!.agent(CTX);
            expect(sourceAgent.instructions).toContain("<name>alpha</name>");

            // 技能漂移：中断到恢复之间父 agent 技能换血（alpha → beta），resume
            // 边界必须重取快照，fork 的 instructions 不能还是创建时的旧索引
            rmSync(join(state.dataRoot, "skills", "alpha"), { recursive: true, force: true });
            mkdirSync(join(state.dataRoot, "skills", "beta"), { recursive: true });
            writeFileSync(
                join(state.dataRoot, "skills", "beta", "SKILL.md"),
                "---\nname: beta\ndescription: beta skill\n---\n\n# beta body\n",
                "utf8",
            );

            // 第二轮：按名恢复 → fork 内续跑 → 父会话收尾
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "researcher" }, { id: "call-b2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("已从中断处继续，剩余部分完成。")]),
                fauxAssistantMessage([fauxText("父：续跑结果已收到")]),
            ]);
            const submission2 = await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX);
            expect((await submission2.wait(CTX)).status).toBe("done");
            await fixture.harness.waitForIdle(CTX);

            // 源 + fork 两个子会话
            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;

            // fork profile：续跑链 + 子代理身份
            const profile = await fixture.harness.snapshot(SubagentProfile, forkId, CTX);
            expect(profile?.resumedFrom).toBe(String(sourceId));
            expect(profile?.subagentId).toBe("researcher");
            expect(profile?.parentAgentId).toBe("coder");
            expect((profile?.slot ?? "").startsWith("resume:")).toBe(true);

            // fork 承接完整历史：原 Task 用户消息在场 + 续跑提示词在场 + 新回答在场
            const forkConv = (await fixture.harness.conversation(forkId, CTX))!;
            const page = await forkConv.entries({}, 50, undefined, CTX);
            const messages = page.items.flatMap((e) => e.model ?? []) as any[];
            const userTexts = messages.filter((m) => m.role === "user").map((m) =>
                typeof m.content === "string" ? m.content : (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""));
            expect(userTexts.some((t) => t.includes("找三个质数"))).toBe(true);
            expect(userTexts.some((t) => t.includes("中断"))).toBe(true);
            const assistantTexts = messages.filter((m) => m.role === "assistant").flatMap((m) =>
                (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? ""));
            expect(assistantTexts.join("\n")).toContain("已从中断处继续，剩余部分完成。");

            // 防递随 fork 继承：工具集仍不含 subagent；扩展集仍无 subagents（黑名单随 fork 扩展集继承）
            const forkAgent = await forkConv.agent(CTX);
            expect(forkAgent.tools.map((t) => t.name)).not.toContain("subagent");
            expect(forkAgent.extensions.map((e) => e.name)).not.toContain("subagents");
            // instructions 随 resume 重写（2026-11 重构）：SYSTEM 正文仍在，技能索引
            // 为 resume 边界新快照（beta 非 alpha），运行时段锚源链 id（fork:"current"
            // 复制的 seed.meta.ownerSessionId 保持源锚点，非 fork id）
            expect(forkAgent.instructions).toContain("meticulous researcher");
            expect(forkAgent.instructions).toContain("<name>beta</name>");
            expect(forkAgent.instructions).not.toContain("alpha");
            expect(forkAgent.instructions).toContain(String(sourceId));
            expect(forkAgent.instructions).not.toContain(String(forkId));

            // 父会话工具结果：非 error，携带 fork 输出与恢复来源
            const results = await readToolResults(fixture.harness, fixture.rootId);
            const resumeResult = results.find((r) => r.toolName === "subagent" && r.text.includes("已从中断处继续"));
            expect(resumeResult).toBeDefined();
            expect(resumeResult!.isError).toBe(false);
            expect(resumeResult!.text).toContain(String(sourceId));

            // 终态 details.results：resume「查看轨迹」眼睛入口数据源（客户端判据
            // results[].subagentSessionId → 卡上眼睛/抽屉 tab；status 与卡文本同源）。
            // subagentSessionId = fork 新子会话 id（续跑承接方，非源会话 id）。
            // 对齐前台/后台 send/stop/status 的同型守门
            const resumeResults = (resumeResult!.details as { results?: Array<Record<string, unknown>> } | undefined)?.results ?? [];
            expect(resumeResults).toHaveLength(1);
            expect(resumeResults[0]).toMatchObject({ subagentSessionId: String(forkId), status: "completed", resumedFrom: String(sourceId) });
            // 语义收敛：mode 只有 foreground/background，resume 只是 action（参数面/details 面/文案同步）
            expect(resumeResult!.details).toMatchObject({ mode: "foreground", action: "resume" });

            // 父会话最终输出包含续跑回答
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            const rootPage = await rootConv.entries({}, 50, undefined, CTX);
            const rootTexts = rootPage.items.flatMap((e) => (e.model ?? []).flatMap((m: any) =>
                m.role === "assistant" ? (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "") : []));
            expect(rootTexts.join("\n")).toContain("父：续跑结果已收到");

            // F18a：durable SQLite 为唯一权威源（SubagentProfile.resumedFrom + fork entries），
            // 不再双写 DATA_DIR/subagents/ 下的 runs.jsonl 与 v4 轨迹侧车
            const forkProfile = await fixture.harness.snapshot(SubagentProfile, forkId, CTX);
            expect(forkProfile?.resumedFrom).toBe(String(sourceId));
            const forkPage = await forkConv.entries({}, 50, undefined, CTX);
            expect(forkPage.items.length).toBeGreaterThanOrEqual(2);
            expect(existsSync(join(state.dataRoot, "subagents"))).toBe(false);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("放宽面：已完成的子代理可按名 + message 追问继续（透传消息，不加中断前缀），且返回带 session=<id>", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-c1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("2, 3, and 5.")]),
            fauxAssistantMessage([fauxText("收到成功")]),
        ]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 前台成功返回文本也带 session=<sourceId>
            const firstResults = await readToolResults(fixture.harness, fixture.rootId);
            const spawnRes = firstResults.find((r) => r.toolName === "subagent" && r.text.includes("2, 3, and 5."));
            expect(spawnRes?.text).toContain(`session=${sourceId}`);

            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "researcher", message: "再补充两个更大的质数" }, { id: "call-c2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("7 和 11。")]),
                fauxAssistantMessage([fauxText("收到追问结果")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "追问子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;

            // fork 里的续跑用户消息应直接是追问内容，不应硬塞「你之前的执行已中断」
            const forkConv = (await fixture.harness.conversation(forkId, CTX))!;
            const page = await forkConv.entries({}, 50, undefined, CTX);
            const userTexts = page.items.flatMap((e) => e.model ?? [])
                .filter((m: any) => m.role === "user")
                .map((m: any) => typeof m.content === "string"
                    ? m.content
                    : (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""));
            expect(userTexts.some((t) => t === "再补充两个更大的质数")).toBe(true);
            expect(userTexts.some((t) => t.includes("你之前的执行已中断"))).toBe(false);

            const results = await readToolResults(fixture.harness, fixture.rootId);
            const resumeRes = results.find((r) => r.toolName === "subagent" && r.text.includes("7 和 11"));
            expect(resumeRes).toBeDefined();
            expect(resumeRes!.isError).toBe(false);
            expect(resumeRes!.text).toContain(`session=${forkId}`);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("放宽面：已完成但无输出的子代理出现在清单并标「无输出」，无参催办可按 session 续跑且保留续跑链", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "排查问题" }, { id: "call-d1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("")]),
            fauxAssistantMessage([fauxText("收到空输出")]),
        ]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const childId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 先查清单：应能看到 completed（已完成（无输出））
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-d2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("已查清单")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "列出子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const listResults = await readToolResults(fixture.harness, fixture.rootId);
            const listing1 = listResults.find((r) => r.toolName === "subagent" && r.text.includes("可恢复的子代理"));
            expect(listing1?.text).toContain(`session=${childId}`);
            expect(listing1?.text).toContain("状态=completed（已完成（无输出））");

            // 按 session 无 message 催办续跑 → 走默认催办词
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(childId) }, { id: "call-d3" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("补交完整结论。")]),
                fauxAssistantMessage([fauxText("收到补交结论")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "催办子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(childId))!;

            // 再查清单：源会话不再被隐藏，且标出续跑链（已被续跑 / 续跑自）
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-d4" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("已查链")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "再列出子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const allResults = await readToolResults(fixture.harness, fixture.rootId);
            // conv.entries() 按倒序返回（最新在前），取第一条即最新的清单调用结果
            const listing2 = allResults.find((r) => r.toolName === "subagent" && r.text.includes("可恢复的子代理"));
            expect(listing2?.text).toContain(`session=${childId}`);
            expect(listing2?.text).toContain(`已被续跑=${forkId}`);
            expect(listing2?.text).toContain(`session=${forkId}`);
            expect(listing2?.text).toContain(`续跑自=${childId}`);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("分支隔离：清单显示祖先分支与当前分支的子代理，排除其他兄弟分支的子代理", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "祖先分支任务" }, { id: "call-br1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("祖先产出")]),
            fauxAssistantMessage([fauxText("祖先收尾")]),
        ]);
        try {
            // 在主干（rootId）跑一个子代理
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await rootConv.submit({ type: "input", content: "祖先轮" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const ancestorChildId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 在当前最新条目处 fork 出分支 B（entries() 按倒序返回，items[0] 为最新条目）
            const rootPage = await rootConv.entries({}, 50, undefined, CTX);
            const forkEntryId = rootPage.items[0]!.id;
            const branchBId: ConversationId = await fixture.harness.commit(async (tx) => {
                const forked = await tx.forkConversation(fixture.rootId, forkEntryId, { ownership: { kind: "ownerless" } });
                return forked.id;
            }, CTX);

            // 继续在主干（兄弟分支 A）跑一个新子代理
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "兄弟分支A任务" }, { id: "call-br2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("兄弟A产出")]),
                fauxAssistantMessage([fauxText("兄弟A收尾")]),
            ]);
            await rootConv.submit({ type: "input", content: "兄弟A轮" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const allNonRootAfterA = await fixture.harness.commit(async (tx) => {
                const page = await tx.scanConversations({}, 50);
                return page.items
                    .filter((c) => String(c.id) !== String(fixture.rootId) && String(c.id) !== String(branchBId))
                    .map((c) => c.id);
            }, CTX);
            const siblingAChildId = allNonRootAfterA.find((id) => String(id) !== String(ancestorChildId))!;

            // 在分支 B 里查清单：应看到祖先子代理，看不到兄弟分支 A 的子代理
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-br3" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("分支B清单已查")]),
            ]);
            const branchBConv = (await fixture.harness.conversation(branchBId, CTX))!;
            await branchBConv.submit({ type: "input", content: "查分支B子代理" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const bResults = await readToolResults(fixture.harness, branchBId);
            const bListing = bResults.find((r) => r.toolName === "subagent" && r.text.includes("可恢复的子代理"));
            expect(bListing).toBeDefined();
            expect(bListing!.text).toContain(`session=${ancestorChildId}`);
            expect(bListing!.text).not.toContain(`session=${siblingAChildId}`);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("拒绝面：跨主会话的子会话按 session 直呼 → 「不属于当前主会话」报错", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "别的会话的任务" }, { id: "call-e1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("B 会话收尾")]),
        ]);
        try {
            // 构造第二个「主会话」B（ownerless 独立会话 + 身份 + subagents 扩展），
            // 在其中跑一次失败委派
            const sessionB: ConversationId = await fixture.harness.commit(async (tx) => {
                const conv = await tx.createConversation({ ownership: { kind: "ownerless" } });
                await configure(tx, conv.id, { extensions: [extension], model: { provider: "faux", modelId: "faux-1" } });
                (await tx.doc(SeedAgentIdentity, conv.id)).agentId = "coder";
                return conv.id;
            }, CTX);
            await (await fixture.harness.conversation(sessionB, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            // B 名下的子会话（根与会话 B 之外，且不属于 root）
            const bChild: ConversationId = await fixture.harness.commit(async (tx) => {
                const page = await tx.scanConversations({}, 50);
                const foreign = page.items.filter((c) => String(c.id) !== String(fixture.rootId) && String(c.id) !== String(sessionB));
                expect(foreign).toHaveLength(1);
                return foreign[0].id;
            }, CTX);

            // 主会话（root）内按 session 直呼跨会话子代理 → 拒绝
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(bChild) }, { id: "call-e2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("收到拒绝")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const results = await readToolResults(fixture.harness, fixture.rootId);
            const refusal = results.find((r) => r.toolName === "subagent" && r.isError === true && r.text.includes("不属于当前主会话"));
            expect(refusal).toBeDefined();
            // 未产生 fork：根/会话 B/B 的子会话之外无新会话
            const forkCount: number = await fixture.harness.commit(async (tx) => {
                const page = await tx.scanConversations({}, 50);
                return page.items.filter((c) => String(c.id) !== String(fixture.rootId) && String(c.id) !== String(sessionB) && String(c.id) !== String(bChild)).length;
            }, CTX);
            expect(forkCount).toBe(0);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("拒绝面：后台注册表在册的子会话按 session 直呼 → 「后台工人会话」报错（防双轨 fork）", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-g1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            // 模拟后台注册表在册：该子会话被登记为后台工人
            const childId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0]!;
            await fixture.harness.commit(async (tx) => {
                const doc = await tx.doc(BackgroundAgents, fixture.rootId);
                doc.agents["bg-x"] = {
                    conversationId: String(childId),
                    subagentId: "researcher",
                    name: "bg-x",
                    createdAt: Date.now(),
                };
                return undefined;
            }, CTX);

            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(childId) }, { id: "call-g2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("收到拒绝")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const results = await readToolResults(fixture.harness, fixture.rootId);
            const refusal = results.find((r) => r.toolName === "subagent" && r.isError === true && r.text.includes("后台工人会话"));
            expect(refusal).toBeDefined();
            // 未产生 fork：仍只有原 child 一个非根会话
            expect(await listNonRootConversations(fixture.harness, fixture.rootId)).toHaveLength(1);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("resume 沿用源子会话当前配置：中断后主人改了模型/档位 → fork 与续跑请求用改后的值", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-f1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ], [{ id: "faux-1" }, { id: "faux-2" }]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 中断后主人改源子会话的模型/档位（PUT config 语义 = configure 源子会话）
            await fixture.harness.commit(async (tx) => {
                await configure(tx, sourceId, { model: { provider: "faux", modelId: "faux-2" }, thinkingLevel: "low" });
            }, CTX);

            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "researcher" }, { id: "call-f2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("已用改后的模型续跑完成。")]),
                fauxAssistantMessage([fauxText("父：续跑结果已收到")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;

            // fork 的 pi.agent = 主人改后的源配置（fork 自带的 asOf 副本不含中断后
            // 的改动，靠提交内整份复制带上）
            const forkAgentState = await fixture.harness.snapshot(AgentDoc, forkId, CTX);
            expect(forkAgentState?.model?.modelId).toBe("faux-2");
            expect(forkAgentState?.thinkingLevel).toBe("low");

            // 续跑请求确实跑在改后的模型上（assistant 消息的 model 由引擎按请求模型戳记）
            const continuation = await findAssistantByText(fixture.harness, forkId, "已用改后的模型续跑完成");
            expect(continuation?.model).toBe("faux-2");

            // instructions 仍在 resume 边界刷新（沿用配置不豁免身份提示词重写）
            const forkAgent = await (await fixture.harness.conversation(forkId, CTX))!.agent(CTX);
            expect(forkAgent.instructions).toContain("meticulous researcher");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("改 .md 与切换主会话模型不影响 resume：fork 配置等于源子会话配置", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "找三个质数" }, { id: "call-g1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ], [{ id: "faux-1" }, { id: "faux-2" }]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];
            // 源子会话当前配置基准（snapshot 是脱离值，跨提交可读）
            const src = await fixture.harness.snapshot(AgentDoc, sourceId, CTX);

            // 两路旧推导源都改掉：.md 换模型/降档 + 主会话 /model 切换（换模型 + 升档）
            writeFileSync(join(dataRoot, "agents", "coder", "subagents", "researcher.md"), [
                "---",
                "id: researcher",
                "name: Researcher",
                "description: Finds facts",
                "provider: faux",
                "model: faux-2",
                "thinkingLevel: low",
                "tools:",
                "  type: inherit",
                "skills:",
                "  type: inherit",
                "---",
                "",
                "You are a meticulous researcher. Answer concisely.",
                "",
            ].join("\n"), "utf8");
            await fixture.harness.commit(async (tx) => {
                await configure(tx, fixture.rootId, { model: { provider: "faux", modelId: "faux-2" }, thinkingLevel: "max" });
            }, CTX);

            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "researcher" }, { id: "call-g2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("仍按源子会话配置续跑完成。")]),
                fauxAssistantMessage([fauxText("父：续跑结果已收到")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;

            // fork 的 pi.agent = 源子会话当前配置（.md 与主会话切换都不再影响 resume）
            const forkAgentState = await fixture.harness.snapshot(AgentDoc, forkId, CTX);
            expect(forkAgentState?.model?.modelId).toBe(src?.model?.modelId); // "faux-1"
            expect(forkAgentState?.thinkingLevel).toBe(src?.thinkingLevel);

            // 续跑请求仍跑在源模型上
            const continuation = await findAssistantByText(fixture.harness, forkId, "仍按源子会话配置续跑完成");
            expect(continuation?.model).toBe("faux-1");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("动态子代理：创建时的 thinkingLevel 跨 resume 保留（不回落父会话档位）", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: { name: "temp_worker", systemPrompt: "你是临时工", thinkingLevel: "high" }, message: "临时任务" }, { id: "call-h1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
            fauxAssistantMessage([fauxText("收到失败")]),
        ], [{ id: "faux-1" }, { id: "faux-2" }]);
        try {
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];

            // 创建档位 high 已定格在源子会话 pi.agent（SubagentProfile 不存档位，
            // 旧实现 resume 重推导时只能回落父会话档位）
            const sourceAgentState = await fixture.harness.snapshot(AgentDoc, sourceId, CTX);
            expect(sourceAgentState?.thinkingLevel).toBe("high");

            // 主会话档位切到 max 后按名恢复：fork 必须仍是 high
            await fixture.harness.commit(async (tx) => {
                await configure(tx, fixture.rootId, { thinkingLevel: "max" });
            }, CTX);
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "temp_worker" }, { id: "call-h2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("档位保留续跑完成。")]),
                fauxAssistantMessage([fauxText("父：续跑结果已收到")]),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;

            const forkAgentState = await fixture.harness.snapshot(AgentDoc, forkId, CTX);
            expect(forkAgentState?.thinkingLevel).toBe("high");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("动态子代理：池别名改绑并撤销旧模型授权后 resume，仍按源子会话模型续跑且不重新选模", async () => {
        const ctx = getSubagentContext();
        const previous = { models: ctx.models, config: ctx.config };
        installTestPool();
        let fixture: Fixture | undefined;
        try {
            fixture = await openHarness([
                fauxAssistantMessage([fauxToolCall("subagent", { agent: { name: "pool_worker", systemPrompt: "test", model: "Dev" }, message: "池内任务" }, { id: "call-p1" })], { stopReason: "toolUse" }),
                fauxAssistantMessage(fauxText("收到失败")),
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", agent: "pool_worker" }, { id: "call-p2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage(fauxText("父：续跑结果已收到")),
            ]);
            fixture.worker.setResponses([
                fauxAssistantMessage([fauxText("(未产出)")], { stopReason: "error", errorMessage: "429 too many requests" }),
                fauxAssistantMessage(fauxText("按源模型续跑完成。")),
            ]);
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "委派任务" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0];
            expect((await fixture.harness.snapshot(AgentDoc, sourceId, CTX))?.model).toMatchObject({ provider: "worker", modelId: "x/y" });

            // 别名 Dev 改绑到另一个模型，且 x/y 不再授权：resume 若重新解析就会失败或换模
            Object.assign(ctx, {
                models: { ...ctx.models, listAuthorizedCatalog: async () => [{ provider: "worker", models: ["b"] }] },
                config: { ...ctx.config, get: () => ({ modelPool: [{ provider: "worker", model: "b", enabled: true, alias: "Dev", tags: [] }] }) },
            });
            await (await fixture.harness.conversation(fixture.rootId, CTX))!
                .submit({ type: "input", content: "恢复子代理" }, CTX)
                .then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;
            expect((await fixture.harness.snapshot(AgentDoc, forkId, CTX))?.model).toMatchObject({ provider: "worker", modelId: "x/y" });
            expect(await findAssistantByText(fixture.harness, forkId, "按源模型续跑完成")).toMatchObject({ provider: "worker", model: "x/y" });
            const results = await readToolResults(fixture.harness, fixture.rootId);
            expect(results).toHaveLength(2);
            for (const result of results) {
                expect((result.details as { results?: Array<Record<string, unknown>> })?.results?.[0])
                    .toMatchObject({ selectedModelRef: "worker/x/y", actualModelRef: "worker/x/y" });
            }
        } finally {
            await fixture?.close();
            Object.assign(ctx, previous);
        }
    }, 30_000);

    it("Bug 1 回归：分叉分支上的祖先后台工人不泄漏进前台 resume 清单，且直呼 session 仍拦截", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { mode: "background", agent: "researcher", message: "后台长期调研" }, { id: "call-bg1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("已派发后台工人")]),
            fauxAssistantMessage([fauxText("后台调研完成")]),
            fauxAssistantMessage([fauxText("收到后台报告")]),
        ]);
        try {
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await rootConv.submit({ type: "input", content: "启动后台任务" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const bgState = await fixture.harness.snapshot(BackgroundAgents, fixture.rootId, CTX);
            const bgEntry = Object.values(bgState?.agents ?? {})[0];
            expect(bgEntry).toBeDefined();
            const bgChildId = bgEntry!.conversationId;

            // 先在 rootId 查前台清单：应无前台子代理，但末尾提示另有 1 个后台工人
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-bg-list-root" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("root 清单已查")]),
            ]);
            await rootConv.submit({ type: "input", content: "查 root 前台清单" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const rootListing = (await readToolResults(fixture.harness, fixture.rootId))
                .find((r) => r.toolName === "subagent" && r.text.includes("另有 1 个后台工人"));
            expect(rootListing).toBeDefined();
            expect(rootListing!.text).not.toContain(`session=${bgChildId}`);

            // 从 rootId fork 出新分支 B（BackgroundAgents fork:"initial" 为空）
            const rootPage = await rootConv.entries({}, 50, undefined, CTX);
            const branchBId: ConversationId = await fixture.harness.commit(async (tx) => {
                const forked = await tx.forkConversation(fixture.rootId, rootPage.items[0]!.id, { ownership: { kind: "ownerless" } });
                return forked.id;
            }, CTX);
            const branchBConv = (await fixture.harness.conversation(branchBId, CTX))!;

            // 在分支 B 查前台 resume 清单 + 显式直呼祖先后台工人 session
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-bg-list-b" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: bgChildId }, { id: "call-bg-direct-b" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("分支B校验完毕")]),
            ]);
            await branchBConv.submit({ type: "input", content: "分支B检查后台隔离" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const bResults = await readToolResults(fixture.harness, branchBId);
            const bListRes = bResults.find((r) => r.toolName === "subagent" && r.isError === false);
            expect(bListRes?.text).not.toContain(`session=${bgChildId}`);
            const bRefusal = bResults.find((r) => r.toolName === "subagent" && r.isError === true);
            expect(bRefusal?.text).toContain("后台工人会话");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("Bug 2 & Bug 3 回归：无新回复的悬空 user 判为 interrupted；续跑 fork 末条空输出不退回旧轮文本", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "初轮任务" }, { id: "call-m1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("初轮有效结论")]),
            fauxAssistantMessage([fauxText("收到初轮")]),
        ]);
        try {
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await rootConv.submit({ type: "input", content: "首轮委派" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0]!;

            // 续跑产生 fork1：新轮只产出了空文本（模拟 thinking-only / 空回复），但继承历史里有「初轮有效结论」
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(sourceId), message: "做深度复核" }, { id: "call-m2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([]),
                fauxAssistantMessage([fauxText("收到空复核")]),
            ]);
            await rootConv.submit({ type: "input", content: "复核" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const afterFork1 = await listNonRootConversations(fixture.harness, fixture.rootId);
            const fork1Id = afterFork1.find((id) => String(id) !== String(sourceId))!;

            // 构造 fork2：经真实 resume 建出带 task ownership 的子代理 fork，再追加一条悬空 user 消息（无后续 assistant），模拟新轮尚未回复即中断
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(sourceId), message: "二轮铺垫" }, { id: "call-m2b" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("二轮完成")]),
                fauxAssistantMessage([fauxText("收到二轮")]),
            ]);
            await rootConv.submit({ type: "input", content: "铺垫" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const afterFork2 = await listNonRootConversations(fixture.harness, fixture.rootId);
            const fork2Id = afterFork2.find((id) => String(id) !== String(sourceId) && String(id) !== String(fork1Id))!;
            await fixture.harness.commit(async (tx) => {
                await tx.appendEntry(fork2Id, {
                    kind: "pi.user",
                    model: [{ role: "user", content: "追问但尚未回复即中断", timestamp: Date.now() }],
                });
            }, CTX);

            // 查清单：fork1 必须标 completed（已完成（无输出）），fork2 必须标 interrupted（未产出回复即中断）
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume" }, { id: "call-m3" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("清单核对完成")]),
            ]);
            await rootConv.submit({ type: "input", content: "查状态" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const listText = (await readToolResults(fixture.harness, fixture.rootId))
                .find((r) => r.toolName === "subagent" && r.text.includes("可恢复的子代理"))?.text ?? "";
            const fork1Line = listText.split("\n").find((l) => l.includes(`session=${fork1Id}`)) ?? "";
            const fork2Line = listText.split("\n").find((l) => l.includes(`session=${fork2Id}`)) ?? "";
            expect(fork1Line).toContain("状态=completed（已完成（无输出））");
            expect(fork1Line).toContain("最近追问=做深度复核");
            expect(fork2Line).toContain("状态=interrupted（未产出回复即中断）");

            // 再续跑 fork2：必须命中中断提示词，而非已完成催办词
            fixture.faux.setResponses([
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(fork2Id) }, { id: "call-m4" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("从悬空输入恢复完成")]),
                fauxAssistantMessage([fauxText("收到恢复")]),
            ]);
            await rootConv.submit({ type: "input", content: "恢复 fork2" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const afterFork3 = await listNonRootConversations(fixture.harness, fixture.rootId);
            const fork3Id = afterFork3.find((id) =>
                String(id) !== String(sourceId) && String(id) !== String(fork1Id) && String(id) !== String(fork2Id))!;
            const fork3Entries = await (await fixture.harness.conversation(fork3Id, CTX))!.entries({}, 50, undefined, CTX);
            const fork3UserTexts = fork3Entries.items.flatMap((e) => e.model ?? [])
                .filter((m: any) => m.role === "user")
                .map((m: any) => typeof m.content === "string"
                    ? m.content
                    : (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""));
            expect(fork3UserTexts.some((t) => t.includes("上次执行尚未产出回复即中断"))).toBe(true);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("参数边界与 length 续写：无目标传 message 报错、非规范 session 拒绝、length 无参续写提示", async () => {
        const fixture = await openHarness([
            fauxAssistantMessage([fauxToolCall("subagent", { agent: "researcher", message: "写长文" }, { id: "call-len1" })], { stopReason: "toolUse" }),
            fauxAssistantMessage([fauxText("前半段内容…")], { stopReason: "length" }),
            fauxAssistantMessage([fauxText("收到截断")]),
        ]);
        try {
            const rootConv = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await rootConv.submit({ type: "input", content: "写长文" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);
            const sourceId = (await listNonRootConversations(fixture.harness, fixture.rootId))[0]!;

            // 1) 无 session/agent 却传 message → isError: true（不静默丢消息）
            // 2) 非规范 session ("0" + sourceId) → 拒绝
            // 3) 合法 session 无 message → 触发 length 专属续写提示
            fixture.faux.setResponses([
                fauxAssistantMessage([
                    fauxToolCall("subagent", { action: "resume", message: "忘了指定目标" }, { id: "call-err-msg" }),
                    fauxToolCall("subagent", { action: "resume", session: `0${sourceId}` }, { id: "call-err-id" }),
                ], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxToolCall("subagent", { action: "resume", session: String(sourceId) }, { id: "call-len2" })], { stopReason: "toolUse" }),
                fauxAssistantMessage([fauxText("后半段续写完成。")]),
                fauxAssistantMessage([fauxText("全部完成")]),
            ]);
            await rootConv.submit({ type: "input", content: "边界测试并续写" }, CTX).then((s) => s.wait(CTX));
            await fixture.harness.waitForIdle(CTX);

            const results = await readToolResults(fixture.harness, fixture.rootId);
            const missingTargetErr = results.find((r) => r.isError === true && r.text.includes("未指定 session 或 agent"));
            expect(missingTargetErr).toBeDefined();
            const badIdErr = results.find((r) => r.isError === true && r.text.includes("子会话 id 非法"));
            expect(badIdErr).toBeDefined();

            const nonRoot = await listNonRootConversations(fixture.harness, fixture.rootId);
            expect(nonRoot).toHaveLength(2);
            const forkId = nonRoot.find((id) => String(id) !== String(sourceId))!;
            const forkEntries = await (await fixture.harness.conversation(forkId, CTX))!.entries({}, 50, undefined, CTX);
            const forkUserTexts = forkEntries.items.flatMap((e) => e.model ?? [])
                .filter((m: any) => m.role === "user")
                .map((m: any) => typeof m.content === "string"
                    ? m.content
                    : (m.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""));
            expect(forkUserTexts.some((t) => t.includes("达到长度上限被截断"))).toBe(true);
        } finally {
            await fixture.close();
        }
    }, 30_000);
});
