/**
 * generate_video 工具 execute 层测试（官方 defineTool 形态）：
 * - 文生视频：本地校验 → 创建请求（ratio 缺省 16:9、无上传）→ durable 任务登记
 *   → 提交文本（后台语义 + 不提前声称完成）；
 * - 首帧图：先本地解析再上传（mm_file:// 引用进 content），先上传后创建；
 * - 失败面：素材本地校验在联网前（fetch 0 次）、apiKey 缺失指引设置页、会话身份
 *   缺失不提交、上传失败不创建任务、图生视频 ratio 忽略提示。
 *
 * paths 与 logger 都要 mock（index 导入链 image-assets → session-data-cleanup
 * → logger 构造器会 mkdir）；对位 audio-gen generate-sound-tool.test.ts 的 api 桩。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
    config: {} as any,
    /** 工具的 tx.createTask 桩（单个测试注入；返回假本地任务 id） */
    createTaskMock: undefined as undefined | ((...args: unknown[]) => Promise<string>),
}));

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

vi.mock("@/config/config.js", () => ({
    configManager: {
        getExtensionConfig: () => state.config,
        updateExtensionConfig: vi.fn(),
    },
}));
vi.mock("@/agent/contracts/host-hooks.js", () => ({
    registerSessionDeleteHook: vi.fn(),
    registerSessionPurgeHook: vi.fn(),
}));
vi.mock("@/utils/logger.js", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
// seed-docs（身份文档链）真实执行，但其底层读 paths/logsDir：mock 到 OS tmp
vi.mock("@/config/paths.js", () => ({
    paths: {
        root: "/tmp/video-gen-tool-test-root",
        logsDir: join(tmpdir(), "seedagent-videogen-tool-test-logs"),
        agentsRoot: join(tmpdir(), "seedagent-videogen-tool-test-agents"),
        agentDir: (id: string) => `/tmp/agents/${id}`,
        agentWorkspaceDir: (id: string) => `/tmp/agents/${id}/workspace`,
        projectToolsDir: "/tmp/project-tools",
    },
}));

import type { ExtensionContext } from "@seedagent/sdk";
import { createGenerateVideoTool, activate } from "@/extensions/video-gen/index.js";
import { createVideoTaskSupport } from "@/extensions/video-gen/video-task.js";

const mockCtx = {
    id: "video-gen",
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    config: { get: <T>() => state.config as T, update: vi.fn() },
    paths: {
        sessionMediaDir: (sid: string, sub: string) => `/tmp/sessions/${sid}/${sub}`,
        assetUrl: (p: string) => `/assets/${p}`,
    },
    sessions: {
        readAgentId: async (api: { snapshot: (token: unknown) => Promise<{ agentId?: string } | undefined> }) =>
            (await api.snapshot({ definition: { kind: "seed.agentIdentity" } }))?.agentId,
        resolveSessionScopeId: async (_api: unknown, convId: unknown) => convId,
        withDockedBranchDocs: async () => undefined,
    },
    events: { emit: vi.fn() },
    host: {
        media: {
            isUnreachableWindowsDrivePath: () => false,
            resolveImageUrlToPath: (u: string) => u,
        },
    },
} as unknown as ExtensionContext;
const videoSupport = createVideoTaskSupport(mockCtx);
const VideoGenTask = videoSupport.VideoGenTask;
const extension = activate(mockCtx).extension;

const CTX = {} as never;

/** 官方 ToolExecutionApi 桩（sessionId 自 api.conversationId；进度经 output）。 */
function makeApi(options?: { identity?: "none"; cwd?: string }) {
    return {
        conversationId: "test-sid",
        async snapshot(token: unknown) {
            if (options?.identity === "none") return undefined; // 身份缺失分支
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "vid-agent" };
            return undefined;
        },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
        // 工具按 env.cwd 解析工作区相对路径素材；缺省 undefined → process.cwd()
        env: options?.cwd ? { cwd: options.cwd } : undefined,
        // commit 执行 change 并把 tx.createTask 捕获进 state（状态推送 commit 用 scanTasks）
        commit: async (change: (tx: unknown) => unknown, _context: unknown) =>
            change({
                createTask: state.createTaskMock ?? (() => { throw new Error("createTask 桩未配置"); }),
                scanTasks: async () => ({ items: [] }),
            }),
    } as never;
}

async function exec(params: any, options?: { identity?: "none"; cwd?: string }) {
    const api = makeApi(options);
    const result = await createGenerateVideoTool(mockCtx, videoSupport).execute(params, api, CTX);
    return { result, api };
}

/** 上传成功响应（int64 file_id 从原文提取；123 无精度问题，够用） */
function uploadOk(fileId = 123): Response {
    return new Response(
        `{"file":{"file_id":${fileId},"bytes":7},"base_resp":{"status_code":0,"status_msg":"success"}}`,
        { status: 200, headers: { "content-type": "application/json" } },
    );
}

function createOk(taskId: string): Response {
    return new Response(JSON.stringify({ task_id: taskId }), { status: 200, headers: { "content-type": "application/json" } });
}

describe("generate_video", () => {
    let wsDir = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        state.config = {};
        state.createTaskMock = undefined;
        wsDir = mkdtempSync(join(tmpdir(), "video-gen-tool-ws-"));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        if (wsDir.startsWith(join(tmpdir(), "video-gen-tool-ws-"))) {
            rmSync(wsDir, { recursive: true, force: true });
        }
    });

    it("文生视频：创建请求体 ratio=16:9、无上传；createTask 入参与提交文本正确", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-1");
        fetchMock.mockResolvedValueOnce(createOk("t-1"));

        const { result } = await exec({ prompt: "海边" });

        // 唯一一次联网 = 创建任务（无素材上传）
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toBe("https://api.minimax.cn/v2/video_generation");
        expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-v" });
        const body = JSON.parse((init as RequestInit).body as string);
        expect(body.ratio).toBe("16:9");
        expect(body.content).toEqual([{ type: "text", text: "海边" }]);
        expect(body.model).toBe("MiniMax-H3");

        // durable 任务入参（caption 截断、sessionId 身份编码、渠道路由键）
        expect(state.createTaskMock).toHaveBeenCalledTimes(1);
        const [taskDef, input] = state.createTaskMock.mock.calls[0];
        expect(taskDef).toBe(VideoGenTask);
        expect(input).toMatchObject({
            taskId: "t-1",
            sessionId: "vid-agent-test-sid",
            model: "MiniMax-H3",
            caption: "海边",
            provider: "minimax",
        });

        // 结果文本：后台异步语义 + 不提前声称完成
        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("已提交到 MiniMax");
        expect(text).toContain("不要声称视频已生成");
        expect(result.details).toMatchObject({
            taskId: "t-1",
            model: "MiniMax-H3",
            resolution: "768P",
            duration: 5,
            mode: "t2v",
            background: true,
            provider: "minimax",
        });
    });

    it("首帧图：先上传后创建，content 里 url 为 mm_file://<id>，上传前有进度提示", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-2");
        const pngPath = join(wsDir, "first.png");
        writeFileSync(pngPath, "pngdata");
        fetchMock.mockResolvedValueOnce(uploadOk(123)).mockResolvedValueOnce(createOk("t-2"));

        const { result, api } = await exec({ prompt: "动起来", firstFrame: pngPath });

        // 两次联网：上传 → 创建（顺序钉住）
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.minimax.cn/v1/files/upload");
        expect(String(fetchMock.mock.calls[1][0])).toBe("https://api.minimax.cn/v2/video_generation");
        const body = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
        expect(body.content[1]).toEqual({ type: "image_url", image_url: { url: "mm_file://123" }, role: "first_frame" });
        // 图生视频不发送 ratio
        expect("ratio" in body).toBe(false);
        // 上传进度提示
        expect((api.output as ReturnType<typeof vi.fn>).mock.calls.some(
            (c: unknown[]) => String(c[0]).includes("正在上传 1 个素材"),
        )).toBe(true);
        expect((result.output as Array<{ text: string }>)[0].text).toContain("已提交");
    });

    it("素材不存在：本地校验先于联网，抛错且 fetch 0 次", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-3");

        await expect(exec({ prompt: "海边", firstFrame: join(wsDir, "missing.png") })).rejects.toThrow(/missing\.png/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(state.createTaskMock).not.toHaveBeenCalled();
    });

    it("未配置 apiKey 抛错含「扩展管理 → 视频生成」且不联网", async () => {
        state.config = {};

        await expect(exec({ prompt: "海边" })).rejects.toThrow(/扩展管理 → 视频生成/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("身份缺失（snapshot 返回 undefined）抛错且未上传", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-5");
        const pngPath = join(wsDir, "first.png");
        writeFileSync(pngPath, "pngdata");

        await expect(exec({ prompt: "海边", firstFrame: pngPath }, { identity: "none" })).rejects.toThrow(/会话身份缺失/);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(state.createTaskMock).not.toHaveBeenCalled();
    });

    it("上传失败：抛错且不创建任务（createVideoTask 未调用）", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-6");
        const pngPath = join(wsDir, "first.png");
        writeFileSync(pngPath, "pngdata");
        fetchMock.mockResolvedValueOnce(new Response(
            JSON.stringify({ base_resp: { status_code: 2013, status_msg: "输入格式信息不正常" } }),
            { status: 200 },
        ));

        await expect(exec({ prompt: "海边", firstFrame: pngPath })).rejects.toThrow(/2013/);
        expect(fetchMock).toHaveBeenCalledTimes(1); // 只发了上传请求
        expect(state.createTaskMock).not.toHaveBeenCalled();
    });

    it("图生视频显式传 ratio：结果文本含「ratio 已忽略」", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-7");
        const pngPath = join(wsDir, "first.png");
        writeFileSync(pngPath, "pngdata");
        fetchMock.mockResolvedValueOnce(uploadOk(9)).mockResolvedValueOnce(createOk("t-7"));

        const { result } = await exec({ prompt: "海边", firstFrame: pngPath, ratio: "9:16" });

        const text = (result.output as Array<{ text: string }>)[0].text;
        expect(text).toContain("ratio 已忽略");
    });

    it("扩展装配：name=video-gen，工具 generate_video，任务 VideoGenTask 随扩展装进 registry", () => {
        expect(extension.name).toBe("video-gen");
        expect(createGenerateVideoTool(mockCtx, videoSupport).name).toBe("generate_video");
        // tasks 在 defineExtension 形态里不可枚举细节，只确认扩展对象存在且工具装配正确
        expect(extension).toBeDefined();
    });

    it("显式 provider 未注册：抛错列出可用 id，且不联网、不建任务", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-v" } } };
        state.createTaskMock = vi.fn(async () => "local-task-8");
        await expect(exec({ prompt: "海边", provider: "ghost" })).rejects.toThrow("未知的视频提供商：ghost");
        expect(fetchMock).not.toHaveBeenCalled();
        expect(state.createTaskMock).not.toHaveBeenCalled();
    });

    it("工具描述：三种模式 / 素材地址形式 / 格式白名单 / 用户附图标注 / 后台异步全在描述里", () => {
        const description = createGenerateVideoTool(mockCtx, videoSupport).description;
        expect(description).toContain("文生视频");
        expect(description).toContain("图生视频");
        expect(description).toContain("多模态参考");
        expect(description).toContain("/assets/agents/<agentId>/sessions/<sid>/video/");
        expect(description).toContain("[用户附图：");
        expect(description).toContain("gif");
        expect(description).toContain("绝对路径");
        expect(description).toContain("相对路径");
        expect(description).toContain("后台");
        // 渠道面：可用提供商清单 + 渠道能力/取消语义 + 按渠道素材规格
        expect(description).toContain("minimax（MiniMax）");
        expect(description).toContain("只有排队中的任务能在上游取消");
        expect(description).toContain("≤12");
        expect(description).toContain("≤30MB");
    });

    it("F17e+F22e：配置了失效的 defaultProvider 或 defaultModel 时直接报错，不联网、不建任务", async () => {
        state.createTaskMock = vi.fn(async () => "local-task-9");

        state.config = { defaultProvider: "ghost", providers: { minimax: { apiKey: "sk-v" } } };
        await expect(exec({ prompt: "海边" })).rejects.toThrow(/默认视频提供商（ghost）未注册/);

        state.config = { defaultProvider: "minimax", providers: { minimax: {} } };
        await expect(exec({ prompt: "海边" })).rejects.toThrow(/默认视频提供商 MiniMax（minimax）未配置 API 密钥/);

        state.config = { providers: { minimax: { apiKey: "sk-v", defaultModel: "MiniMax-H9" } } };
        await expect(exec({ prompt: "海边" })).rejects.toThrow(/默认视频模型（MiniMax-H9）不可用/);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(state.createTaskMock).not.toHaveBeenCalled();
    });
});
