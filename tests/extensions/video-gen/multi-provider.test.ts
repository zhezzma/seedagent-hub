/**
 * 多渠道区分力测试：注册表桩注入第二家替身渠道 kling（模型 kling-v2、分辨率
 * 含 1080P、无 cancel、只声明 image 素材），钉住「一切从注册表派生 + 按所选
 * 渠道路由」——单渠道（只有 minimax）时以下错误实现不会红：
 * - submit / validate 硬编码走 MiniMax；
 * - 枚举并集只取第一家、参数描述只拼 minimax；
 * - 素材白名单写死 MiniMax 常量；
 * - 工具描述只列 minimax、未声明的素材类别输出 ≤0MB 畸形文案。
 *
 * paths / logger / host-hooks mock 同 generate-video-tool.test.ts（index 导入链
 * 构造器会 mkdir）。
 */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { VideoTaskProvider } from "@/extensions/video-gen/providers/types.js";

const state = vi.hoisted(() => ({
    config: {} as any,
    createTaskMock: undefined as undefined | ((...args: unknown[]) => Promise<string>),
    /** 替身渠道（beforeEach 重建；注册表桩把它排在 minimax 之后） */
    kling: undefined as any,
}));

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

vi.mock("@/extensions/video-gen/providers/index.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/video-gen/providers/index.js")>();
    // index.ts 导入期即装配工具（defineExtension → createGenerateVideoTool），早于
    // beforeEach 注入替身：替身未就绪时只返回真注册表
    const all = () => [...actual.getVideoProviders(), ...(state.kling ? [state.kling] : [])];
    return {
        ...actual,
        getVideoProviders: all,
        findVideoProvider: (id: string) => all().find((p) => p.id === id),
    };
});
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
vi.mock("@/config/paths.js", () => ({
    paths: {
        root: "/tmp/video-gen-multi-test-root",
        logsDir: join(tmpdir(), "seedagent-videogen-multi-test-logs"),
        agentsRoot: join(tmpdir(), "seedagent-videogen-multi-test-agents"),
        agentDir: (id: string) => `/tmp/agents/${id}`,
        agentWorkspaceDir: (id: string) => `/tmp/agents/${id}/workspace`,
        projectToolsDir: "/tmp/project-tools",
    },
}));

import type { ExtensionContext } from "@seedagent/sdk";
import { createGenerateVideoTool } from "@/extensions/video-gen/index.js";
import { createVideoTaskSupport } from "@/extensions/video-gen/video-task.js";
import { buildToolParams, selectVideoProvider, type VideoGenConfigReader } from "@/extensions/video-gen/types.js";
import { minimaxProvider } from "@/extensions/video-gen/providers/minimax.js";

const configApi: VideoGenConfigReader = { get: <T>() => state.config as T };
const mockCtx = {
    id: "video-gen",
    log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    config: configApi,
    paths: {
        sessionMediaDir: (sid: string, sub: string) => `/tmp/sessions/${sid}/${sub}`,
        assetUrl: (p: string) => `/assets/${p}`,
    },
    sessions: {
        readAgentId: async () => "vid-agent",
        resolveSessionScopeId: async () => 1,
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

/** 替身渠道：能力与 MiniMax 不相交（模型/分辨率/素材格式），submit/validate 可观测 */
function makeKling(): VideoTaskProvider {
    return {
        id: "kling",
        label: "Kling",
        description: "替身渠道（测试用），不支持上游取消。",
        models: ["kling-v2"],
        resolutions: ["720P", "1080P"],
        ratios: ["16:9", "9:16"],
        paramNotes: { prompt: "K-prompt", model: "K-model", resolution: "K-res", duration: "K-dur", ratio: "K-ratio" },
        materialRules: "仅支持首帧图",
        materialLimits: { image: { exts: ["gif"], maxBytes: 10 * 1024 * 1024 } },
        isConfigured: (s) => typeof s?.apiKey === "string" && s.apiKey.trim().length > 0,
        validate: vi.fn((input) => ({
            prompt: input.prompt,
            model: "kling-v2",
            resolution: "1080P",
            duration: 5,
            mode: input.firstFrame ? "i2v" : "t2v",
            ratio: input.firstFrame ? undefined : "16:9",
            firstFrame: input.firstFrame,
            lastFrame: undefined,
            referenceImages: [],
            referenceVideos: [],
            referenceAudios: input.referenceAudios ?? [],
            ratioIgnored: false,
        })),
        submit: vi.fn(async () => ({ taskId: "k-1" })),
        query: vi.fn(async () => ({ status: "running" as const })),
    };
}

function makeApi(cwd: string) {
    return {
        conversationId: "test-sid",
        async snapshot(token: unknown) {
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "vid-agent" };
            return undefined;
        },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
        env: { cwd },
        commit: async (change: (tx: unknown) => unknown) =>
            change({
                createTask: state.createTaskMock ?? (() => { throw new Error("createTask 桩未配置"); }),
                scanTasks: async () => ({ items: [] }),
            }),
    } as never;
}

describe("video-gen 多渠道（替身 kling）", () => {
    let wsDir = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        state.kling = makeKling();
        state.config = { providers: { minimax: { apiKey: "sk-m" }, kling: { apiKey: "sk-k" } } };
        state.createTaskMock = vi.fn(async () => "local-k");
        wsDir = mkdtempSync(join(tmpdir(), "video-gen-multi-ws-"));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        if (wsDir.startsWith(join(tmpdir(), "video-gen-multi-ws-"))) {
            rmSync(wsDir, { recursive: true, force: true });
        }
    });

    it("schema：provider 枚举含两家；model/resolution/ratio 为保序并集；参数描述两家各一行", () => {
        const schema = buildToolParams();
        expect(schema.properties.provider).toMatchObject({ enum: ["minimax", "kling"] });
        expect(schema.properties.model).toMatchObject({ enum: [...minimaxProvider.models, "kling-v2"] });
        expect(schema.properties.resolution).toMatchObject({ enum: ["480P", "768P", "2K", "720P", "1080P"] });
        // ratio 并集去重：16:9 / 9:16 已在 MiniMax 清单内，不重复
        expect(schema.properties.ratio).toMatchObject({ enum: [...minimaxProvider.ratios] });
        expect(schema.properties.model.description).toContain("MiniMax：");
        expect(schema.properties.model.description).toContain("Kling：K-model");
        expect(schema.properties.duration.description).toContain("Kling：K-dur");
        expect(schema.properties.provider.description).toContain("kling（Kling）：替身渠道");
    });

    it("工具描述：两家各有能力行与素材规格行；未声明的素材类别写「不支持」而非 ≤0MB", () => {
        const description = createGenerateVideoTool(mockCtx, videoSupport).description;
        expect(description).toContain("  - kling（Kling）：替身渠道（测试用），不支持上游取消。");
        expect(description).toContain("  - Kling：图片 gif ≤10MB；不支持视频素材；不支持音频素材；仅支持首帧图");
        expect(description).toContain("  - MiniMax：图片 jpg/jpeg/png/webp/heic/heif ≤30MB；视频 mp4/mov ≤50MB；音频 wav/mp3 ≤15MB");
        expect(description).not.toContain("≤0MB");
    });

    it("渠道选择：显式 provider / model 反查 / defaultProvider 都能选中 kling；kling 未配置报 Kling（kling）", () => {
        expect(selectVideoProvider(configApi, { provider: "kling" }).provider.id).toBe("kling");
        expect(selectVideoProvider(configApi, { model: "kling-v2" }).provider.id).toBe("kling");
        state.config = { ...state.config, defaultProvider: "kling" };
        expect(selectVideoProvider(configApi, {}).provider.id).toBe("kling");
        state.config = { providers: { minimax: { apiKey: "sk-m" } } };
        expect(() => selectVideoProvider(configApi, { model: "kling-v2" })).toThrow("Kling（kling）未配置 API 密钥。");
    });

    it("渠道选择：显式 provider 与 model 所属渠道错配 → 报错指明模型属于哪家（先于未配置检查）", () => {
        expect(() => selectVideoProvider(configApi, { provider: "minimax", model: "kling-v2" })).toThrow(
            '模型 kling-v2 属于 Kling（kling），与 provider="minimax" 不匹配。请改用 provider="kling"，或省略 provider 按模型自动选择。',
        );
        expect(() => selectVideoProvider(configApi, { provider: "kling", model: " MiniMax-H3 " })).toThrow(
            '模型 MiniMax-H3 属于 MiniMax（minimax），与 provider="kling" 不匹配。',
        );
        // 错配是参数错误，LLM 可自行纠正：即使所显式指定的渠道未配置，也先报错配
        state.config = { providers: { kling: { apiKey: "sk-k" } } };
        expect(() => selectVideoProvider(configApi, { provider: "minimax", model: "kling-v2" })).toThrow("与 provider=\"minimax\" 不匹配");
    });

    it("渠道选择：显式 provider + 本渠道模型 / 未登记模型 → 选中该渠道（未知模型交给 validate 报）", () => {
        expect(selectVideoProvider(configApi, { provider: "kling", model: "kling-v2" }).provider.id).toBe("kling");
        expect(selectVideoProvider(configApi, { provider: "minimax", model: "ghost-model" }).provider.id).toBe("minimax");
    });

    it("渠道选择：defaultProvider 留空时在已配置渠道中随机选择；显式指定失效/未配置渠道时直接报错而非换别家（F17e+F22e）", () => {
        // 留空随机：两个渠道都有机会被抽中
        state.config = { providers: { minimax: { apiKey: "sk-m" }, kling: { apiKey: "sk-k" } } };
        const randomSpy = vi.spyOn(Math, "random");
        try {
            randomSpy.mockReturnValue(0);
            expect(selectVideoProvider(configApi, {}).provider.id).toBe("minimax");
            randomSpy.mockReturnValue(0.99);
            expect(selectVideoProvider(configApi, {}).provider.id).toBe("kling");
        } finally {
            randomSpy.mockRestore();
        }

        // 显式 defaultProvider="kling" 但 kling 未配置密钥（即使 minimax 已配置）：直接报错，绝不静默切到 minimax
        state.config = { defaultProvider: "kling", providers: { minimax: { apiKey: "sk-m" } } };
        expect(() => selectVideoProvider(configApi, {})).toThrow(/默认视频提供商 Kling（kling）未配置 API 密钥/);

        // 显式 defaultProvider="ghost"（未注册）：直接报错，绝不静默切到已配置渠道
        state.config = { defaultProvider: "ghost", providers: { minimax: { apiKey: "sk-m" }, kling: { apiKey: "sk-k" } } };
        expect(() => selectVideoProvider(configApi, {})).toThrow(/默认视频提供商（ghost）未注册/);
    });

    it("渠道选择：手改配置的 defaultProvider 带空白（\" kling \"）按 trim 后命中，不落到随机", () => {
        // 随机钉到首家（minimax）：未 trim 时 " kling " 匹配不到，会落随机选中 minimax
        const random = vi.spyOn(Math, "random").mockReturnValue(0);
        try {
            state.config = { ...state.config, defaultProvider: " kling " };
            expect(selectVideoProvider(configApi, {}).provider.id).toBe("kling");
        } finally {
            random.mockRestore();
        }
    });

    it("execute：provider=kling 走 kling 的 validate/submit（带 kling 切片），不碰 MiniMax 上游；任务输入 provider=kling", async () => {
        const gifPath = join(wsDir, "a.gif");
        writeFileSync(gifPath, "gif");
        const minimaxSubmit = vi.spyOn(minimaxProvider, "submit");
        try {
            const result = await createGenerateVideoTool(mockCtx, videoSupport).execute(
                { prompt: "海边", provider: "kling", firstFrame: gifPath } as never,
                makeApi(wsDir),
                {} as never,
            );

            expect(state.kling.validate).toHaveBeenCalledWith(expect.objectContaining({ prompt: "海边" }), { apiKey: "sk-k" });
            expect(state.kling.submit).toHaveBeenCalledTimes(1);
            const [, materials, settings] = state.kling.submit.mock.calls[0];
            // gif 只在 kling 白名单内：按所选渠道 materialLimits 校验通过
            expect(materials.firstFrame).toMatchObject({ filename: "a.gif", bytes: 3 });
            expect(settings).toEqual({ apiKey: "sk-k" });
            expect(minimaxSubmit).not.toHaveBeenCalled();
            expect(fetchMock).not.toHaveBeenCalled();

            const [, input] = (state.createTaskMock as ReturnType<typeof vi.fn>).mock.calls[0];
            expect(input).toMatchObject({ taskId: "k-1", provider: "kling", model: "kling-v2" });
            expect((result.output as Array<{ text: string }>)[0].text).toContain("已提交到 Kling（kling-v2，1080P，5 秒）");
        } finally {
            minimaxSubmit.mockRestore();
        }
    });

    it("execute：所选渠道未声明的素材类别（kling 的参考音频）本地拒绝，不提交", async () => {
        const mp3Path = join(wsDir, "v.mp3");
        writeFileSync(mp3Path, "mp3");
        await expect(createGenerateVideoTool(mockCtx, videoSupport).execute(
            { prompt: "海边", provider: "kling", referenceAudios: [mp3Path] } as never,
            makeApi(wsDir),
            {} as never,
        )).rejects.toThrow("当前视频提供商不支持音频素材");
        expect(state.kling.submit).not.toHaveBeenCalled();
    });
});
