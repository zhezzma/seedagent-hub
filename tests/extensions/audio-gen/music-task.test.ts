/**
 * StepMusic 音乐生成 durable 任务（seed.audio.music-gen）集成测试：
 * 真实 Harness + MemoryStorage + faux provider + audio-gen extension。
 *
 * 断言面（对位 subagents 的 BackgroundReporter 测试结构）：
 * - SUCCESS：轮询 → 存盘（真实 audio-storage 落 tmp）→ [音乐生成完成] 回执
 *   注入主会话（followUp 驱动新 run，faux 消化）→ 任务 terminal completed；
 * - FAILED：[音乐生成失败] 回执（stage：message + taskId）注入 → 终态；
 * - 存盘失败（非法 sessionId）：保存失败回执透因 → 终态；
 * - 10 分钟硬顶（注入 now 假时钟快进）：超时回执（带 taskId）→ 终态；
 * - abortTask：直接终态 aborted，不注入任何回执。
 *
 * fetch 打桩 queryMusicTask 上游（submit/query POST）；config/paths/host-hooks/
 * logger 模块级 mock（extension 导入链）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { configMock, wsBroadcastMock, emitExtensionEventMock, bridge } = vi.hoisted(() => ({
    configMock: { config: {} as any },
    wsBroadcastMock: vi.fn(),
    emitExtensionEventMock: vi.fn(),
    // sessionOps 桥接：stopMusicTask/快照线经 withDockedBranchDocs 拿 harness——
    // 动态指向当前用例的 fixture（mock 工厂闭包读取）
    bridge: {} as { harness?: any; conversationId?: any },
}));

// 注册表桩：向 findMusicTaskProvider 注入替身渠道（twin 等），未注入时走真注册表
const registryMock = vi.hoisted(() => ({ extra: [] as any[] }));
vi.mock("@/extensions/audio-gen/providers/index.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/audio-gen/providers/index.js")>();
    return {
        ...actual,
        findMusicTaskProvider: (id: string) => registryMock.extra.find((p) => p.id === id) ?? actual.findMusicTaskProvider(id),
    };
});

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import { relative } from "node:path";
import { decodeSessionId, isSafeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/audio-gen/index.js";
import { createMusicTaskSupport } from "@/extensions/audio-gen/music-task.js";
import { stepMusicTaskProvider } from "@/extensions/audio-gen/providers/stepmusic.js";

const state = { dataRoot: "" };

const CTX: Context = BACKGROUND_CONTEXT;

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

const mockCtx = {
    config: {
        get: () => configMock.config,
        update: vi.fn(),
        host: () => ({ disabledExtensions: [], serverPort: 3000 }),
        onChange: () => () => {},
    },
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, kind: string) => {
            const parsed = isSafeSessionId(sid) ? decodeSessionId(sid) : undefined;
            if (!parsed) throw new Error(`Invalid session id for audio dir: ${JSON.stringify(sid)}`);
            return join(state.dataRoot, "agents", parsed.agentId, "sessions", sid, kind);
        },
        assetUrl: (abs: string) => `/assets/${relative(state.dataRoot, abs).replace(/\\/g, "/")}`,
    },
    sessions: {
        withDockedBranchDocs: async (_sessionId: string, read: any) => read(bridge.harness, bridge.conversationId),
    },
    events: {
        emit: emitExtensionEventMock,
        broadcast: (payload: unknown) => wsBroadcastMock("ext_event", payload),
    },
} as unknown as ExtensionContext;

const { MusicGenTask, stopMusicTask } = createMusicTaskSupport(mockCtx);
const extension = activate(mockCtx).extension!;

interface Fixture {
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    close: () => Promise<void>;
    /** 假时钟读写（仅超时用例的 Harness 注入 now） */
    fakeNow: { value: number };
}

/** faux 路由：任何模型请求（含 [音乐生成…] 回执消化）统一 ack */
function ackResponses(): FauxResponseStep[] {
    const route: FauxResponseStep = () => fauxAssistantMessage([fauxText("已收到，稍后向用户转达。")]);
    return Array.from({ length: 40 }, () => route);
}

/** query 上游的 JSON 响应（恒 HTTP 200，业务态在 body） */
function queryResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function openHarness(options?: { fakeClock?: boolean; firstStep?: FauxResponseStep }): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    // firstStep：首响应位插入自定义步（如挂起 gate 制造主会话 busy 窗口）
    faux.setResponses(options?.firstStep ? [options.firstStep, ...ackResponses()] : ackResponses());

    const registry = createRegistry();
    registry.install(extension);

    const fakeNow = { value: Date.now() };
    const harness = await Harness.open(
        new MemoryStorage(),
        {
            models,
            registry,
            // 超时用例注入假时钟（sleeping 任务 deadline 落在此时钟上）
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

/** 直接创建音乐后台任务（对位工具音乐分支的 createTask 形态）。
 *  经 root conversation 的 commit（tx 绑定会话，conversation-owned 任务无需再传 conversationId）。 */
async function createMusicTask(
    fixture: Fixture,
    input: { provider: string; taskId: string; sessionId: string; caption: string },
) {
    const root = await fixture.harness.conversation(fixture.rootId, CTX);
    return root!.commit(
        (tx) => tx.createTask(MusicGenTask, input, { ownership: { kind: "conversation" }, background: true }),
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

/** 最小合法 mp3 字节（base64 走 JSON 通道，无魔数校验，任意字节即可；用 ID3 头便于肉眼核对） */
function mp3Bytes(): Uint8Array {
    const buf = Buffer.alloc(64, 1);
    buf.write("ID3", 0, "ascii");
    return new Uint8Array(buf);
}

describe("StepMusic 音乐生成 durable 任务（真实 Harness）", () => {
    let dataRoot = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        wsBroadcastMock.mockClear();
        emitExtensionEventMock.mockClear();
        bridge.harness = undefined;
        bridge.conversationId = undefined;
        dataRoot = mkdtempSync(join(tmpdir(), "seedagent-music-"));
        state.dataRoot = dataRoot;
        configMock.config = { providers: { stepmusic: { apiKey: "sk-sm", responseFormat: "mp3" } } };
        registryMock.extra = [];
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-music-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("SUCCESS：存盘 + [音乐生成完成] 回执注入主会话并驱动新 run → 任务 completed", async () => {
        // 首轮 query 即 SUCCESS（base64 mp3）
        fetchMock.mockResolvedValue(
            queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
        );
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-ok-1",
                sessionId: "snd-agent-1",
                caption: "A soul and R&B song, female vocal, D minor",
            });
            fixture.harness.resume();

            // 回执注入 + 主会话消化（faux ack）
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成完成]"))
                    && t.assistant.some((x) => x.includes("已收到"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[音乐生成完成]"))!;
            expect(report).toContain("StepMusic 已生成：A soul and R&B song, female vocal, D minor");
            // Markdown 播放链接指向 /assets（存盘目录锚 agentDir/sessions/<sid>/audio）
            expect(report).toMatch(/\[🔊 播放\]\(\/assets\/agents\/snd-agent\/sessions\/snd-agent-1\/audio\/sound-[^)]+\.mp3\)/);

            // 真实存盘：agents/snd-agent/sessions/snd-agent-1/audio/ 下有 mp3 文件
            const audioDir = join(dataRoot, "agents", "snd-agent", "sessions", "snd-agent-1", "audio");
            expect(existsSync(audioDir)).toBe(true);
            expect(readdirSync(audioDir).some((f) => f.endsWith(".mp3"))).toBe(true);

            // 任务终态 completed；query 请求体带 task_id + Bearer 头
            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");

            expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.stepfun.com/v1/audio/music/query");
            expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({
                Authorization: "Bearer sk-sm",
            });
            expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
                task_id: "upstream-ok-1",
            });

            // ── 状态面推送（终态后相位收尾有竞态，轮询等待后断言结构）──
            // 慢线 WS 广播：ext.music_state（终态清单带该曲 completed）+ ext.music_report
            const pushed = await until(() =>
                wsBroadcastMock.mock.calls.some(([, payload]) => payload?.event === "ext.music_state")
                && wsBroadcastMock.mock.calls.some(([, payload]) => payload?.event === "ext.music_report"),
            );
            expect(pushed).toBe(true);
            expect(wsBroadcastMock).toHaveBeenCalledWith(
                "ext_event",
                expect.objectContaining({
                    sessionId: "snd-agent-1",
                    event: "ext.music_state",
                    data: expect.objectContaining({
                        musics: expect.arrayContaining([
                            expect.objectContaining({ taskId: "upstream-ok-1", status: "completed", provider: "stepmusic" }),
                        ]),
                    }),
                }),
            );
            expect(wsBroadcastMock).toHaveBeenCalledWith(
                "ext_event",
                expect.objectContaining({
                    sessionId: "snd-agent-1",
                    event: "ext.music_report",
                    data: expect.objectContaining({ taskId: "upstream-ok-1", status: "completed" }),
                }),
            );
            // 快线：emitExtensionEvent（SSE 扇出面）至少一次 ext.music_state
            expect(emitExtensionEventMock).toHaveBeenCalledWith(
                "snd-agent-1",
                "ext.music_state",
                expect.objectContaining({ musics: expect.any(Array) }),
            );
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("同会话两渠道返回同一上游 taskId：各自投递回执（requestId 按渠道隔离，不互相顶掉）", async () => {
        // 替身渠道 twin 复用 StepMusic 的 HTTP 适配（同一查询路由），只换 id/label
        registryMock.extra = [{ ...stepMusicTaskProvider, id: "twin", label: "Twin" }];
        configMock.config = {
            providers: {
                stepmusic: { apiKey: "sk-sm", responseFormat: "mp3" },
                twin: { apiKey: "sk-tw", responseFormat: "mp3" },
            },
        };
        // 每次查询返回新的 Response（body 只能读一次）
        fetchMock.mockImplementation(async () =>
            queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
        );
        const fixture = await openHarness();
        try {
            const first = await createMusicTask(fixture, { provider: "stepmusic", taskId: "dup-1", sessionId: "snd-agent-1", caption: "甲" });
            const second = await createMusicTask(fixture, { provider: "twin", taskId: "dup-1", sessionId: "snd-agent-1", caption: "乙" });
            fixture.harness.resume();

            const both = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.filter((x) => x.startsWith("[音乐生成完成]")).length === 2;
            });
            expect(both).toBe(true);
            for (const id of ["music-report:stepmusic:dup-1", "music-report:twin:dup-1"]) {
                const record = await fixture.harness.commit((tx) => tx.submissionByRequest(fixture.rootId, id), CTX);
                expect(record, id).toBeDefined();
            }
            await fixture.harness.waitForTask(first, CTX);
            await fixture.harness.waitForTask(second, CTX);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("FAILED：[音乐生成失败] 回执（stage：message + taskId）注入 → 任务 completed", async () => {
        fetchMock.mockResolvedValue(
            queryResponse({ status: "FAILED", error: { stage: "censor", message: "content blocked" } }),
        );
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-fail-1",
                sessionId: "snd-agent-1",
                caption: "摇滚",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成失败]"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[音乐生成失败]"))!;
            expect(report).toContain("原因：censor：content blocked");
            expect(report).toContain("（taskId: upstream-fail-1）");
            // 失败路径无存盘
            expect(existsSync(join(dataRoot, "agents", "snd-agent", "sessions", "snd-agent-1", "audio"))).toBe(false);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("存盘失败（非法 sessionId）：保存失败回执透因 → 任务 completed", async () => {
        fetchMock.mockResolvedValue(
            queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
        );
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-save-1",
                sessionId: "../evil", // isSafeSessionId 拒绝 → saveSessionAudio 抛错
                caption: "爵士",
            });
            fixture.harness.resume();

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成失败]"));
            });
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[音乐生成失败]"))!;
            expect(report).toContain("音频保存失败");
            expect(report).toContain("Invalid session id");
            expect(report).toContain("（taskId: upstream-save-1）");

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("10 分钟硬顶（假时钟快进）：超时回执（带 taskId）注入 → 任务 completed", async () => {
        // query 恒 PENDING：唯一出路是硬顶
        fetchMock.mockResolvedValue(queryResponse({ status: "PENDING" }));
        const fixture = await openHarness({ fakeClock: true });
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-slow-1",
                sessionId: "snd-agent-1",
                caption: "史诗交响",
            });
            fixture.harness.resume();

            // 先等首轮 poll 发出（startedAt 已随首轮落盘），再快进 11 分钟：
            // 下一轮 5s 唤醒时 elapsed ≥ 10 分钟硬顶 → 超时回执
            expect(await until(async () => fetchMock.mock.calls.length >= 1)).toBe(true);
            fixture.fakeNow.value += 11 * 60_000;

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成失败]"));
            }, 15_000);
            expect(injected).toBe(true);

            const t = await transcriptText(fixture);
            const report = t.user.find((x) => x.startsWith("[音乐生成失败]"))!;
            expect(report).toContain("生成超时");
            expect(report).toContain("（taskId: upstream-slow-1）");

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("abortTask：任务直接终态 aborted，不注入任何回执", async () => {
        fetchMock.mockResolvedValue(queryResponse({ status: "PENDING" }));
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-abort-1",
                sessionId: "snd-agent-1",
                caption: "lo-fi",
            });
            fixture.harness.resume();

            const outcome = await fixture.harness.abortTask(taskId, CTX);
            expect(["marked", "terminal"]).toContain(outcome);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("aborted");

            // 终态后不再有注入（等一个轮询间隔验证静默）
            await new Promise((resolve) => setTimeout(resolve, 6_000));
            const t = await transcriptText(fixture);
            expect(t.user.some((x) => x.startsWith("[音乐生成"))).toBe(false);
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("stopMusicTask：显式停止在飞任务 → aborted 终态 + 按钮线响应带回新清单并推送", async () => {
        fetchMock.mockResolvedValue(queryResponse({ status: "PENDING" }));
        const fixture = await openHarness();
        bridge.harness = fixture.harness;
        bridge.conversationId = fixture.rootId;
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-stop-1",
                sessionId: "snd-agent-1",
                caption: "lo-fi",
            });
            fixture.harness.resume();

            // 不存在/已终态的任务：ok:false（404 语义文案）
            const missing = await stopMusicTask("snd-agent-1", "no-such-task");
            expect(missing.ok).toBe(false);

            const result = await stopMusicTask("snd-agent-1", "upstream-stop-1");
            expect(result.ok).toBe(true);
            const stopped = result.musics.find((m) => m.taskId === "upstream-stop-1");
            expect(stopped?.status).toBe("aborted");
            expect(stopped?.provider).toBe("stepmusic");
            expect(stopped?.caption).toBe("lo-fi");

            // 按钮线响应即推送（快线同步；慢线 fire-and-forget，轮询等待 flush 后断言结构）
            expect(emitExtensionEventMock).toHaveBeenCalledWith(
                "snd-agent-1",
                "ext.music_state",
                { musics: result.musics },
            );
            const wsFlushed = await until(() =>
                wsBroadcastMock.mock.calls.some(
                    ([, payload]) => payload?.event === "ext.music_state" && payload?.sessionId === "snd-agent-1",
                ),
            );
            expect(wsFlushed).toBe(true);
            expect(wsBroadcastMock).toHaveBeenCalledWith("ext_event", {
                sessionId: "snd-agent-1",
                event: "ext.music_state",
                data: { musics: result.musics },
            });

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("aborted");
        } finally {
            await fixture.close();
        }
    }, 30_000);

    it("回执被会话中止撤回 → deliver 相升位重投 → 送达后终态（生产 bug 回归）", async () => {
        // 复现 GYJClient-8710：主会话 busy 期回执排队，用户停止会话 →
        // withdrawQueuedInputs 撤回回执（旧 requestId 永久作废）→ deliver 相
        // 检测撤回换新 requestId 重投，回执不丢
        fetchMock.mockResolvedValue(
            queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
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

            // 2. 音乐任务 SUCCESS → poll 转 deliver 首投 → 回执 queued（busy 入队）
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-withdraw-1",
                sessionId: "snd-agent-1",
                caption: "city pop",
            });
            fixture.harness.resume();
            const REQUEST_ID = "music-report:stepmusic:upstream-withdraw-1";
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
                return t.user.some((x) => x.startsWith("[音乐生成完成]"))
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
    }, 30_000);

    it("回执排队等待不烧投递窗口：快进超窗后撤回仍重投（GYJClient-21925 回归）", async () => {
        // 复现 GYJClient-21925：回执排在长 busy 会话后 > 2 分钟，旧版窗口从
        // 首投起算把排队等待也烧掉——abort 撤回后的唤醒直接超窗放弃（8 首里
        // 7 条通知被吞）。新语义：queued 是健康等待，每周期重锚——超窗后撤回，
        // 重投窗口仍是满的
        fetchMock.mockResolvedValue(
            queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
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

            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-window-1",
                sessionId: "snd-agent-1",
                caption: "city pop",
            });
            fixture.harness.resume();
            const REQUEST_ID = "music-report:stepmusic:upstream-window-1";
            const queued = await until(async () => {
                const record = await fixture.harness.commit(
                    (tx) => tx.submissionByRequest(fixture.rootId, REQUEST_ID), CTX,
                );
                return record?.status === "queued";
            });
            expect(queued).toBe(true);

            // 排队等待超过 2 分钟窗口。sleeping 唤醒是真实定时器（延迟按假时钟
            // 差计算），一次性大跳不会加速定时器——先等一轮真实唤醒（queued 分支
            // 重锚），再跳 3 分钟等下一轮唤醒。旧版窗口从首投起算：此轮唤醒即超窗
            // 放弃吞通知；新版 queued 重锚不烧窗口——任务不得终态
            const before=await fixture.harness.commit(
                async tx => (await tx.scanTasks({},50)).items.find(t=>t.id===taskId),CTX);
            expect(before?.state).toMatchObject({status:"sleeping",checkpoint:{awaitingSettlement:true}});
            fixture.fakeNow.value += 3 * 60_000;
            fixture.harness.resume();
            const after=await fixture.harness.commit(
                async tx => (await tx.scanTasks({},50)).items.find(t=>t.id===taskId),CTX);
            expect(after?.state).toEqual(before?.state);

            // 停止按钮撤回 queued 回执（旧 id 作废）→ gate 放行 + 时钟快进：
            // 下一轮真实唤醒（≤5s）时重投窗口未烧（上轮刚重锚）→ :re1 重投
            // → idle 落位 → faux 消化
            await root.abort(CTX);
            releaseGate();
            fixture.fakeNow.value += 10_000;
            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成完成]"))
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

    it("deliver 相 lastAttemptAt 为非有限坏值（NaN/Infinity）时直接超窗收尾，不死循环空转", async () => {
        const commits: unknown[] = [];
        const fakeRuntime = {
            conversationId: "conv-1" as ConversationId,
            now: () => 1_000_000,
            commit: vi.fn(async (fn: any) => {
                const next = await fn({
                    submissionByRequest: async () => undefined,
                    scanTasks: async () => ({ items: [] }),
                });
                if (next !== undefined) commits.push(next);
            }),
            conversation: vi.fn(),
        };
        const fakeTask = {
            abortRequested: false,
            input: {
                provider: "stepmusic",
                taskId: "bad-ts-1",
                sessionId: "snd-agent-1",
                caption: "test",
            },
            state: {
                checkpoint: {
                    phase: "deliver",
                    requestId: "music-report:stepmusic:bad-ts-1",
                    report: "[音乐生成完成] test",
                    status: "completed",
                    attempt: 0,
                    lastAttemptAt: Number.NaN,
                },
            },
        };

        await MusicGenTask.definition.phases.deliver(fakeTask as any, fakeRuntime as any, CTX);
        expect(commits).toEqual([
            { status: "terminal", outcome: { status: "completed", result: { disposition: "completed", delivery: {status:"undelivered",reason:"delivery-window-expired",requestId:fakeTask.state.checkpoint.requestId} } } },
        ]);
        expect(fakeRuntime.conversation).not.toHaveBeenCalled();
    });

    it("deliver 相初始哨兵 lastAttemptAt=0 经长时间停机恢复时，仍先落盘锚点并完成首次投递", async () => {
        const commits: unknown[] = [];
        const admit = vi.fn(async () => {});
        const recoveredAt = 9_000_000;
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
                provider: "stepmusic",
                taskId: "downtime-first-deliver-1",
                sessionId: "snd-agent-1",
                caption: "test",
            },
            state: {
                checkpoint: {
                    phase: "deliver",
                    requestId: "music-report:stepmusic:downtime-first-deliver-1",
                    report: "[音乐生成完成] test",
                    reportData: {
                        status: "completed",
                        provider: "stepmusic",
                        caption: "test",
                        taskId: "downtime-first-deliver-1",
                        placement: "standalone",
                        queuePreview: "test",
                    },
                    status: "completed",
                    attempt: 0,
                    lastAttemptAt: 0,
                },
            },
        };

        await MusicGenTask.definition.phases.deliver(fakeTask as any, fakeRuntime as any, CTX);
        expect(admit).toHaveBeenCalledTimes(1);
        expect(commits[0]).toMatchObject({
            status: "sleeping",
            checkpoint: { lastAttemptAt: recoveredAt, awaitingSettlement: true },
        });
        expect(commits).toHaveLength(1);
        expect(commits[0]).toMatchObject({ signals: [expect.anything()] });
    });
});
