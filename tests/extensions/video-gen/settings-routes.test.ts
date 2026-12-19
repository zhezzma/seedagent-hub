/**
 * video-gen 设置 REST 路由测试（GET / PUT /settings）：
 * - GET：默认渠道清单与未配置标注、失效 defaultProvider 保留原值并标记 invalid、
 *   密钥掩码不回显明文、MiniMax 有效默认值与脏值原样保留标记 invalid；
 * - PUT：defaultProvider 校验（trim / 未注册拒绝）、掩码保持已存密钥、
 *   新密钥覆盖/清空移除、模型档位非法组合拒绝（Lite+2K / Max+4s / 4.5 / 5abc / 非 http URL）、
 *   合并写保留未知字段与其他渠道切片、非对象切片写出对象、磁盘异常转 500。
 */
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_FIELD_MASK } from "@/shared/model-selection.js";
import {
    createVideoGenSettingsRoutes,
    type VideoGenSettingsPayload,
} from "@/extensions/video-gen/settings-routes.js";

const state = { config: {} as Record<string, any> };
const updateSpy = vi.fn();
const logError = vi.fn();

const app = new Hono();
app.route(
    "/",
    createVideoGenSettingsRoutes({
        config: {
            get: <T>() => state.config as T,
            update: (updater: (cur: any) => any) => {
                updateSpy("video-gen", updater);
                state.config = updater(state.config);
                return state.config;
            },
        } as never,
        log: { error: logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    }),
);

async function getSettings(): Promise<{ status: number; body: { ok: true; payload: VideoGenSettingsPayload } }> {
    const res = await app.request("/settings");
    return { status: res.status, body: await res.json() };
}

async function putSettings(body: unknown): Promise<{ status: number; body: any }> {
    const res = await app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
}

const BASE_PUT_BODY = {
    defaultProvider: "",
    minimax: {
        baseUrl: "",
        apiKey: "",
        defaultModel: "MiniMax-H3",
        defaultResolution: "768P",
        defaultDuration: "5",
        aigcWatermark: false,
    },
};

const SAVED_MINIMAX_SLICE = {
    baseUrl: "https://api.minimax.cn",
    apiKey: "",
    defaultModel: "MiniMax-H3",
    defaultResolution: "768P",
    defaultDuration: 5,
    aigcWatermark: false,
};

describe("video-gen settings routes", () => {
    beforeEach(() => {
        updateSpy.mockReset();
        logError.mockReset();
        state.config = {};
    });

    it("GET：空配置返回默认值、渠道未配置状态与 12 档时长", async () => {
        const { status, body } = await getSettings();
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            defaultProvider: "",
            defaultProviderInvalid: false,
            providers: [{ id: "minimax", label: "MiniMax", configured: false }],
            minimax: {
                baseUrl: "https://api.minimax.cn",
                apiKey: "",
                defaultModel: "MiniMax-H3",
                defaultResolution: "768P",
                defaultDuration: "5",
                aigcWatermark: false,
            },
        });
        expect(body.payload.options.durations).toHaveLength(12);
        expect(body.payload.options.durations.map((d) => d.value)).toEqual([
            "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15",
        ]);
    });

    it("GET：已配置密钥以掩码占位，不回显明文", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-real-secret" } } };
        const { body } = await getSettings();
        expect(body.payload.minimax.apiKey).toBe(SECRET_FIELD_MASK);
        expect(body.payload.providers[0].configured).toBe(true);
        expect(JSON.stringify(body)).not.toContain("sk-real-secret");
    });

    it("GET：手改 defaultProvider 带空白按 trim 回显；失效值保留并标记 invalid", async () => {
        state.config = { defaultProvider: " minimax " };
        expect((await getSettings()).body.payload.defaultProvider).toBe("minimax");

        state.config = { defaultProvider: "ghost" };
        const { body } = await getSettings();
        expect(body.payload.defaultProvider).toBe("ghost");
        expect(body.payload.defaultProviderInvalid).toBe(true);

        const rejected = await putSettings({ ...BASE_PUT_BODY, defaultProvider: "ghost" });
        expect(rejected.status).toBe(400);
        expect(rejected.body.error).toBe("未知的视频提供商：ghost。可用：minimax。");
        expect(updateSpy).not.toHaveBeenCalled();

        expect((await putSettings({ ...BASE_PUT_BODY, defaultProvider: "" })).status).toBe(200);
        expect((await putSettings({ ...BASE_PUT_BODY, defaultProvider: "minimax" })).status).toBe(200);
    });

    it("GET：脏 defaultModel / defaultResolution / defaultDuration 原样保留并标记 invalid，PUT 严格拦截", async () => {
        state.config = {
            providers: {
                minimax: {
                    defaultModel: "MiniMax-H9",
                    defaultResolution: "4K",
                    defaultDuration: 4.5,
                },
            },
        };
        const { body } = await getSettings();
        expect(body.payload.minimax.defaultModel).toBe("MiniMax-H9");
        expect(body.payload.minimax.defaultResolution).toBe("4K");
        expect(body.payload.minimax.defaultDuration).toBe("4.5");
        expect(body.payload.options.models.at(-1)).toMatchObject({ value: "MiniMax-H9", invalid: true });
        expect(body.payload.options.resolutions.at(-1)).toMatchObject({ value: "4K", invalid: true });
        expect(body.payload.options.durations.at(-1)).toMatchObject({ value: "4.5", invalid: true });

        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...BASE_PUT_BODY.minimax, defaultModel: "MiniMax-H9" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...BASE_PUT_BODY.minimax, defaultResolution: "4K" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...BASE_PUT_BODY.minimax, defaultDuration: "4.5" } })).status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it("PUT：合法输入合并写入（掩码保留旧密钥、保留未知字段与其它渠道切片）", async () => {
        state.config = {
            futureField: "keep-me",
            providers: { minimax: { extra: 1, apiKey: "sk-old" }, other: { x: 1 } },
        };
        const { status, body } = await putSettings({
            ...BASE_PUT_BODY,
            defaultProvider: " minimax ",
            minimax: { ...BASE_PUT_BODY.minimax, apiKey: SECRET_FIELD_MASK },
        });
        expect(status).toBe(200);
        expect(body.ok).toBe(true);
        expect(body.payload.defaultProvider).toBe("minimax");
        expect(body.payload.minimax.apiKey).toBe(SECRET_FIELD_MASK);
        expect(state.config).toEqual({
            futureField: "keep-me",
            defaultProvider: "minimax",
            providers: {
                other: { x: 1 },
                minimax: { extra: 1, ...SAVED_MINIMAX_SLICE, apiKey: "sk-old" },
            },
        });
    });

    it("PUT：新密钥覆盖、清空移除", async () => {
        state.config = { providers: { minimax: { apiKey: "sk-old" } } };
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...BASE_PUT_BODY.minimax, apiKey: "sk-new" } })).status).toBe(200);
        expect(state.config.providers.minimax.apiKey).toBe("sk-new");

        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...BASE_PUT_BODY.minimax, apiKey: "" } })).status).toBe(200);
        expect(state.config.providers.minimax.apiKey).toBe("");
    });

    it("PUT：模型档位非法组合与非法输入全部拒绝且不落盘", async () => {
        const mm = { ...BASE_PUT_BODY.minimax, baseUrl: "https://api.minimax.cn" };
        expect((await putSettings({ ...BASE_PUT_BODY, defaultProvider: 123 })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: "oops" })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultModel: "MiniMax-H3-Lite", defaultResolution: "2K" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultModel: "MiniMax-H3-Max", defaultDuration: "4" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultDuration: "16" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultDuration: "4.5" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultDuration: "5abc" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, defaultDuration: true } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, baseUrl: "ftp://x" } })).status).toBe(400);
        expect((await putSettings({ ...BASE_PUT_BODY, minimax: { ...mm, baseUrl: "not-a-url" } })).status).toBe(400);
        expect(updateSpy).not.toHaveBeenCalled();
    });

    it.each([
        ["string", "oops"],
        ["null", null],
        ["array", ["x"]],
    ])("providers.minimax 被手改成 %s：GET 用默认值，PUT 写出对象", async (_label, slice) => {
        state.config = { providers: { minimax: slice } };
        expect((await getSettings()).body.payload.minimax).toMatchObject({
            baseUrl: "https://api.minimax.cn",
            apiKey: "",
        });
        expect((await putSettings(BASE_PUT_BODY)).status).toBe(200);
        expect(state.config.providers.minimax).toEqual(SAVED_MINIMAX_SLICE);
    });

    it("PUT：配置写入抛错返回 500", async () => {
        updateSpy.mockImplementationOnce(() => {
            throw new Error("disk full");
        });
        const { status, body } = await putSettings(BASE_PUT_BODY);
        expect(status).toBe(500);
        expect(body.error).toContain("保存失败");
        expect(logError).toHaveBeenCalledTimes(1);
    });
});
