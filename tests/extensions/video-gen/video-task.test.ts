/**
 * MiniMax 视频生成 durable 任务（seed.video.video-gen）集成测试：
 * 真实 Harness + MemoryStorage + faux provider + video-gen task（测试自建
 * defineExtension 装配，不导入 index 避免把工具/素材依赖拉进 mock 面）。
 *
 * 断言面（对位 audio-gen music-task.test.ts 结构）：
 * - succeeded：轮询 → 流式下载存盘（真实 video-storage 落 tmp）→ [视频生成完成]
 *   回执注入主会话（followUp 驱动新 run，faux 消化）→ 任务 terminal completed；
 * - failed / 保存失败（文件头不符）/ 下载预算耗尽 / 30 分钟硬顶 → 失败回执；
 * - 下载可重试错误（HTTP 403）：下一轮重新查询拿新地址再下（重试预算独立于硬顶）；
 * - stopVideoTask：abort → aborted 终态不注入回执；queued 时尽力调上游 DELETE，
 *   running 时不调（上游不接受取消，照常计费）。
 *
 * fetch 按 URL 路由打桩：/v2/query/video_generation/ 返回查询 JSON，其他 URL
 * （成片地址）返回 mp4 字节（ftyp 头）。
 *
 * 假时钟时序：Harness 只注入 now，timer 是真实 setTimeout 而到期判定用假时钟。
 * 「睡过一轮」的用例：等触发条件 → 轮询到任务 sleeping 且 checkpoint 字段
 * （lastStatus / downloadAttempts）已落盘 → fakeNow += 轮询间隔 → resume() 立即唤醒。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { configMock, wsBroadcastMock, emitExtensionEventMock, bridge } = vi.hoisted(() => ({
    configMock: { config: {} as any },
    wsBroadcastMock: vi.fn(),
    emitExtensionEventMock: vi.fn(),
    // sessionOps 桥接：stopVideoTask/快照线经 withDockedBranchDocs 拿 harness——
    // 动态指向当前用例的 fixture（mock 工厂闭包读取）
    bridge: {} as { harness?: any; conversationId?: any },
}));

// 注册表桩：向 findVideoProvider 注入测试渠道（nocancel 等替身），未注入时走真注册表
const registryMock = vi.hoisted(() => ({ extra: [] as any[] }));
vi.mock("@/extensions/video-gen/providers/index.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/video-gen/providers/index.js")>();
    return {
        ...actual,
        findVideoProvider: (id: string) => registryMock.extra.find((p) => p.id === id) ?? actual.findVideoProvider(id),
    };
});

vi.mock("@/agent/session/session-ops.js", () => ({
    sessionOps: {
        emitExtensionEvent: emitExtensionEventMock,
        withDockedBranchDocs: async (_sessionId: string, read: any) => read(bridge.harness, bridge.conversationId),
    },
}));

vi.mock("@/config/config.js", () => ({
    configManager: {
        get: () => ({}),
        getExtensionConfig: () => configMock.config,
        updateExtensionConfig: vi.fn(),
    },
}));

vi.mock("@/agent/contracts/host-hooks.js", () => ({
    registerSessionDeleteHook: vi.fn(),
    registerSessionPurgeHook: vi.fn(),
}));

vi.mock("@/utils/logger.js", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

// paths mock 在临时目录就绪后装配（动态 getter 委托 state）
const state = vi.hoisted(() => ({ dataRoot: "" }));
vi.mock("@/config/paths.js", () => ({
    paths: {
        get root() { return state.dataRoot; },
        logsDir: join(tmpdir(), "seedagent-video-task-test-logs"),
        agentsRoot: join(tmpdir(), "seedagent-video-task-test-agents"),
        agentDir: (agentId: string) => join(state.dataRoot, "agents", agentId),
        agentSessionsDir: (agentId: string) => join(state.dataRoot, "agents", agentId, "sessions"),
        agentConfigFile: (agentId: string) => join(state.dataRoot, "agents", agentId, "config.json"),
        agentWorkspaceDir: (agentId: string) => join(state.dataRoot, "agents", agentId, "ws"),
        extensionDataDir: (id: string) => join(state.dataRoot, "extension-data", id),
        projectToolsDir: "/tmp/project-tools",
    },
}));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";

import { parseSafeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { relative } from "node:path";
import { createVideoTaskSupport, VIDEO_POLL_INTERVAL_MS } from "@/extensions/video-gen/video-task.js";
import { minimaxProvider } from "@/extensions/video-gen/providers/minimax.js";

const mockCtx = {
    id: "video-gen",
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    config: { get: <T>() => configMock.config as T, update: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, sub: string) => {
            const { agentId } = parseSafeSessionId(sid);
            return join(state.dataRoot, "agents", agentId, "sessions", sid, sub);
        },
        assetUrl: (absPath: string) => `/assets/${relative(state.dataRoot, absPath).replace(/\\/g, "/")}`,
    },
    sessions: {
        withDockedBranchDocs: async (_sessionId: string, read: any) => read(bridge.harness, bridge.conversationId),
        readAgentId: async () => "vid-agent",
        resolveSessionScopeId: async () => 1,
    },
    events: {
        emit: emitExtensionEventMock,
        broadcast: wsBroadcastMock,
    },
} as unknown as ExtensionContext;
const videoSupport = createVideoTaskSupport(mockCtx);
const VideoGenTask = videoSupport.VideoGenTask;
const stopVideoTask = videoSupport.stopVideoTask;

const CTX: Context = BACKGROUND_CONTEXT;

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

interface Fixture {
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    close: () => Promise<void>;
    /** 假时钟读写（睡过一轮 / 硬顶用例的 Harness 注入 now） */
    fakeNow: { value: number };
}

/** faux 路由：任何模型请求（含 [视频生成…] 回执消化）统一 ack */
function ackResponses(): FauxResponseStep[] {
    const route: FauxResponseStep = () => fauxAssistantMessage([fauxText("已收到，稍后向用户转达。")]);
    return Array.from({ length: 40 }, () => route);
}

/** 查询上游的 JSON 响应（恒 HTTP 200，业务态在 body.task） */
function queryResponse(task: unknown): Response {
    return new Response(JSON.stringify({ task }), { status: 200, headers: { "content-type": "application/json" } });
}

/** 最小合法 MP4 字节（4 字节 box 长度 + ftyp + isom + 填充），过 video-storage 魔数校验 */
function mp4Bytes(total = 64): Uint8Array {
    const buf = Buffer.alloc(total, 0x61);
    buf.writeUInt32BE(total, 0);
    buf.write("ftyp", 4, "ascii");
    buf.write("isom", 8, "ascii");
    return new Uint8Array(buf);
}

/** fetch 按 URL 路由：/v2/query/video_generation/ → 查询 JSON；其他 URL（成片）→ download() */
function routeQueryAndDownload(queryTask: unknown, download: () => Response): void {
    fetchMock.mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/v2/query/video_generation/")) {
            return queryResponse(queryTask);
        }
        return download();
    });
}

/** 成片地址（content.url；被路由到 download 桩） */
const DOWNLOAD_URL = "https://cdn.example/out.mp4";

async function openHarness(options?: { fakeClock?: boolean; firstStep?: FauxResponseStep }): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    // firstStep：首响应位插入自定义步（如挂起 gate 制造主会话 busy 窗口）
    faux.setResponses(options?.firstStep ? [options.firstStep, ...ackResponses()] : ackResponses());

    const registry = createRegistry();
    // 测试自建最小装配（不导入 index，避免把工具/素材依赖拉进 mock 面）
    registry.install(defineExtension({ name: "video-gen", tasks: [VideoGenTask] }));

    const fakeNow = { value: Date.now() };
    const harness = await Harness.open(
        new MemoryStorage(),
        {
            models,
            registry,
            // 超时/睡过一轮用例注入假时钟（sleeping 任务 deadline 落在此时钟上）
            ...(options?.fakeClock ? { now: () => fakeNow.value } : {}),
        },
        CTX,
    );
    const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    return {
        harness,
        rootId: root.id,
        close: async () => { await harness.close(CTX); },
        fakeNow,
    };
}

/** 直接创建视频后台任务（对位工具提交面的 createTask 形态）。
 *  经 root conversation 的 commit（tx 绑定会话，conversation-owned 任务无需再传 conversationId）。
 *  provider 缺省补 "minimax"。 */
async function createVideoTask(
    fixture: Fixture,
    input: { taskId: string; sessionId: string; caption: string; model: string; provider?: string },
) {
    const taskInput = { ...input, provider: input.provider ?? "minimax" };
    const root = await fixture.harness.conversation(fixture.rootId, CTX);
    return root!.commit(
        (tx) => tx.createTask(VideoGenTask, taskInput, { ownership: { kind: "conversation" }, background: true }),
        CTX,
    );
}

/** 轮询直到条件成立（默认 12s 上限） */
async function until(check: () => Promise<boolean>, ms = 12_000): Promise<boolean> {
    for (let i = 0; i < ms / 100; i++) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await check();
}

/** 主会话全部条目的文本投影（user/assistant 分桶） */
async function transcriptText(fixture: Fixture): Promise<{ user: string[]; assistant: string[] }> {
    const conversation = await fixture.harness.conversation(fixture.rootId, CTX);
    const page = await conversation!.entries({}, 100, undefined, CTX);
    const user: string[] = [];
    const assistant: string[] = [];
    for (const entry of page.items) {
        for (const message of entry.model ?? []) {
            const text = typeof message.content === "string"
                ? message.content
                : (Array.isArray(message.content) ? message.content : [])
                    .flatMap((part: { type: string; text?: string }) => part.type === "text" ? [part.text ?? ""] : [])
                    .join("");
            if (message.role === "user") user.push(text);
            else if (message.role === "assistant") assistant.push(text);
        }
    }
    return { user, assistant };
}

/** 读取任务记录（Harness.commit 读取型事务；tx.task 按id 直取） */
async function getTaskRecord(fixture: Fixture, id: unknown): Promise<any> {
    return fixture.harness.commit(async (tx: any) => tx.task(id), CTX);
}

/** 等任务进入 sleeping 且 checkpoint 满足条件（假时钟推进前的锚：字段已落盘） */
async function untilSleepingWith(fixture: Fixture, id: unknown, pred: (cp: any) => boolean, ms = 12_000): Promise<boolean> {
    return until(async () => {
        const record = await getTaskRecord(fixture, id);
        if (!record || record.state?.status !== "sleeping") return false;
        return pred(record.state.checkpoint);
    }, ms);
}

/** 查询请求数（fetchMock 按查询 URL 计数） */
function queryCallCount(): number {
    return fetchMock.mock.calls.filter(([u]) => String(u).includes("/v2/query/video_generation/")).length;
}

describe("MiniMax 视频生成 durable 任务（真实 Harness）", () => {
    let dataRoot = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        wsBroadcastMock.mockClear();
        emitExtensionEventMock.mockClear();
        bridge.harness = undefined;
        bridge.conversationId = undefined;
        dataRoot = mkdtempSync(join(tmpdir(), "seedagent-video-"));
        state.dataRoot = dataRoot;
        configMock.config = { providers: { minimax: { apiKey: "sk-v" } } };
        registryMock.extra = [];
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-video-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("succeeded：下载存盘 + [视频生成完成] 回执注入并被消化 → terminal completed", async () => {
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } }),
        );
        const fixture = await openHarness();
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-ok-1",
                sessionId: "vid-agent-1",
                caption: "海边日落",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            // 回执注入 + 主会话消化（faux ack）
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成完成]"))
                    && t.assistant.some((x) => x.includes("已收到"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[视频生成完成]"))!;
            const [firstLine] = report.split("\n");
            expect(firstLine).toContain("MiniMax-H3 已生成：海边日落");
            // Markdown 播放链接指向 /assets（存盘目录锚 agentDir/sessions/<sid>/video，文件名按 渠道 + 上游 taskId）
            expect(report).toContain("[🎬 播放](/assets/agents/vid-agent/sessions/vid-agent-1/video/video-minimax-upstream-ok-1.mp4)");

            // 真实存盘：agents/vid-agent/sessions/vid-agent-1/video/ 下有该 mp4
            const videoDir = join(dataRoot, "agents", "vid-agent", "sessions", "vid-agent-1", "video");
            expect(readdirSync(videoDir)).toContain("video-minimax-upstream-ok-1.mp4");

            // 任务终态 completed；查询请求带 Bearer 头
            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");

            const queryCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/v2/query/video_generation/"))!;
            expect(String(queryCall[0])).toBe("https://api.minimax.cn/v2/query/video_generation/upstream-ok-1");
            expect((queryCall[1] as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-v" });

            // ── 状态面推送（终态后相位收尾有竞态，轮询等待后断言结构）──
            // ext.video_state（终态清单带该视频 completed）+ ext.video_report
            const pushed = await until(() =>
                wsBroadcastMock.mock.calls.some(([payload]) => payload?.event === "ext.video_state")
                && wsBroadcastMock.mock.calls.some(([payload]) => payload?.event === "ext.video_report"),
            );
            expect(pushed).toBe(true);
            expect(wsBroadcastMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: "vid-agent-1",
                    event: "ext.video_state",
                    data: expect.objectContaining({
                        videos: expect.arrayContaining([
                            expect.objectContaining({ taskId: "upstream-ok-1", status: "completed", model: "MiniMax-H3" }),
                        ]),
                    }),
                }),
            );
            expect(wsBroadcastMock).toHaveBeenCalledWith(
                expect.objectContaining({
                    sessionId: "vid-agent-1",
                    event: "ext.video_report",
                    data: expect.objectContaining({ taskId: "upstream-ok-1", status: "completed" }),
                }),
            );
            // 快线：emitExtensionEvent（SSE 扇出面）至少一次 ext.video_state
            expect(emitExtensionEventMock).toHaveBeenCalledWith(
                "vid-agent-1",
                "ext.video_state",
                expect.objectContaining({ videos: expect.any(Array) }),
            );
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("failed：失败回执带 error.message 与 taskId", async () => {
        routeQueryAndDownload(
            { status: "failed", error: { code: "1026", message: "video description contains sensitive content" } },
            () => { throw new Error("不应下载"); },
        );
        const fixture = await openHarness();
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-fail-1",
                sessionId: "vid-agent-1",
                caption: "街舞",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成失败]"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[视频生成失败]"))!;
            expect(report).toContain("video description contains sensitive content");
            expect(report).toContain("1026");
            expect(report).toContain("（taskId: upstream-fail-1）");
            // 失败路径无存盘
            expect(existsSync(join(dataRoot, "agents", "vid-agent", "sessions", "vid-agent-1", "video"))).toBe(false);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("下载 HTTP 403 先重试，下一轮成功（重新查询取地址，查询共 2 次）", async () => {
        let downloadCount = 0;
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => {
                downloadCount += 1;
                return downloadCount === 1
                    ? new Response("forbidden", { status: 403 })
                    : new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } });
            },
        );
        const fixture = await openHarness({ fakeClock: true });
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-retry-1",
                sessionId: "vid-agent-1",
                caption: "延时摄影",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            // 第一次成片 GET（403）已发生且 downloadAttempts=1 已随 sleeping 落盘
            expect(await untilSleepingWith(fixture, taskId, (cp) => cp.downloadAttempts === 1)).toBe(true);
            expect(queryCallCount()).toBe(1);

            // 假时钟推进一轮 + resume 立即唤醒：重新查询（新地址）→ 下载成功
            fixture.fakeNow.value += VIDEO_POLL_INTERVAL_MS + 1_000;
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成完成]"))
                    && t.assistant.some((x) => x.includes("已收到"));
            }, 20_000);
            expect(injected).toBe(true);

            // 证明不是直接失败：查询被调用 2 次（重试轮重新取了地址），下载 2 次
            expect(queryCallCount()).toBe(2);
            expect(downloadCount).toBe(2);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("下载连续失败到预算上限 → 「视频已生成但下载失败（已重试 10 次」回执（不含生成超时）", async () => {
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response("forbidden", { status: 403 }),
        );
        const fixture = await openHarness({ fakeClock: true });
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-budget-1",
                sessionId: "vid-agent-1",
                caption: "街景",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            // 循环推进：第 i 次下载失败 → downloadAttempts=i 落盘 → 推进时钟唤醒下一轮
            for (let i = 1; i <= 9; i++) {
                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.downloadAttempts === i, 15_000)).toBe(true);
                fixture.fakeNow.value += VIDEO_POLL_INTERVAL_MS + 1_000;
                fixture.harness.resume();
            }

            // 第 10 次尝试耗尽预算 → 失败回执（不再需要推进时钟）
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.includes("视频已生成但下载失败"));
            }, 20_000);
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.includes("视频已生成但下载失败"))!;
            expect(report).toContain("已重试 10 次");
            // 重试预算独立于 30 分钟硬顶：失败原因不得是超时
            expect(report).not.toContain("生成超时");
            expect(report).toContain("（taskId: upstream-budget-1）");

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("下载重试相查询持续失败同样消耗预算 → 必然终态（不会无限轮询）", async () => {
        // 回归：旧版进入下载重试后 30 分钟硬顶永久失效，而预算只在「查询成功 +
        // 下载失败」时递增——下载失败一次后查询持续抛错（密钥吊销/上游故障）会
        // 永远 sleeping、永不回执。新语义：下载重试相每轮未完成下载都耗预算
        let queries = 0;
        fetchMock.mockImplementation(async (input) => {
            const url = String(input);
            if (url.includes("/v2/query/video_generation/")) {
                queries += 1;
                // 首查 succeeded（触发一次 403 下载失败进入重试相），之后查询恒 401
                if (queries === 1) return queryResponse({ status: "succeeded", content: { url: DOWNLOAD_URL } });
                return new Response(
                    JSON.stringify({ type: "error", error: { type: "authorized_error", message: "鉴权失败" } }),
                    { status: 401, headers: { "content-type": "application/json" } },
                );
            }
            return new Response("forbidden", { status: 403 });
        });
        const fixture = await openHarness({ fakeClock: true });
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-query-fail-1",
                sessionId: "vid-agent-1",
                caption: "夜景",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            for (let i = 1; i <= 9; i++) {
                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.downloadAttempts === i, 15_000)).toBe(true);
                fixture.fakeNow.value += VIDEO_POLL_INTERVAL_MS + 1_000;
                fixture.harness.resume();
            }

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.includes("视频已生成但下载失败"));
            }, 20_000);
            expect(injected).toBe(true);
            const report = (await transcriptText(fixture)).user.find((x) => x.includes("视频已生成但下载失败"))!;
            expect(report).toContain("已重试 10 次");
            // 最近错误透出查询失败原因（排障方向：密钥/上游，而非 CDN）
            expect(report).toContain("鉴权失败");
            expect(report).toContain("（taskId: upstream-query-fail-1）");

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
        } finally {
            await fixture.close();
        }
    }, 60_000);

    it("文件头不对：不可重试 → [视频生成失败] 原因：视频保存失败", async () => {
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(Buffer.from("this is not an mp4 file...padding"), { status: 200 }),
        );
        const fixture = await openHarness();
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-magic-1",
                sessionId: "vid-agent-1",
                caption: "猫咪",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.includes("视频保存失败"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.includes("视频保存失败"))!;
            expect(report).toContain("（taskId: upstream-magic-1）");
            // 无残留文件（魔数不符已删除）
            const videoDir = join(dataRoot, "agents", "vid-agent", "sessions", "vid-agent-1", "video");
            expect(existsSync(videoDir) ? readdirSync(videoDir).length : 0).toBe(0);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("30 分钟超时（假时钟）→ 超时回执含「上限 30 分钟」与 taskId", async () => {
        // query 恒 running：唯一出路是硬顶
        routeQueryAndDownload(
            { status: "running" },
            () => { throw new Error("不应下载"); },
        );
        const fixture = await openHarness({ fakeClock: true });
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-slow-1",
                sessionId: "vid-agent-1",
                caption: "史诗交响",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();

            // 先等首轮 poll 发出（startedAt 已随首轮落盘、任务 sleeping），再快进 31 分钟
            expect(await untilSleepingWith(fixture, taskId, (cp) => cp.phase === "poll" && cp.lastStatus === "running")).toBe(true);
            fixture.fakeNow.value += 31 * 60_000;
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成失败]"));
            }, 15_000);
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[视频生成失败]"))!;
            expect(report).toContain("生成超时");
            expect(report).toContain("上限 30 分钟");
            expect(report).toContain("（taskId: upstream-slow-1）");

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    describe("stopVideoTask", () => {
        it("working 任务 abort → aborted，不注入回执；lastStatus=queued 时调用了上游 DELETE", async () => {
            routeQueryAndDownload(
                { status: "queued" },
                () => { throw new Error("不应下载"); },
            );
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const taskId = await createVideoTask(fixture, {
                    taskId: "upstream-stop-1",
                    sessionId: "vid-agent-1",
                    caption: "lo-fi 风景",
                    model: "MiniMax-H3",
                });
                fixture.harness.resume();

                // 等 sleeping 且 lastStatus=queued 落盘（abort handler 据此判定可上游取消）
                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.lastStatus === "queued")).toBe(true);

                // 不存在/已终态的任务：ok:false（404 语义文案）
                const missing = await stopVideoTask("vid-agent-1", "no-such-task");
                expect(missing.ok).toBe(false);

                const result = await stopVideoTask("vid-agent-1", "upstream-stop-1");
                expect(result.ok).toBe(true);
                const stopped = result.ok ? result.videos.find((v) => v.taskId === "upstream-stop-1") : undefined;
                expect(stopped?.status).toBe("aborted");
                expect(stopped?.model).toBe("MiniMax-H3");
                expect(stopped?.caption).toBe("lo-fi 风景");

                // queued（非 running、无下载重试）→ 尽力调上游 DELETE
                const deleteCalled = await until(
                    () => fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE"),
                );
                expect(deleteCalled).toBe(true);
                const del = fetchMock.mock.calls.find(([, init]) => (init as RequestInit)?.method === "DELETE")!;
                expect(String(del[0])).toBe("https://api.minimax.cn/v2/video_generation/upstream-stop-1");

                // 终态 aborted；不注入回执
                const settled = await fixture.harness.waitForTask(taskId, CTX);
                expect(settled.state.outcome.status).toBe("aborted");
                const t = await transcriptText(fixture);
                expect(t.user.some((x) => x.startsWith("[视频生成"))).toBe(false);

                // 按钮线推送（快线同步）
                expect(emitExtensionEventMock).toHaveBeenCalledWith(
                    "vid-agent-1",
                    "ext.video_state",
                    expect.objectContaining({ videos: expect.any(Array) }),
                );
            } finally {
                await fixture.close();
            }
        }, 30_000);

        it("lastStatus=running 时不调 DELETE（上游不接受取消，照常计费）", async () => {
            routeQueryAndDownload(
                { status: "running" },
                () => { throw new Error("不应下载"); },
            );
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const taskId = await createVideoTask(fixture, {
                    taskId: "upstream-stop-run-1",
                    sessionId: "vid-agent-1",
                    caption: "奔跑的狗",
                    model: "MiniMax-H3",
                });
                fixture.harness.resume();

                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.lastStatus === "running")).toBe(true);

                const result = await stopVideoTask("vid-agent-1", "upstream-stop-run-1");
                expect(result.ok).toBe(true);

                const settled = await fixture.harness.waitForTask(taskId, CTX);
                expect(settled.state.outcome.status).toBe("aborted");
                // running：不发 DELETE（只有 queued 能在上游取消）
                expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE")).toBe(false);
            } finally {
                await fixture.close();
            }
        }, 30_000);

        it("上游已 succeeded、首次下载进行中停止 → 不调 DELETE（对已完成任务 DELETE 是删记录）", async () => {
            // 首轮查询即 succeeded：此时 downloadAttempts 仍为 0、lastStatus 未记 running，
            // 若 abort handler 只看这两项会误发 DELETE 把上游已完成任务的记录删掉
            let downloadStarted = false;
            fetchMock.mockImplementation(async (input, init) => {
                const url = String(input);
                if (url.includes("/v2/query/video_generation/")) {
                    return queryResponse({ status: "succeeded", content: { url: DOWNLOAD_URL } });
                }
                if (init?.method === "DELETE") {
                    return new Response(JSON.stringify({ action: "deleted" }), { status: 200 });
                }
                // 成片下载挂起直到任务被中止（模拟大文件下载进行中）
                downloadStarted = true;
                return new Promise<Response>((_, reject) => {
                    init?.signal?.addEventListener("abort", () => reject(new Error("download aborted")), { once: true });
                });
            });
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const taskId = await createVideoTask(fixture, {
                    taskId: "upstream-stop-dl-1",
                    sessionId: "vid-agent-1",
                    caption: "雪山",
                    model: "MiniMax-H3",
                });
                fixture.harness.resume();
                expect(await until(() => downloadStarted)).toBe(true);

                const result = await stopVideoTask("vid-agent-1", "upstream-stop-dl-1");
                expect(result.ok).toBe(true);

                const settled = await fixture.harness.waitForTask(taskId, CTX);
                expect(settled.state.outcome.status).toBe("aborted");
                expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE")).toBe(false);
            } finally {
                await fixture.close();
            }
        }, 30_000);

        it("渠道 whileStatus 含 running：lastStatus=running 时停止 → 调该渠道 cancel.request", async () => {
            const cancelRequest = vi.fn(async () => "cancelled");
            registryMock.extra = [{ ...minimaxProvider, id: "runcancel", cancel: { whileStatus: ["queued", "running"], request: cancelRequest } }];
            configMock.config = { providers: { minimax: { apiKey: "sk-v" }, runcancel: { apiKey: "sk-r" } } };
            routeQueryAndDownload({ status: "running" }, () => { throw new Error("不应下载"); });
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const taskId = await createVideoTask(fixture, {
                    taskId: "upstream-runcancel-1",
                    sessionId: "vid-agent-1",
                    caption: "晨跑",
                    model: "MiniMax-H3",
                    provider: "runcancel",
                });
                fixture.harness.resume();
                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.lastStatus === "running")).toBe(true);

                const result = await stopVideoTask("vid-agent-1", "upstream-runcancel-1");
                expect(result.ok).toBe(true);
                const settled = await fixture.harness.waitForTask(taskId, CTX);
                expect(settled.state.outcome.status).toBe("aborted");
                expect(await until(async () => cancelRequest.mock.calls.length > 0)).toBe(true);
                expect(cancelRequest).toHaveBeenCalledWith({ apiKey: "sk-r" }, "upstream-runcancel-1", expect.anything());
                // 走渠道 cancel，不是 MiniMax 的 DELETE
                expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE")).toBe(false);
            } finally {
                await fixture.close();
            }
        }, 30_000);

        it("渠道无 cancel：停止 → aborted，不发任何 DELETE", async () => {
            // 替身渠道（展开 minimaxProvider 派生，方法不用 this，安全）只去掉 cancel
            registryMock.extra = [{ ...minimaxProvider, id: "nocancel", cancel: undefined }];
            configMock.config = { providers: { minimax: { apiKey: "sk-v" }, nocancel: { apiKey: "sk-n" } } };
            routeQueryAndDownload({ status: "queued" }, () => { throw new Error("不应下载"); });
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const taskId = await createVideoTask(fixture, {
                    taskId: "upstream-nocancel-1",
                    sessionId: "vid-agent-1",
                    caption: "夜航",
                    model: "MiniMax-H3",
                    provider: "nocancel",
                });
                fixture.harness.resume();

                expect(await untilSleepingWith(fixture, taskId, (cp) => cp.phase === "poll" && cp.lastStatus === "queued")).toBe(true);

                const result = await stopVideoTask("vid-agent-1", "upstream-nocancel-1");
                expect(result.ok).toBe(true);

                const settled = await fixture.harness.waitForTask(taskId, CTX);
                expect(settled.state.outcome.status).toBe("aborted");
                // 等待 300ms 排除异步迟到的请求，再断言从未发过 DELETE（渠道无 cancel）
                await new Promise((resolve) => setTimeout(resolve, 300));
                expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit)?.method === "DELETE")).toBe(false);
            } finally {
                await fixture.close();
            }
        }, 30_000);

        it("找不到任务 → ok:false", async () => {
            const fixture = await openHarness();
            bridge.harness = fixture.harness;
            bridge.conversationId = fixture.rootId;
            try {
                const result = await stopVideoTask("vid-agent-1", "no-such-task");
                expect(result.ok).toBe(false);
                if (!result.ok) {
                    expect(result.message).toContain("没有可停止的视频任务");
                    expect(result.message).toContain("no-such-task");
                }
            } finally {
                await fixture.close();
            }
        }, 30_000);
    });

    it("同会话两渠道返回同一上游 taskId：各自落盘、各自投递回执（requestId / 文件名按渠道隔离）", async () => {
        // 替身渠道 twin 复用 MiniMax 的 HTTP 适配（同一查询路由），只换 id
        registryMock.extra = [{ ...minimaxProvider, id: "twin" }];
        configMock.config = { providers: { minimax: { apiKey: "sk-v" }, twin: { apiKey: "sk-t" } } };
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } }),
        );
        const fixture = await openHarness();
        try {
            const first = await createVideoTask(fixture, { taskId: "dup-1", sessionId: "vid-agent-1", caption: "甲", model: "MiniMax-H3" });
            const second = await createVideoTask(fixture, { taskId: "dup-1", sessionId: "vid-agent-1", caption: "乙", model: "MiniMax-H3", provider: "twin" });
            fixture.harness.resume();

            const both = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.filter((x) => x.startsWith("[视频生成完成]")).length === 2;
            });
            expect(both).toBe(true);
            const reports = (await transcriptText(fixture)).user.filter((x) => x.startsWith("[视频生成完成]"));
            expect(reports.some((x) => x.includes("video-minimax-dup-1.mp4"))).toBe(true);
            expect(reports.some((x) => x.includes("video-twin-dup-1.mp4"))).toBe(true);
            expect(readdirSync(join(dataRoot, "agents", "vid-agent", "sessions", "vid-agent-1", "video")).filter((f) => f.endsWith(".mp4")).sort())
                .toEqual(["video-minimax-dup-1.mp4", "video-twin-dup-1.mp4"]);
            for (const id of ["video-report:minimax:dup-1", "video-report:twin:dup-1"]) {
                const record = await fixture.harness.commit((tx) => tx.submissionByRequest(fixture.rootId, id), CTX);
                expect(record, id).toBeDefined();
            }
            await fixture.harness.waitForTask(first, CTX);
            await fixture.harness.waitForTask(second, CTX);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("轮询走任务所属渠道的 query（替身渠道 spyq），不落到 MiniMax 查询", async () => {
        const spyQuery = vi.fn(async () => ({ status: "failed" as const, message: "spyq 渠道失败" }));
        registryMock.extra = [{ ...minimaxProvider, id: "spyq", query: spyQuery }];
        configMock.config = { providers: { minimax: { apiKey: "sk-v" }, spyq: { apiKey: "sk-s" } } };
        fetchMock.mockImplementation(async () => {
            throw new Error("不应请求 MiniMax 上游");
        });
        const fixture = await openHarness();
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-spyq-1",
                sessionId: "vid-agent-1",
                caption: "x",
                model: "MiniMax-H3",
                provider: "spyq",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成失败]"));
            });
            expect(injected).toBe(true);
            const t = await transcriptText(fixture);
            expect(t.user.find((x) => x.startsWith("[视频生成失败]"))).toContain("原因：spyq 渠道失败（taskId: upstream-spyq-1）");
            // 查询用的是 spyq 自己的配置切片
            expect(spyQuery).toHaveBeenCalledWith({ apiKey: "sk-s" }, "upstream-spyq-1", expect.anything());
            expect(fetchMock).not.toHaveBeenCalled();
            await fixture.harness.waitForTask(taskId, CTX);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("任务渠道未注册（provider=ghost）→ 不查询，直接投失败回执「视频提供商 ghost 未注册」", async () => {
        // 任何上游请求都不该发生：查询/取消桩直接抛错（误发查询会让回执文案不符而红）
        fetchMock.mockImplementation(async () => {
            throw new Error("不应请求上游");
        });
        const fixture = await openHarness();
        try {
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-ghost-1",
                sessionId: "vid-agent-1",
                caption: "x",
                model: "MiniMax-H3",
                provider: "ghost",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成失败]"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[视频生成失败]"))!;
            expect(report).toContain(
                "原因：视频提供商 ghost 未注册，无法查询任务状态（taskId: upstream-ghost-1）",
            );
            // 未注册 → 不查询
            expect(queryCallCount()).toBe(0);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
            expect((settled.state.outcome.result as { disposition?: string } | null)?.disposition).toBe("error");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("stopping a queued media report withdraws only its native input, leaving the receiving run and unrelated queue intact", async () => {
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } }),
        );
        let releaseGate:()=>void=()=>{};
        const gate=new Promise<void>(resolve=>{releaseGate=resolve});
        const first:FauxResponseStep=async (_context,options)=>{
            await Promise.race([gate,new Promise<never>((_,reject)=>options?.signal?.addEventListener("abort",()=>reject(Error("unexpected receiving-run abort")),{once:true}))]);
            return fauxAssistantMessage([fauxText("parent finished")]);
        };
        const fixture=await openHarness({firstStep:first});
        bridge.harness=fixture.harness;bridge.conversationId=fixture.rootId;
        try {
            const root=(await fixture.harness.conversation(fixture.rootId,CTX))!;
            const parent=await root.submit({type:"input",content:"hold parent",requestId:"hold-parent"},CTX);
            const unrelated=await root.submit({type:"input",content:"unrelated queued input",requestId:"other-queued",whenBusy:"followUp"},CTX);
            const taskId=await createVideoTask(fixture,{taskId:"upstream-stop-report",sessionId:"vid-agent-1",caption:"fixture",model:"MiniMax-H3"});
            const reportId="video-report:minimax:upstream-stop-report";
            fixture.harness.resume();
            expect(await until(async()=>{
                const record=await fixture.harness.commit(tx=>tx.submissionByRequest(fixture.rootId,reportId),CTX);
                return record?.status==="queued";
            })).toBe(true);
            expect((await parent.status(CTX)).status).toBe("placed");
            expect((await unrelated.status(CTX)).status).toBe("queued");
            const stopped=await stopVideoTask("vid-agent-1","upstream-stop-report");
            expect(stopped.ok).toBe(true);
            expect((await fixture.harness.waitForTask(taskId,CTX)).state.outcome.status).toBe("aborted");
            const withdrawn=await fixture.harness.commit(tx=>tx.submissionByRequest(fixture.rootId,reportId),CTX);
            expect(withdrawn).toMatchObject({status:"unanswered",reason:"aborted"});
            expect(withdrawn?.entry).toBeUndefined();
            expect((await parent.status(CTX)).status).toBe("placed");
            expect((await unrelated.status(CTX)).status).toBe("queued");
            releaseGate();
            expect((await parent.wait(CTX)).status).toBe("done");
            expect((await unrelated.wait(CTX)).status).toBe("done");
            const transcript=await transcriptText(fixture);
            expect(transcript.user).toContain("unrelated queued input");
            expect(transcript.user.some(s=>s.includes("upstream-stop-report")||s.startsWith("[视频生成"))).toBe(false);
            expect(await fixture.harness.commit(tx=>tx.submissionByRequest(fixture.rootId,reportId+":re1"),CTX)).toBeUndefined();
            expect(queryCallCount()).toBe(1);
        }finally{releaseGate();await fixture.close();}
    },30000);

    it("refuses to stop a media report once native placement has won, without aborting its receiving model run", async()=>{
        routeQueryAndDownload(
            {status:"succeeded",content:{url:DOWNLOAD_URL}},
            ()=>new Response(mp4Bytes(),{status:200,headers:{"content-length":"64"}}),
        );
        let releaseGate:()=>void=()=>{};
        const gate=new Promise<void>(resolve=>{releaseGate=resolve});
        const first:FauxResponseStep=async (_context,options)=>{
            await Promise.race([gate,new Promise<never>((_,reject)=>options?.signal?.addEventListener("abort",()=>reject(Error("unexpected receiving-run abort")),{once:true}))]);
            return fauxAssistantMessage([fauxText("receipt answered")]);
        };
        const fixture=await openHarness({firstStep:first});
        bridge.harness=fixture.harness;bridge.conversationId=fixture.rootId;
        try{
            const taskId=await createVideoTask(fixture,{taskId:"upstream-placed-report",sessionId:"vid-agent-1",caption:"fixture",model:"MiniMax-H3"});
            fixture.harness.resume();
            const reportId="video-report:minimax:upstream-placed-report";
            expect(await until(async()=>{
                const record=await fixture.harness.commit(tx=>tx.submissionByRequest(fixture.rootId,reportId),CTX);
                return record?.status==="placed";
            })).toBe(true);
            const result=await stopVideoTask("vid-agent-1","upstream-placed-report");
            expect(result.ok).toBe(false);
            const terminal=await fixture.harness.waitForTask(taskId,CTX);
            expect(terminal.state.outcome).toMatchObject({status:"completed",result:{disposition:"completed",delivery:{status:"delivered",requestId:reportId,answerStatus:"placed"}}});
            const placed=await fixture.harness.commit(tx=>tx.submissionByRequest(fixture.rootId,reportId),CTX);
            expect(placed?.status).toBe("placed");
            releaseGate();
            const submission=await fixture.harness.submission(placed!.id,CTX);
            expect((await submission!.wait(CTX)).status).toBe("done");
        }finally{releaseGate();await fixture.close();}
    },30000);

    it("回执被会话中止撤回 → deliver 相升位重投 video-report:<渠道>:<id>:re1 → 送达后终态", async () => {
        // 复现音乐侧 GYJClient-8710 同款语义（钉住 deliver 相照抄时的标识符替换）：
        // 主会话 busy 期回执排队，用户停止会话 → withdrawQueuedInputs 撤回回执
        // （旧 requestId 永久作废）→ deliver 相检测撤回换新 requestId 重投，回执不丢
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } }),
        );
        // 占住主会话：首响应挂 gate（与 abort 信号竞速——faux factory 不感知
        // signal，需自行 race，否则 abort 的 waitForIdle 挂死）
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const hangStep: FauxResponseStep = async (_context, options) => {
            await Promise.race([
                gate,
                new Promise<never>((_, reject) => {
                    options?.signal?.addEventListener("abort", () => reject(new Error("faux gate aborted")), { once: true });
                }),
            ]);
            return fauxAssistantMessage([fauxText("已收到，稍后向用户转达。")]);
        };
        const fixture = await openHarness({ firstStep: hangStep });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            // 1. user input → run 1 挂在 gate 上（主会话 busy 就位）
            await root.submit({ type: "input", content: "占住主会话" }, CTX);

            // 2. 视频任务 SUCCESS → poll 转 deliver 首投 → 回执 queued（busy 入队）
            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-withdraw-1",
                sessionId: "vid-agent-1",
                caption: "city pop 风景",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();
            const REQUEST_ID = "video-report:minimax:upstream-withdraw-1";
            const queued = await until(async () => {
                const record = await fixture.harness.commit(
                    (tx) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
                );
                return record?.status === "queued";
            });
            expect(queued).toBe(true);

            // 3. 模拟停止按钮：主会话普通 abort → 撤回 queued 回执（复现生产 bug：
            //    unanswered 且无 entry = 未进 transcript，旧 requestId 永久作废）
            await root.abort(CTX);
            const withdrawn = await fixture.harness.commit(
                (tx) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
            );
            expect(withdrawn?.status).toBe("unanswered");
            expect(withdrawn?.reason).toBe("aborted");
            expect(withdrawn?.entry).toBeUndefined();

            // 4. deliver 相短睡唤醒后检测撤回 → 升位重投 :re1 → idle 落位 → faux 消化
            releaseGate();
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成完成]"))
                    && t.assistant.some((x) => x.includes("已收到"));
            }, 20_000);
            expect(injected).toBe(true);

            // 5. 新 requestId 已落 transcript；旧 id 永久作废（unanswered 死记录）
            const re1 = await fixture.harness.commit(
                (tx) => tx.submissionByRequest(fixture.rootId, `${REQUEST_ID}:re1`), CTX,
            );
            expect(re1?.entry).toBeDefined();
            const dead = await fixture.harness.commit(
                (tx) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
            );
            expect(dead?.status).toBe("unanswered");

            // 6. 任务终态 completed（disposition=completed：送达后才收尾）
            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
            expect((settled.state.outcome.result as { disposition?: string } | null)?.disposition).toBe("completed");
            expect(settled.state.outcome.result).toMatchObject({
                disposition:"completed",
                delivery:{status:"delivered",requestId:`${REQUEST_ID}:re1`,conversationId:fixture.rootId,
                    submissionId:re1?.id,entryId:re1?.entry,answerStatus:"done"},
            });

        } finally {
            releaseGate();
            await fixture.close();
        }
    }, 45_000);

    it("回执排队等待不烧投递窗口：快进超窗后撤回仍重投（对位音乐侧 GYJClient-21925 回归）", async () => {
        // queued 是健康等待，每周期重锚 lastAttemptAt——排队超过 2 分钟窗口后被
        // 撤回，重投窗口仍是满的（旧语义从首投起算会直接超窗放弃、吞掉通知）
        routeQueryAndDownload(
            { status: "succeeded", content: { url: DOWNLOAD_URL } },
            () => new Response(mp4Bytes(), { status: 200, headers: { "content-length": "64" } }),
        );
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const hangStep: FauxResponseStep = async (_context, options) => {
            await Promise.race([
                gate,
                new Promise<never>((_, reject) => {
                    options?.signal?.addEventListener("abort", () => reject(new Error("faux gate aborted")), { once: true });
                }),
            ]);
            return fauxAssistantMessage([fauxText("已收到，稍后向用户转达。")]);
        };
        const fixture = await openHarness({ fakeClock: true, firstStep: hangStep });
        try {
            const root = (await fixture.harness.conversation(fixture.rootId, CTX))!;
            await root.submit({ type: "input", content: "占住主会话" }, CTX);

            const taskId = await createVideoTask(fixture, {
                taskId: "upstream-window-1",
                sessionId: "vid-agent-1",
                caption: "海浪",
                model: "MiniMax-H3",
            });
            fixture.harness.resume();
            const REQUEST_ID = "video-report:minimax:upstream-window-1";
            const queued = await until(async () => {
                const record = await fixture.harness.commit(
                    (tx) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
                );
                return record?.status === "queued";
            });
            expect(queued).toBe(true);

            // 用条件等待替代真实定时（无时序余量问题）：① 首投后 deliver 相已 sleeping
            // （锚 = 首投时刻）；② 跳 3 分钟（超 2 分钟窗口）+ resume 立即唤醒 →
            // queued 分支必须把锚重设为跳后时刻（锚等于新时钟 = 重锚发生过，且任务仍在睡）
            expect(await untilSleepingWith(fixture, taskId, (cp) => cp.phase === "deliver")).toBe(true);
            fixture.fakeNow.value += 3 * 60_000;
            fixture.harness.resume();
            expect(await untilSleepingWith(
                fixture, taskId, (cp) => cp.phase === "deliver" && cp.awaitingSettlement === true,
            )).toBe(true);

            // 撤回 queued 回执 → gate 放行 + 时钟快进唤醒：重投窗口未烧 → :re1 重投送达
            await root.abort(CTX);
            releaseGate();
            fixture.fakeNow.value += 10_000;
            fixture.harness.resume();
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[视频生成完成]"))
                    && t.assistant.some((x) => x.includes("已收到"));
            }, 20_000);
            expect(injected).toBe(true);

            const re1 = await fixture.harness.commit(
                (tx) => tx.submissionByRequest(fixture.rootId, `${REQUEST_ID}:re1`), CTX,
            );
            expect(re1?.entry).toBeDefined();
            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            releaseGate();
            await fixture.close();
        }
    }, 45_000);

    it("deliver 相初始哨兵 lastAttemptAt=0 经停机 ≥ 2 分钟恢复时，先落盘锚点并完成首次投递（不跳过首投）", async () => {
        const commits: unknown[] = [];
        const admit = vi.fn(async () => {});
        const recoveredAt = 9_500_000;
        const fakeRuntime = {
            conversationId: "conv-1" as ConversationId,
            now: () => recoveredAt,
            commit: vi.fn(async (fn: any) => {
                const next = await fn({
                    submissionByRequest: async () => undefined,
                    scanTasks: async () => ({ items: [] }),
                });
                if (next !== undefined) commits.push(next);
            }),
            conversation: vi.fn(async () => ({ admit })),
            taskId: 99,
        };
        const fakeTask = {
            abortRequested: false,
            input: {
                provider: "minimax",
                taskId: "downtime-vid-1",
                sessionId: "vid-agent-1",
                caption: "日出",
                model: "MiniMax-H3",
            },
            state: {
                checkpoint: {
                    phase: "deliver",
                    requestId: "video-report:minimax:downtime-vid-1",
                    report: "[视频生成完成] MiniMax-H3 已生成：日出",
                    reportData: {
                        status: "completed",
                        model: "MiniMax-H3",
                        caption: "日出",
                        taskId: "downtime-vid-1",
                        placement: "standalone",
                        queuePreview: "日出",
                    },
                    status: "completed",
                    attempt: 0,
                    lastAttemptAt: 0,
                },
            },
        };

        await VideoGenTask.definition.phases.deliver(fakeTask as any, fakeRuntime as any, CTX);
        expect(admit).toHaveBeenCalledTimes(1);
        expect(commits[0]).toMatchObject({
            status: "sleeping",
            checkpoint: { lastAttemptAt: recoveredAt, awaitingSettlement: true },
        });
        expect(commits).toHaveLength(1);
        expect(commits[0]).toMatchObject({ signals: [expect.anything()] });
    });
});
