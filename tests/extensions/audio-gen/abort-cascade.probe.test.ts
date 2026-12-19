/**
 * 临时实验用例（abort 级联验证，结论落定后整理为正式回归用例）：
 *
 * 场景对齐用户实测（2026-11-06 16:55 按停止 → "Aborted session"）：
 * 1. 音乐任务 sleeping（PENDING 轮询间隙）时，主会话普通 abort（无选项，
 *    对齐 active-session.abort() 的 conversation.abort(CTX)）；
 * 2. 断言任务存活：继续轮询，上游 SUCCESS 后照常注入回执并 terminal completed；
 * 3. 对照组：abort({background:true}) 才触发 abort handler → terminal aborted。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { configMock } = vi.hoisted(() => ({
    configMock: { config: {} as any },
}));

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage, type ConversationId } from "@earendil-works/pi-durable";
import type { FauxProviderHandle } from "@earendil-works/pi-ai/providers/faux";
import { relative } from "node:path";
import { decodeSessionId, isSafeSessionId, type ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/audio-gen/index.js";
import { createMusicTaskSupport } from "@/extensions/audio-gen/music-task.js";

const state = { dataRoot: "" };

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
        withDockedBranchDocs: vi.fn(async () => undefined),
    },
    events: { emit: vi.fn(), broadcast: vi.fn() },
} as unknown as ExtensionContext;

const { MusicGenTask } = createMusicTaskSupport(mockCtx);
const extension = activate(mockCtx).extension!;

const CTX: Context = BACKGROUND_CONTEXT;

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

interface Fixture {
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
    faux: FauxProviderHandle;
    close: () => Promise<void>;
}

function ackResponses(): FauxResponseStep[] {
    const route: FauxResponseStep = () => fauxAssistantMessage([fauxText("已收到，稍后向用户转达。")]);
    return Array.from({ length: 40 }, () => route);
}

function queryResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

async function openHarness(): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses(ackResponses());

    const registry = createRegistry();
    registry.install(extension);

    const harness = await Harness.open(
        new MemoryStorage(),
        { models, registry },
        CTX,
    );
    const root = await harness.root(CTX, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    return { harness, rootId: root.id, faux, close: async () => { await harness.close(CTX); } };
}

async function createMusicTask(fixture: Fixture, input: { taskId: string; sessionId: string; caption: string }) {
    const root = await fixture.harness.conversation(fixture.rootId, CTX);
    return root!.commit(
        (tx) => tx.createTask(MusicGenTask, input, { ownership: { kind: "conversation" }, background: true }),
        CTX,
    );
}

async function until(check: () => Promise<boolean>, ms = 20_000): Promise<boolean> {
    for (let i = 0; i < ms / 100; i++) {
        if (await check()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return await check();
}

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

function mp3Bytes(): Uint8Array {
    const buf = Buffer.alloc(64, 1);
    buf.write("ID3", 0, "ascii");
    return new Uint8Array(buf);
}

describe("实验：会话 abort 与 background 音乐任务的级联关系", () => {
    let dataRoot = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        dataRoot = mkdtempSync(join(tmpdir(), "seedagent-music-probe-"));
        state.dataRoot = dataRoot;
        configMock.config = { providers: { stepmusic: { apiKey: "sk-sm", responseFormat: "mp3" } } };
    });

    afterEach(async () => {
        vi.unstubAllGlobals();
        if (dataRoot.startsWith(join(tmpdir(), "seedagent-music-probe-"))) {
            rmSync(dataRoot, { recursive: true, force: true });
        }
    });

    it("普通会话 abort（停止按钮路径）不杀 sleeping 的音乐任务：继续轮询 → SUCCESS 照常注入", async () => {
        // 首轮 PENDING → 任务进入 sleeping（abort 恰落在轮询间隙：无 invocation 在跑）
        fetchMock.mockResolvedValue(queryResponse({ status: "PENDING" }));
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-abort-probe-1",
                sessionId: "snd-agent-1",
                caption: "city pop",
            });
            fixture.harness.resume();

            // 等任务进入 sleeping（首轮 query 已发出）
            expect(await until(async () => fetchMock.mock.calls.length >= 1)).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 300));

            // ── 模拟停止按钮：主会话普通 abort（无选项，对齐 active-session.abort()）──
            const root = await fixture.harness.conversation(fixture.rootId, CTX);
            await root!.abort(CTX); // 无选项
            // 实验点 1：abort 后任务非终态
            let afterAbort: Awaited<ReturnType<typeof fixture.harness.waitForTask>> | undefined;
            try {
                afterAbort = await Promise.race([
                    fixture.harness.waitForTask(taskId, CTX),
                    new Promise<undefined>((resolve) => setTimeout(resolve, 500)),
                ]);
            } catch { /* waitForTask 对非终态任务会等到终态，race 兜底 */ }
            console.log("[probe] 普通 abort 后任务快照:", afterAbort ? JSON.stringify(afterAbort.state.status) : "(未终态，仍在轮询)");

            // ── 上游完成：继续轮询应捕捉 SUCCESS 并注入 ──
            fetchMock.mockResolvedValue(
                queryResponse({ status: "SUCCESS", audio: Buffer.from(mp3Bytes()).toString("base64") }),
            );

            const injected = await until(async () => {
                const t = await transcriptText(fixture);
                return t.user.some((x) => x.startsWith("[音乐生成完成]"));
            }, 20_000);
            expect(injected).toBe(true);

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("completed");
        } finally {
            await fixture.close();
        }
    }, 45_000);

    it("对照组：abort({background:true}) 才穿透 → 任务终态 aborted", async () => {
        fetchMock.mockResolvedValue(queryResponse({ status: "PENDING" }));
        const fixture = await openHarness();
        try {
            const taskId = await createMusicTask(fixture, {
                provider: "stepmusic",
                taskId: "upstream-abort-probe-2",
                sessionId: "snd-agent-1",
                caption: "jazz",
            });
            fixture.harness.resume();
            expect(await until(async () => fetchMock.mock.calls.length >= 1)).toBe(true);
            await new Promise((resolve) => setTimeout(resolve, 300));

            const root = await fixture.harness.conversation(fixture.rootId, CTX);
            await root!.abort(CTX, { background: true });

            const settled = await fixture.harness.waitForTask(taskId, CTX);
            expect(settled.state.status).toBe("terminal");
            expect(settled.state.outcome.status).toBe("aborted");

            const t = await transcriptText(fixture);
            expect(t.user.some((x) => x.startsWith("[音乐生成"))).toBe(false);
        } finally {
            await fixture.close();
        }
    }, 45_000);
});
