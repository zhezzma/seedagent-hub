// tests/extensions/open-code-review/settings-routes.test.ts
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { configureOcrConfig } from "@/extensions/open-code-review/config.js";
import {
    createOpenCodeReviewSettingsRoutes,
    type SettingsRoutesDeps,
} from "@/extensions/open-code-review/settings-routes.js";

let extensionConfig: Record<string, unknown>;
let capturedExtensionName: string | undefined;

const state = {
    authorizedModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryModels: [] as Array<{ type: string; provider: string; id: string }>,
    registryError: null as Error | null,
};

function groupCatalog(entries: Array<{ provider: string; id: string }>) {
    const byProvider = new Map<string, string[]>();
    for (const entry of entries) {
        const list = byProvider.get(entry.provider) ?? [];
        list.push(entry.id);
        byProvider.set(entry.provider, list);
    }
    return [...byProvider.entries()].map(([provider, models]) => ({ provider, models }));
}

const modelsDomain = {
    listAuthorizedCatalog: async () => {
        if (state.registryError) throw state.registryError;
        return groupCatalog(state.authorizedModels);
    },
    listCatalog: async () => {
        if (state.registryError) throw state.registryError;
        return groupCatalog(state.registryModels);
    },
};

function createApp(deps: SettingsRoutesDeps = {}) {
    const app = new Hono();
    app.route("/", createOpenCodeReviewSettingsRoutes({ models: modelsDomain as never, ...deps }));
    return app;
}

async function putJson(app: Hono, body: unknown) {
    const res = await app.request("/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
}

describe("open-code-review settings routes", () => {
    beforeEach(() => {
        extensionConfig = {};
        capturedExtensionName = undefined;
        configureOcrConfig({
            get: () => extensionConfig,
            update: (updater) => {
                capturedExtensionName = "open-code-review";
                extensionConfig = updater(extensionConfig ?? {});
                return extensionConfig;
            },
        } as never);
        state.authorizedModels = [
            { type: "chat", provider: "openai", id: "gpt-4o" },
            { type: "chat", provider: "openai", id: "gpt-4o-mini" },
            { type: "chat", provider: "anthropic", id: "claude-sonnet-4" },
        ];
        state.registryModels = [...state.authorizedModels];
        state.registryError = null;
    });

    it("GET /settings：无配置时返回默认值与授权模型分组", async () => {
        const app = createApp({ readStatus: () => ({ installed: false }) });
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(body.ok).toBe(true);
        expect(body.payload).toMatchObject({
            timeoutMinutes: 15,
            useSessionModel: true,
            reviewModel: "",
            concurrency: 2,
            maxGitProcs: "",
            maxTokens: "",
            maxTokensBudget: "",
            maxTools: "",
            budgetMinutes: "",
            exclude: "",
            ruleFile: "",
            noFilter: false,
            batch: "default",
            noPlan: false,
            noDedup: false,
            noSummary: false,
        });
        expect(body.payload.modelGroups.map((g: { provider: string }) => g.provider)).toEqual([
            "anthropic",
            "openai",
        ]);
    });

    it("GET /settings：已有配置与显式 reviewModel 正确回显；非法 reviewModel 视为未配置", async () => {
        extensionConfig = {
            timeoutMinutes: 7,
            reviewModel: "openai/gpt-4o",
            concurrency: 6,
            maxGitProcs: 8,
            maxTokens: 12000,
            maxTokensBudget: 500000,
            maxTools: 80,
            budgetMinutes: 10,
            exclude: "**/dist/**",
            ruleFile: "/rules/team.json",
            noFilter: true,
            batch: "by-directory",
            noPlan: true,
            noDedup: true,
            noSummary: true,
        };
        const app = createApp();
        const body = (await (await app.request("/settings")).json()) as any;
        expect(body.payload).toMatchObject({
            timeoutMinutes: 7,
            useSessionModel: false,
            reviewModel: "openai/gpt-4o",
            concurrency: 6,
            maxGitProcs: "8",
            maxTokens: "12000",
            maxTokensBudget: "500000",
            maxTools: "80",
            budgetMinutes: "10",
            exclude: "**/dist/**",
            ruleFile: "/rules/team.json",
            noFilter: true,
            batch: "by-directory",
            noPlan: true,
            noDedup: true,
            noSummary: true,
        });

        extensionConfig = { reviewModel: "gpt-4o" };
        const badBody = (await (await app.request("/settings")).json()) as any;
        expect(badBody.payload.useSessionModel).toBe(true);
        expect(badBody.payload.reviewModel).toBe("");
    });

    it("GET /settings：注册表不可用时仍返回空 modelGroups", async () => {
        state.registryError = new Error("ModelBridge is not built");
        extensionConfig = { reviewModel: "openai/gpt-4o" };
        const app = createApp();
        const res = await app.request("/settings");
        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(body.payload.modelGroups).toEqual([]);
        expect(body.payload.reviewModel).toBe("openai/gpt-4o");
    });

    const basePut = {
        useSessionModel: true,
        noFilter: false,
        noPlan: false,
        noDedup: false,
        noSummary: false,
    };

    it("PUT /settings：timeout / 调优参数 / scan 选项校验与持久化", async () => {
        const app = createApp();

        expect((await putJson(app, { ...basePut, timeoutMinutes: "  " })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 0 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: -1 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 1.5 })).status).toBe(400);
        const tooHigh = await putJson(app, { ...basePut, timeoutMinutes: 9999 });
        expect(tooHigh.status).toBe(400);
        expect(tooHigh.body.error).toContain("120");

        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, concurrency: 0 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, concurrency: 2.5 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, concurrency: "abc" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, concurrency: 33 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, maxGitProcs: -1 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, maxTokens: "12x" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, maxTokensBudget: 0 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, maxTools: -3 })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, budgetMinutes: "ten" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, batch: "by-mood" })).status).toBe(400);

        const over = await putJson(app, { ...basePut, timeoutMinutes: 20, budgetMinutes: "21" });
        expect(over.status).toBe(400);
        expect(over.body.error).toContain("兑底超时");

        // 预算等于超时允许
        const eq = await putJson(app, { ...basePut, timeoutMinutes: 20, budgetMinutes: "20" });
        expect(eq.status).toBe(200);
        expect(capturedExtensionName).toBe("open-code-review");
        expect(extensionConfig).toMatchObject({ timeoutMinutes: 20, budgetMinutes: 20 });

        // 全量合法调优写入（含 trim）
        const full = await putJson(app, {
            useSessionModel: true,
            timeoutMinutes: "30",
            concurrency: " 6 ",
            maxGitProcs: "8",
            maxTokens: "12000",
            maxTokensBudget: "500000",
            maxTools: "80",
            budgetMinutes: "10",
            exclude: " **/dist/** ",
            ruleFile: " /rules/team.json ",
            noFilter: true,
            batch: "by-language",
            noPlan: true,
            noDedup: true,
            noSummary: true,
        });
        expect(full.status).toBe(200);
        expect(extensionConfig).toEqual({
            timeoutMinutes: 30,
            concurrency: 6,
            maxGitProcs: 8,
            maxTokens: 12000,
            maxTokensBudget: 500000,
            maxTools: 80,
            budgetMinutes: 10,
            exclude: "**/dist/**",
            ruleFile: "/rules/team.json",
            noFilter: true,
            batch: "by-language",
            noPlan: true,
            noDedup: true,
            noSummary: true,
        });

        // 留空 / default 清除可选键并保留无关字段
        extensionConfig = { exclude: "old", batch: "none", noFilter: true, unrelated: "keep" };
        const cleared = await putJson(app, { ...basePut, timeoutMinutes: 20, batch: "default" });
        expect(cleared.status).toBe(200);
        expect(extensionConfig).toEqual({ timeoutMinutes: 20, concurrency: 2, unrelated: "keep" });
    });

    it("PUT /settings：审查模型选择、注册表校验与 fail-closed", async () => {
        const app = createApp();

        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, useSessionModel: "on" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, useSessionModel: false, reviewModel: "" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, useSessionModel: false, reviewModel: "ghost/gpt-4o" })).status).toBe(400);
        expect((await putJson(app, { ...basePut, timeoutMinutes: 20, useSessionModel: false, reviewModel: "openai/no-such" })).status).toBe(400);

        const setOk = await putJson(app, {
            ...basePut,
            timeoutMinutes: 20,
            useSessionModel: false,
            reviewModel: "openai/gpt-4o",
        });
        expect(setOk.status).toBe(200);
        expect(extensionConfig.reviewModel).toBe("openai/gpt-4o");

        // 注册表不可用时：未改模型放行，改模型 fail-closed
        state.registryError = new Error("ModelBridge is not built");
        const sameModel = await putJson(app, {
            ...basePut,
            timeoutMinutes: 25,
            noFilter: true,
            useSessionModel: false,
            reviewModel: "openai/gpt-4o",
        });
        expect(sameModel.status).toBe(200);
        expect(extensionConfig).toMatchObject({ timeoutMinutes: 25, noFilter: true, reviewModel: "openai/gpt-4o" });

        const changeModel = await putJson(app, {
            ...basePut,
            timeoutMinutes: 30,
            useSessionModel: false,
            reviewModel: "openai/gpt-4o-mini",
        });
        expect(changeModel.status).toBe(400);
        expect(changeModel.body.error).toBe("模型注册表未就绪，暂无法校验提供者与模型");

        // 切回 session 模型清除 reviewModel
        const reset = await putJson(app, { ...basePut, timeoutMinutes: 25, useSessionModel: true });
        expect(reset.status).toBe(200);
        expect(extensionConfig.reviewModel).toBeUndefined();
    });

    it("PUT /settings：持久化失败返回 500", async () => {
        const app = createApp({
            saveConfigImpl: () => {
                throw new Error("磁盘不可写");
            },
        });
        const { status, body } = await putJson(app, { ...basePut, timeoutMinutes: 20 });
        expect(status).toBe(500);
        expect(body.error).toBe("写入配置失败: 磁盘不可写");
    });

    it("/vendor：status / install / check-update 与并发互斥", async () => {
        let installed = false;
        let release!: (v: { version: string }) => void;
        const gate = new Promise<{ version: string }>((resolve) => {
            release = resolve;
        });

        const app = createApp({
            readStatus: () => (installed ? { installed: true, version: "1.12.3" } : { installed: false }),
            installOcr: async () => {
                const v = await gate;
                installed = true;
                return v;
            },
            fetchLatest: async () => "1.13.0",
        });

        const s1 = (await (await app.request("/vendor/status")).json()) as any;
        expect(s1.ok).toBe(true);
        expect(s1.payload.installed).toBe(false);
        expect(s1.payload.statusText).toContain("未安装");
        expect(s1.payload.statusText).toContain("OCR_BIN");

        const installReq = app.request("/vendor/install", { method: "POST" });
        const dupRes = await app.request("/vendor/install", { method: "POST" });
        expect(dupRes.status).toBe(409);
        const checkWhileInstalling = await app.request("/vendor/check-update", { method: "POST" });
        expect(checkWhileInstalling.status).toBe(409);

        const midStatus = (await (await app.request("/vendor/status")).json()) as any;
        expect(midStatus.payload.installing).toBe(true);
        expect(midStatus.payload.installButtonLabel).toBe("安装中…");

        release({ version: "1.12.3" });
        const installRes = await installReq;
        expect(installRes.status).toBe(200);
        const installBody = (await installRes.json()) as any;
        expect(installBody.ok).toBe(true);
        expect(installBody.payload.installed).toBe(true);
        expect(installBody.payload.statusText).toContain("1.12.3");
        expect(installBody.payload.statusText).toContain("1.13.0");

        const checkRes = await app.request("/vendor/check-update", { method: "POST" });
        expect(checkRes.status).toBe(200);
        const checkBody = (await checkRes.json()) as any;
        expect(checkBody.payload.latest).toBe("1.13.0");
    });

    it("/vendor：install 与 check-update 失败返回 500 并在 status 中保留错误", async () => {
        const app = createApp({
            readStatus: () => ({ installed: false }),
            installOcr: async () => {
                throw new Error("网络不通");
            },
            fetchLatest: async () => {
                throw new Error("HTTP 500");
            },
        });
        const failInstall = await app.request("/vendor/install", { method: "POST" });
        expect(failInstall.status).toBe(500);
        const sAfterInstall = (await (await app.request("/vendor/status")).json()) as any;
        expect(sAfterInstall.payload.error).toBe("网络不通");
        expect(sAfterInstall.payload.statusText).toContain("ocr 安装失败");

        const failCheck = await app.request("/vendor/check-update", { method: "POST" });
        expect(failCheck.status).toBe(500);
        const sAfterCheck = (await (await app.request("/vendor/status")).json()) as any;
        expect(sAfterCheck.payload.error).toBe("HTTP 500");
        expect(sAfterCheck.payload.statusText).toContain("ocr 版本检查失败");
    });
});
