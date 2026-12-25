import { effectScope } from "vue";
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
    getThinkingLevelLabel,
    splitModelId,
    useAvailableModels,
    type ExtensionHostContext,
    type HostModelGroup,
} from "@seedagent/sdk/ui";

describe("ext-ui-sdk 通用模型与思考档辅助函数", () => {
    it("splitModelId 按首个 / 拆分 provider 与可能含 / 的 modelId", () => {
        expect(splitModelId("openai/gpt-5")).toEqual({ provider: "openai", model: "gpt-5" });
        expect(splitModelId("openrouter/anthropic/claude-sonnet-4")).toEqual({
            provider: "openrouter",
            model: "anthropic/claude-sonnet-4",
        });
        expect(splitModelId("")).toBeNull();
        expect(splitModelId("gpt-5")).toBeNull();
        expect(splitModelId("/gpt-5")).toBeNull();
        expect(splitModelId("openai/")).toBeNull();
    });

    it("getThinkingLevelLabel 支持中英文标准档位并原样保留未知档位", () => {
        expect(getThinkingLevelLabel("off", "zh-CN")).toBe("关闭");
        expect(getThinkingLevelLabel("high", "zh-CN")).toBe("复杂");
        expect(getThinkingLevelLabel("xhigh", "en-US")).toBe("Extreme");
        expect(getThinkingLevelLabel("custom-level", "zh-CN")).toBe("custom-level");
    });

    it("useAvailableModels 直接复用宿主权威 availableModels 并响应式跟随变更，不做额外 /api/models 回退", () => {
        const hostGroups: HostModelGroup[] = [{ provider: "anthropic", models: [{ id: "claude-sonnet-4", name: "Claude Sonnet 4" }] }];
        const apiGet = vi.fn();
        let onChangeCb: ((snap: { availableModels: HostModelGroup[] }) => void) | undefined;
        const ctxWithHost = {
            state: {
                get: () => ({ availableModels: hostGroups }),
                onChange: (cb: (snap: { availableModels: HostModelGroup[] }) => void) => {
                    onChangeCb = cb;
                    return () => {};
                },
            },
            api: { get: apiGet },
        } as unknown as ExtensionHostContext;

        const models = useAvailableModels(ctxWithHost);
        expect(models.value).toEqual(hostGroups);
        expect(apiGet).not.toHaveBeenCalled();

        const nextGroups: HostModelGroup[] = [{ provider: "openai", models: [{ id: "gpt-5", name: "GPT-5" }] }];
        onChangeCb?.({ availableModels: nextGroups });
        expect(models.value).toEqual(nextGroups);

        const ctxEmpty = {
            state: {
                get: () => ({ availableModels: [] }),
                onChange: () => () => {},
            },
            api: { get: apiGet },
        } as unknown as ExtensionHostContext;

        expect(useAvailableModels(ctxEmpty).value).toEqual([]);
        expect(apiGet).not.toHaveBeenCalled();
    });

    it("useAvailableModels 支持 effectScope 自动退订与显式 dispose() 幂等退订", () => {
        const off = vi.fn();
        let onChangeCb: ((snap: { availableModels: HostModelGroup[] }) => void) | undefined;
        const ctx = {
            state: {
                get: () => ({ availableModels: [] }),
                onChange: (cb: (snap: { availableModels: HostModelGroup[] }) => void) => {
                    onChangeCb = cb;
                    return off;
                },
            },
        } as unknown as ExtensionHostContext;

        const off2 = vi.fn();
        const ctx2 = {
            state: {
                get: () => ({ availableModels: [] }),
                onChange: (cb: (snap: { availableModels: HostModelGroup[] }) => void) => {
                    onChangeCb = cb;
                    return off2;
                },
            },
        } as unknown as ExtensionHostContext;
        const models = useAvailableModels(ctx2);
        models.dispose();
        models.dispose();
        expect(off2).toHaveBeenCalledTimes(1);
        onChangeCb?.({ availableModels: [{ provider: "openai", models: [{ id: "gpt-5", name: "GPT-5" }] }] });
        expect(models.value).toEqual([]);
    });
});

describe("TraceHeaderConfig 与 trace-helpers 契约校验", () => {
    const headerSrc = readFileSync(
        resolve("src/extensions/subagents/ui-src/TraceHeaderConfig.vue"),
        "utf-8",
    );
    const helpersSrc = readFileSync(
        resolve("src/extensions/subagents/ui-src/trace-helpers.ts"),
        "utf-8",
    );

    it("复用 ModelPicker 与 ThinkingLevelPicker 切换模型和思考档，且思考档读取服务端 thinkingLevels 字段", () => {
        expect(headerSrc).toContain("ModelPicker");
        expect(headerSrc).toContain("ThinkingLevelPicker");
        expect(headerSrc).toContain("splitModelId");
        expect(headerSrc).toContain("res?.thinkingLevels");
        expect(headerSrc).not.toContain("availableThinkingLevels");
        expect(headerSrc).not.toContain("ModelSelectMenuContent");
        expect(headerSrc).toMatch(/ctx\.api\.ext<SubagentRuntimeConfig>\(/);
    });

    it("具备 configKey + saveEpoch 竞态防线与 404/409 内联错误提示，且未设模型时不隐藏配置行", () => {
        const loadFn = headerSrc.slice(
            headerSrc.indexOf("async function loadRuntimeConfig"),
            headerSrc.indexOf("async function saveRuntimeConfig"),
        );
        expect(loadFn).toContain("const epoch = saveEpoch;");
        expect((loadFn.match(/if \(epoch !== saveEpoch\) return;/g) ?? []).length).toBe(2);

        const saveFn = headerSrc.slice(headerSrc.indexOf("async function saveRuntimeConfig"));
        const claimAt = saveFn.indexOf("const epoch = ++saveEpoch;");
        expect(claimAt).toBeGreaterThan(-1);
        expect(claimAt).toBeLessThan(saveFn.indexOf("await ctx.api.ext"));
        expect((saveFn.match(/if \(epoch !== saveEpoch\) return;/g) ?? []).length).toBe(2);
        expect(saveFn).toContain("e?.code === 404 || e?.code === 409");
        expect((headerSrc.match(/configKey\.value !== key/g) ?? []).length).toBeGreaterThanOrEqual(4);
        expect(headerSrc).not.toContain("Boolean(provider.value && model.value)");
    });

    it("trace-helpers 透传 turns 并按 eventSessionKey 过滤 ext.subagent_trace 事件", () => {
        expect(helpersSrc).toContain("turns: typeof r.usage?.turns === \"number\" ? r.usage.turns : undefined");
        expect(helpersSrc).toContain("if (eventSessionKey && eventSessionKey !== sessionKey) return;");
    });

    it("实际模型按宿主抽屉同款游标跟踪：重载先清空、最新一次拉取胜出、头部只读 meta.actualModelRef", () => {
        expect(helpersSrc).toContain("advanceTraceModelCursor(");
        expect(helpersSrc).toContain("if (offset === 0) observed.delete(tabId);");
        expect(helpersSrc).toContain("seq === fetchSeq.get(tabId)");
        expect(helpersSrc).not.toMatch(/observed\.get\([^)]*\)\?\.index/);
        expect(headerSrc).toContain("?.actualModelRef");
    });
});
