/**
 * image-gen 漏图安全网（pi-durable 官方形态，T11-B）。
 *
 * 旧 agent_end（差集更新）+ agent_settled（补发）→ GenerationTask 钩子增量记账：
 * - generate_image execute 成功 → 新 URL 记入 pending；
 * - afterResponse（每条终态 assistant 消息）→ 已展示 URL 移出 pending（仅认
 *   Markdown 图片语法；裸 URL / Markdown 链接不算展示，留给补发兜底）；
 * - onYield（run 最终答案边界；retry/continuation 是独立 run 各自触发）→ 补发
 *   剩余漏图（generated_image custom 条目，引擎句柄免锁写缝 postCustomEntry
 *   落流；2026-10-11 gamer 楔死修复 F3，调度线上下文不回穿 sessionOps.ensure）。
 * - sessionObserver（watch 侧 run_end）→ 中止/失败收尾的 run 不触发 onYield
 *   （durable abort 直接 endRun），残留 pending 在 run_end 结算补发（写通道
 *   active.postCustomMessage，不回穿 enginePool）；补发前销账尾部 assistant
 *   （aborted partial 不触发 afterResponse）。
 * 补发失败保留 pending，下一边界重试。
 */
import { describe, expect, it, vi } from "vitest";
import { initImageGenTestContext } from "./setup-ctx.js";

const { state } = vi.hoisted(() => ({
    state: {
        generateOpenai: vi.fn(async (): Promise<Array<{ data: string; mimeType: string }>> => [
            { data: "abc", mimeType: "image/png" },
        ]),
        saveSessionImage: vi.fn(async () => ({
            absPath: "/tmp/test.png",
            url: "/assets/images/session/test-sid/image-test.png",
        })),
        postCustomMessage: vi.fn(async () => undefined),
        getBranchEntries: vi.fn(async () => []),
    },
}));

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({
    generateOpenai: state.generateOpenai,
}));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({
    generateGeminiChat: vi.fn(),
}));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({
    generateOpenaiChat: vi.fn(),
}));
vi.mock("@/extensions/image-gen/image-storage.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/image-gen/image-storage.js")>();
    return {
        ...actual,
        saveSessionImage: state.saveSessionImage,
    };
});
vi.mock("@/extensions/image-gen/types.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/extensions/image-gen/types.js")>();
    return {
        ...actual,
        getModels: () => [{
            model: "test-model",
            provider: "test-provider",
            generateType: "openai",
            description: "test",
            editable: false,
        }],
        findModelEntry: (id: string) => id === "test-model" ? {
            model: "test-model",
            provider: "test-provider",
            generateType: "openai",
            description: "test",
            editable: false,
        } as any : undefined,
        pickRandomModel: () => "test-model",
        buildModelDescription: () => "test",
        buildToolParams: actual.buildToolParams,
    };
});

import { activate, createGenerateImageTool, sessionObserver } from "@/extensions/image-gen/index.js";

function extractMarkdownImageUrlsLocal(text: string): string[] {
    const urls: string[] = [];
    const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
        urls.push(m[1]);
    }
    return urls;
}

const testCtx = initImageGenTestContext({
    config: {
        imageModels: [{
            model: "test-model",
            provider: "test-provider",
            generateType: "openai",
            description: "test",
            editable: false,
        }],
    },
    media: {
        extractMarkdownImageUrls: extractMarkdownImageUrlsLocal,
        imageMimeFromPath: (url: string) => {
            const lower = url.toLowerCase();
            if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
            if (lower.endsWith(".webp")) return "image/webp";
            if (lower.endsWith(".gif")) return "image/gif";
            return "image/png";
        },
    },
    sessions: {
        readAgentId: async (read: any) => {
            const id = await read?.snapshot?.({ definition: { kind: "seed.agentIdentity" } });
            return id?.agentId;
        },
        resolveSessionScopeId: async (read: any, conversationId: unknown) => {
            const meta = await read?.snapshot?.({ definition: { kind: "seed.meta" } });
            return meta?.ownerSessionId ?? String(conversationId);
        },
        branchEntries: async () => state.getBranchEntries(),
        postCustomEntry: async (_agentId: string, _conversationId: unknown, kind: string, data: unknown) => {
            await state.postCustomMessage(kind, data);
        },
        trackRunEndWork: (_sessionId: string, work: Promise<unknown>) => work,
    },
});
const { extension } = await activate(testCtx);

/** GenerationTask 钩子面（官方 HookRegistration：{task, handlers}；find 取代下标，避免 hooks 数组追加新项破坏隐式顺序契约）。 */
const generationRegistration = (extension.hooks ?? []).find((h) => h.task === "pi.generation") as unknown as {
    handlers: {
        afterResponse: (message: unknown, api: unknown) => void;
        onYield: (answer: unknown, api: unknown) => Promise<void>;
    };
};
const generationHandlers = generationRegistration.handlers;

/** 钩子侧 api 桩（conversationId 即记账键；snapshot 提供 agent 身份）。数字 id：
 *  补发链 sessionId 铸造/回解（encodeSessionIdFromConversationId + decodeSessionId）
 *  要求 `${agentId}-<数字>` 编码可往返（修复 F3 后补发路径新增 decode 回解）。 */
const HOOK_API = {
    conversationId: 7,
    async snapshot(token: unknown) {
        if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "img-agent" };
        return undefined;
    },
} as never;

function makeToolApi() {
    return {
        conversationId: 7,
        models: imageModelsStub(),
        async snapshot(token: unknown) {
            if ((token as any)?.definition?.kind === "seed.agentIdentity") return { agentId: "img-agent" };
            return undefined;
        },
        env: { cwd: "D:/tmp/ws" },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
    } as never;
}

// ─── 分支隔离用例的桩：模拟 seed.meta 归属章（两分支解析到同一根会话）───

/** 生产形态：分支 seed.meta 带 ownerSessionId 归属章 → resolveSessionScopeId 反查到同一根。 */
const branchSnapshot = async function (token: unknown) {
    const kind = (token as any)?.definition?.kind;
    if (kind === "seed.agentIdentity") return { agentId: "img-agent" };
    if (kind === "seed.meta") return { ownerSessionId: "7" };
    return undefined;
};

/** Models 正门桩（与 makeToolApi 的 models 桩同款：走真适配器 + 模拟 applyAuth 注入） */
function imageModelsStub() {
    return {
        getProvider: vi.fn(() => ({ id: "test-provider", baseUrl: "http://localhost", getModels: () => [] })),
        generateImages: vi.fn(async (model: any, context: any, options: any) => {
            const adapters = await import("@/extensions/image-gen/images-adapters.js");
            return adapters.generateOpenaiImages(model, context, { ...options, apiKey: options?.apiKey ?? "key" });
        }),
    };
}

function branchToolApi(conversationId: string) {
    return {
        conversationId,
        models: imageModelsStub(),
        snapshot: branchSnapshot,
        env: { cwd: "D:/tmp/ws" },
        output: vi.fn(),
        details: vi.fn(async () => {}),
        agent: vi.fn(async () => ({ model: undefined, thinkingLevel: "off", extensions: [], tools: [], sections: [] })),
    } as never;
}

function branchHookApi(conversationId: string) {
    return {
        conversationId,
        snapshot: branchSnapshot,
    } as never;
}

/** ActiveSession 桩（sessionObserver 观察面）：id/conversationId/observe/
 *  getBranchEntries/postCustomMessage/registerAbortFinalizer；emit 手工派发事件给
 *  已注册观察者，finalizers 收集 abort 收线钩子供用例手动触发（模拟 abort() 的
 *  同步 await 语义：逐个 await）。 */
function makeActive(overrides: Record<string, unknown> = {}) {
    const listeners = new Set<(event: unknown) => Promise<void> | void>();
    const finalizers: Array<() => void | Promise<void>> = [];
    const active: Record<string, unknown> = {
        id: "img-agent-7",
        conversationId: 7,
        getBranchEntries: state.getBranchEntries,
        postCustomMessage: state.postCustomMessage,
        registerAbortFinalizer(finalize: () => void | Promise<void>) {
            finalizers.push(finalize);
        },
        observe(listener: (event: unknown) => Promise<void> | void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };
    Object.assign(active, overrides);
    return {
        active: active as never,
        finalizers,
        emit: async (event: unknown) => {
            for (const listener of listeners) await listener(event);
        },
    };
}

const CTX = {} as never;

/** generate_image 工具执行（官方三参签名；api 可注入指定分支的桩）。 */
async function execTool(params: any = { prompt: "test", model: "test-model", contextTurns: 0 }, api: any = makeToolApi()) {
    return createGenerateImageTool().execute(params, api, CTX);
}

/** 一条终态 assistant 消息（Markdown 嵌图与否由调用方决定）。 */
function assistant(text: string) {
    return { role: "assistant", content: [{ type: "text", text }] };
}

function fallbacks() {
    return state.postCustomMessage.mock.calls.filter(([kind]) => kind === "generated_image");
}

function resetFallbacks() {
    state.postCustomMessage.mockClear();
}

describe("image-gen 漏图安全网（GenerationTask 钩子记账）", () => {
    it("多图只补发 assistant 漏掉的 URL，并合并为一条消息", async () => {
        resetFallbacks();
        const first = "/assets/images/session/test-sid/first.png";
        const second = "/assets/images/session/test-sid/second.webp";

        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/first.png", url: first });
        state.generateOpenai.mockResolvedValueOnce([{ data: "a", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/second.webp", url: second });
        state.generateOpenai.mockResolvedValueOnce([{ data: "b", mimeType: "image/webp" }]);
        await execTool();
        // 还原缺省 mock 实现（后续用例）
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        generationHandlers.afterResponse(assistant(`第一张：![](${first})`), HOOK_API);
        await generationHandlers.onYield(assistant("完成"), HOOK_API);

        const fallback = fallbacks();
        expect(fallback).toHaveLength(1);
        expect(fallback[0][1]).toEqual([
            { type: "image", url: second, mimeType: "image/webp" },
        ]);
    });

    it("部分图片保存失败时明确报告成功和失败数量", async () => {
        resetFallbacks();
        state.generateOpenai.mockResolvedValueOnce([
            { data: "one", mimeType: "image/png" },
            { data: "two", mimeType: "image/png" },
        ]);
        state.saveSessionImage
            .mockResolvedValueOnce({
                absPath: "/tmp/one.png",
                url: "/assets/images/session/test-sid/one.png",
            })
            .mockRejectedValueOnce(new Error("disk full"));

        const result = await execTool({ prompt: "test", model: "test-model", n: 2, aspectRatio: "1:1", outputFormat: "png", contextTurns: 0 });

        expect(result.output[0].text).toContain("生成了 2 张图片，其中 1 张保存成功、1 张保存失败");
        expect(result.output[0].text).toContain("/assets/images/session/test-sid/one.png");
        expect(result.details).toMatchObject({ n: 2, savedCount: 1, failedCount: 1 });

        // 还原缺省 mock 实现（后续用例）
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
    });

    it("assistant 未嵌入 Markdown 图片时 onYield 补发 generated_image", async () => {
        resetFallbacks();

        await execTool();

        generationHandlers.afterResponse(assistant("图片已生成。"), HOOK_API);
        await generationHandlers.onYield(assistant("图片已生成。"), HOOK_API);

        expect(fallbacks()).toHaveLength(1);
        expect(JSON.stringify(fallbacks()[0][1])).toContain("image-test.png");
    });

    it("assistant 已嵌入 Markdown 图片时不补发", async () => {
        resetFallbacks();
        await execTool();
        const url = "/assets/images/session/test-sid/image-test.png";

        generationHandlers.afterResponse(assistant(`![](${url})`), HOOK_API);
        await generationHandlers.onYield(assistant(`![](${url})`), HOOK_API);

        expect(fallbacks()).toHaveLength(0);
    });

    it("assistant 只以裸 URL 形式提及图片时不算已展示（onYield 补发）", async () => {
        resetFallbacks();
        await execTool();

        generationHandlers.afterResponse(assistant("图片已生成，地址：/assets/images/session/test-sid/image-test.png。"), HOOK_API);
        await generationHandlers.onYield(assistant("图片已生成。"), HOOK_API);

        expect(fallbacks()).toHaveLength(1);
        expect(JSON.stringify(fallbacks()[0][1])).toContain("image-test.png");
    });

    it("assistant 以 Markdown 链接（非图片语法）引用图片时不算已展示", async () => {
        resetFallbacks();
        await execTool();
        const url = "/assets/images/session/test-sid/image-test.png";

        generationHandlers.afterResponse(assistant(`[查看图片](${url})`), HOOK_API);
        await generationHandlers.onYield(assistant("已生成。"), HOOK_API);

        expect(fallbacks()).toHaveLength(1);
    });

    it("continuation run 不丢失前一轮待补图片（pending 跨 run 保留）", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/continuation.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/c.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "c", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // 第一 run：assistant 未展示 → onYield 补发
        generationHandlers.afterResponse(assistant("图片已生成。"), HOOK_API);
        await generationHandlers.onYield(assistant("图片已生成。"), HOOK_API);
        expect(fallbacks().some(([, data]) => JSON.stringify(data).includes("continuation.png"))).toBe(true);

        // 后续 run 未生成新图且差集已清账 → 不重复补发
        resetFallbacks();
        generationHandlers.afterResponse(assistant("继续完成其他工作。"), HOOK_API);
        await generationHandlers.onYield(assistant("继续完成其他工作。"), HOOK_API);
        expect(fallbacks()).toHaveLength(0);
    });

    it("本轮无 generate_image 调用时不做任何事", async () => {
        resetFallbacks();

        generationHandlers.afterResponse(assistant("没有生成图片。"), HOOK_API);
        await generationHandlers.onYield(assistant("没有生成图片。"), HOOK_API);

        expect(fallbacks()).toHaveLength(0);
    });

    it("同一 run 内多次 generate_image，图片分嵌在不同 assistant 消息时不补发", async () => {
        resetFallbacks();
        const one = "/assets/images/session/test-sid/image-1.png";
        const two = "/assets/images/session/test-sid/image-2.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/1.png", url: one });
        state.generateOpenai.mockResolvedValueOnce([{ data: "1", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/2.png", url: two });
        state.generateOpenai.mockResolvedValueOnce([{ data: "2", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        generationHandlers.afterResponse(assistant(`第一张：\n![](${one})`), HOOK_API);
        generationHandlers.afterResponse(assistant(`第二张：\n![](${two})`), HOOK_API);
        await generationHandlers.onYield(assistant("两张都好了。"), HOOK_API);

        expect(fallbacks()).toHaveLength(0);
    });

    it("error 收尾的 run 无 onYield：钩子面不补发，pending 留给 run_end 观察者/下一成功 run 边界", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/image-retry.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/r.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "r", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // error run：afterResponse 仍移出已展示 URL，但不触发 onYield → 不补发
        generationHandlers.afterResponse(assistant(""), HOOK_API);
        expect(fallbacks()).toHaveLength(0);

        // 下一成功 run 的 onYield 边界补发
        await generationHandlers.onYield(assistant("重试完成。"), HOOK_API);
        const fallback = fallbacks();
        expect(fallback).toHaveLength(1);
        expect(JSON.stringify(fallback[0][1])).toContain("image-retry.png");
    });

    it("补发失败时保留 pending，下一 run 边界重试", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/fail-send.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/f.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "f", mimeType: "image/png" }]);
        await execTool();
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        generationHandlers.afterResponse(assistant("图片已生成。"), HOOK_API);
        state.postCustomMessage.mockRejectedValueOnce(new Error("session unavailable"));
        await generationHandlers.onYield(assistant("图片已生成。"), HOOK_API);
        // 失败的补发尝试已发生（postCustomMessage 被调且 reject），pending 保留
        expect(fallbacks()).toHaveLength(1);

        // 通道恢复后下一 run 边界重试
        await generationHandlers.onYield(assistant("图片已生成。"), HOOK_API);
        const fallback = fallbacks();
        expect(fallback).toHaveLength(2);
        expect(fallback[1][0]).toBe("generated_image");
        expect(fallback[1][1]).toEqual([
            { type: "image", url, mimeType: "image/png" },
        ]);
    });
});

describe("漏图安全网分支隔离（pending 按分支记账）", () => {
    // 各用例用独立分支 id，防同一模块级 pending 表跨用例残留串扰
    it("分支 A 残留的 pending 不会被分支 B 的 run 边界补发", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/branch-a1.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/a1.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "a1", mimeType: "image/png" }]);
        // 分支 A：generate_image 成功后 run 中止（无 afterResponse/onYield）→ pending 残留
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a1"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // 切到分支 B：与图片无关的 run 结束 → 不得把 A 的图补发进 B
        generationHandlers.afterResponse(assistant("分支 B 的普通回复。"), branchHookApi("conv-b1"));
        await generationHandlers.onYield(assistant("分支 B 的普通回复。"), branchHookApi("conv-b1"));
        expect(fallbacks()).toHaveLength(0);
    });

    it("切回原分支后 run 边界补发该分支自己的 pending", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/branch-a2.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/a2.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "a2", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a2"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        generationHandlers.afterResponse(assistant("图片已生成。"), branchHookApi("conv-a2"));
        await generationHandlers.onYield(assistant("图片已生成。"), branchHookApi("conv-a2"));
        const fallback = fallbacks();
        expect(fallback).toHaveLength(1);
        expect(JSON.stringify(fallback[0][1])).toContain("branch-a2.png");
    });

    it("两分支各有 pending 时互不串扰（各分支只补发自己的）", async () => {
        resetFallbacks();
        const urlA = "/assets/images/session/test-sid/x-a3.png";
        const urlB = "/assets/images/session/test-sid/x-b3.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/xa.png", url: urlA });
        state.generateOpenai.mockResolvedValueOnce([{ data: "xa", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a3"));
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/xb.png", url: urlB });
        state.generateOpenai.mockResolvedValueOnce([{ data: "xb", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-b3"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // B 的 run 边界只补发 B 自己的图
        await generationHandlers.onYield(assistant("B 完成。"), branchHookApi("conv-b3"));
        let fallback = fallbacks();
        expect(fallback).toHaveLength(1);
        expect(JSON.stringify(fallback[0][1])).toContain("x-b3.png");

        // A 的 pending 仍在：A 的 run 边界补发 A 的图
        await generationHandlers.onYield(assistant("A 完成。"), branchHookApi("conv-a3"));
        fallback = fallbacks();
        expect(fallback).toHaveLength(2);
        expect(JSON.stringify(fallback[1][1])).toContain("x-a3.png");
    });
});

// ─── run_end 观察者：中止/失败收尾的 run 恢复「结算即补发」 ───────────

describe("run_end 观察者（中止/失败收尾的 run 恢复结算即补发）", () => {
    it("中止收尾（无 afterResponse/onYield）→ run_end 补发残留漏图", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/abort-o1.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/ao1.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "ao1", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o1"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        const { active, emit } = makeActive({ conversationId: "conv-o1" });
        sessionObserver("img-agent", active);
        await emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("abort-o1.png");

        // 已清账：重复 run_end 不重复补发
        resetFallbacks();
        await emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);
    });

    it("aborted partial 已嵌 Markdown 图：run_end 先销账尾部 assistant 再补发剩余", async () => {
        resetFallbacks();
        const shown = "/assets/images/session/test-sid/abort-partial.png";
        const missed = "/assets/images/session/test-sid/abort-missed.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/ap.png", url: shown });
        state.generateOpenai.mockResolvedValueOnce([{ data: "ap", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o2"));
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/am.png", url: missed });
        state.generateOpenai.mockResolvedValueOnce([{ data: "am", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o2"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // 中止时刻分支尾部：aborted partial 已流式嵌出 shown 的 Markdown 图
        state.getBranchEntries.mockResolvedValueOnce([{ model: [assistant(`已出图：![](${shown})`)] }]);

        const { active, emit } = makeActive({ conversationId: "conv-o2" });
        sessionObserver("img-agent", active);
        await emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("abort-missed.png");
        expect(JSON.stringify(fallbacks()[0][1])).not.toContain("abort-partial.png");
    });

    it("正常收尾 run：onYield 已补发清账，run_end 不重复补发", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/normal-o3.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/no3.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "no3", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o3"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        generationHandlers.afterResponse(assistant("图片已生成。"), branchHookApi("conv-o3"));
        await generationHandlers.onYield(assistant("图片已生成。"), branchHookApi("conv-o3"));
        expect(fallbacks()).toHaveLength(1);

        resetFallbacks();
        const { active, emit } = makeActive({ conversationId: "conv-o3" });
        sessionObserver("img-agent", active);
        await emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);
    });

    it("无 pending 的会话 run_end 零动作（不读分支条目）", async () => {
        resetFallbacks();
        state.getBranchEntries.mockClear();
        const { active, emit } = makeActive({ conversationId: "conv-o4" });
        sessionObserver("img-agent", active);
        await emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);
        expect(state.getBranchEntries).not.toHaveBeenCalled();
    });

    it("非 run_end 事件不触发补发，pending 保留到 run_end", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/abort-o5.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/ao5.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "ao5", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o5"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        const { active, emit } = makeActive({ conversationId: "conv-o5" });
        sessionObserver("img-agent", active);
        await emit({ type: "turn_end" });
        await emit({ type: "message_end", entry: {} });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);

        await emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
    });

    it("run_end 只补发当前分支的 pending（分支隔离）", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/branch-o6.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/bo6.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "bo6", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o6"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // 观察者绑定主分支（conv 7）：conv-o6 的 pending 不得漏显到主分支
        const main = makeActive({ conversationId: 7 });
        sessionObserver("img-agent", main.active);
        await main.emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);

        // 观察者绑定产生分支：补发自己的图
        const own = makeActive({ conversationId: "conv-o6" });
        sessionObserver("img-agent", own.active);
        await own.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("branch-o6.png");
    });

    it("run_end 结算期间切分支（rebind 漂移）：放弃本次结算，不跨分支误投", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/drift-o7.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/do7.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "do7", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o7"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // getBranchEntries 挂起期间切换停靠分支（模拟 navigate rebind）
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
        const listeners = new Set<(event: unknown) => Promise<void> | void>();
        const active: Record<string, unknown> = {
            id: "img-agent-7",
            conversationId: "conv-o7",
            getBranchEntries: vi.fn(async () => {
                await gate;
                return [];
            }),
            postCustomMessage: state.postCustomMessage,
            registerAbortFinalizer: () => {},
            observe(listener: (event: unknown) => Promise<void> | void) {
                listeners.add(listener);
                return () => {
                    listeners.delete(listener);
                };
            },
        };
        sessionObserver("img-agent", active as never);
        for (const listener of listeners) {
            void listener({ type: "run_end", inputs: [] });
        }
        active.conversationId = "conv-other";
        releaseGate();
        await new Promise((r) => setTimeout(r, 0));

        // 漂移守卫：不投递、不冲账
        expect(fallbacks()).toHaveLength(0);

        // pending 保留：原分支下次边界仍可补发
        const back = makeActive({ conversationId: "conv-o7" });
        sessionObserver("img-agent", back.active);
        await back.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("drift-o7.png");
    });

    it("run_end 补发失败保留 pending，下次 run_end 重试", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/retry-o8.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/ro8.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "ro8", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o8"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        state.postCustomMessage.mockRejectedValueOnce(new Error("channel down"));
        const first = makeActive({ conversationId: "conv-o8" });
        sessionObserver("img-agent", first.active);
        await first.emit({ type: "run_end", inputs: [] });
        // 失败的补发尝试已发生，pending 保留
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));

        resetFallbacks();
        const second = makeActive({ conversationId: "conv-o8" });
        sessionObserver("img-agent", second.active);
        await second.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("retry-o8.png");
    });

    it("post 在飞期间新增记账：只销本次投递差集，新账保留给下一边界", async () => {
        resetFallbacks();
        const u1 = "/assets/images/session/test-sid/inflight-u1.png";
        const u2 = "/assets/images/session/test-sid/inflight-u2.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/u1.png", url: u1 });
        state.generateOpenai.mockResolvedValueOnce([{ data: "u1", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o9"));
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/u2.png", url: u2 });
        state.generateOpenai.mockResolvedValueOnce([{ data: "u2", mimeType: "image/png" }]);

        // 结算#1：post 挂起（快照已取），期间同分支第二次 generate_image 记账 U2
        let releasePost: () => void = () => {};
        const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
        const gatedPostCalls: unknown[] = [];
        const gatedPost = vi.fn(async (_kind: string, data: unknown) => {
            gatedPostCalls.push(data);
            await postGate;
        });
        const first = makeActive({ conversationId: "conv-o9", postCustomMessage: gatedPost });
        sessionObserver("img-agent", first.active);
        await first.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(gatedPost).toHaveBeenCalledTimes(1));

        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o9"));
        releasePost();
        await new Promise((r) => setTimeout(r, 0));

        // 结算#1 只投了快照里的 U1；U2 不被连带清账
        expect(JSON.stringify(gatedPostCalls[0])).toContain("inflight-u1.png");
        expect(JSON.stringify(gatedPostCalls[0])).not.toContain("inflight-u2.png");

        // 下一边界补发剩余的 U2
        resetFallbacks();
        const next = makeActive({ conversationId: "conv-o9" });
        sessionObserver("img-agent", next.active);
        await next.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(fallbacks()).toHaveLength(1));
        expect(JSON.stringify(fallbacks()[0][1])).toContain("inflight-u2.png");
        expect(JSON.stringify(fallbacks()[0][1])).not.toContain("inflight-u1.png");
    });

    it("同分支两个结算并发重叠：在飞去重，不双投同一 URL", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/dedup-o10.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/do10.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "do10", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-o10"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // 结算#1：post 挂起在飞
        let releasePost: () => void = () => {};
        const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
        const gatedPostCalls: unknown[] = [];
        const gatedPost = vi.fn(async (_kind: string, data: unknown) => {
            gatedPostCalls.push(data);
            await postGate;
        });
        const first = makeActive({ conversationId: "conv-o10", postCustomMessage: gatedPost });
        sessionObserver("img-agent", first.active);
        await first.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(gatedPost).toHaveBeenCalledTimes(1));

        // 结算#2（如快速失败 followUp 的 run_end）：同分支在飞 → 跳过，不双投
        resetFallbacks();
        const second = makeActive({ conversationId: "conv-o10" });
        sessionObserver("img-agent", second.active);
        await second.emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);

        // 结算#1 收尾：恰好投一次（写通道是 gatedPost，state.postCustomMessage 全程未被使用）
        releasePost();
        await new Promise((r) => setTimeout(r, 0));
        expect(gatedPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(gatedPostCalls[0])).toContain("dedup-o10.png");
        expect(fallbacks()).toHaveLength(0);
    });
});

// ─── abort 收线 finalizer：用户点停的确定性补发 ───────────
// 背景：客户端 abortChat 先关 SSE、再以 /abort 响应快照整体替换消息视图——
// watch 侧 run_end 补发（异步链）迟到即漏显（刷新才可见）。finalizer 把结算
// 前置到 ActiveSession.abort()（提交完成后同步 await，快照读取在其后）。

describe("abort 收线 finalizer（用户点停的确定性补发）", () => {
    it("接线注册 finalizer；收线同步结算：await 返回时已投递清账（快照确定含面板）", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/finalizer-a1.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/fa1.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "fa1", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a1"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        const { active, finalizers } = makeActive({ conversationId: "conv-a1" });
        sessionObserver("img-agent", active);
        expect(finalizers).toHaveLength(1);

        // 模拟 ActiveSession.abort()：abort 提交后逐个 await finalizer
        await finalizers[0]!();
        // await 返回时投递已落盘（/abort 快照读取在此之后，必然包含面板）
        expect(fallbacks()).toHaveLength(1);
        expect(JSON.stringify(fallbacks()[0][1])).toContain("finalizer-a1.png");
    });

    it("finalizer 结算后 run_end 观察者不重复补发（双路幂等）", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/finalizer-a2.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/fa2.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "fa2", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a2"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        const { active, finalizers, emit } = makeActive({ conversationId: "conv-a2" });
        sessionObserver("img-agent", active);
        await finalizers[0]!();
        expect(fallbacks()).toHaveLength(1);

        resetFallbacks();
        await emit({ type: "run_end", inputs: [] });
        await new Promise((r) => setTimeout(r, 0));
        expect(fallbacks()).toHaveLength(0);
    });

    it("finalizer 与在飞 run_end 结算重叠：等待在飞落盘后再返回，不双投", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/finalizer-a3.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/fa3.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "fa3", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a3"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // run_end 结算先行且 post 挂起在飞
        let releasePost: () => void = () => {};
        const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
        const gatedPostCalls: unknown[] = [];
        const gatedPost = vi.fn(async (_kind: string, data: unknown) => {
            gatedPostCalls.push(data);
            await postGate;
        });
        const first = makeActive({ conversationId: "conv-a3", postCustomMessage: gatedPost });
        sessionObserver("img-agent", first.active);
        await first.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(gatedPost).toHaveBeenCalledTimes(1));

        // finalizer（abort 收线）撞上在飞结算：必须等在飞落盘后才返回——
        // 否则 /abort 快照读取仍可能竞态在飞 post 之前，漏面板
        const { active, finalizers } = makeActive({ conversationId: "conv-a3", postCustomMessage: gatedPost });
        sessionObserver("img-agent", active);
        let finalizerDone = false;
        const finalizerRun = finalizers[0]!().then(() => { finalizerDone = true; });
        await new Promise((r) => setTimeout(r, 0));
        expect(finalizerDone).toBe(false);

        releasePost();
        await finalizerRun;
        expect(finalizerDone).toBe(true);
        // 恰好一次投递（在飞结算包办），finalizer 不双投
        expect(gatedPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(gatedPostCalls[0])).toContain("finalizer-a3.png");
        expect(fallbacks()).toHaveLength(0);
    });

    it("onYield 撞在飞 run_end 结算：等待复用不双投（调度线等待语义锚定）", async () => {
        resetFallbacks();
        const url = "/assets/images/session/test-sid/finalizer-a5.png";
        state.saveSessionImage.mockResolvedValueOnce({ absPath: "/tmp/fa5.png", url });
        state.generateOpenai.mockResolvedValueOnce([{ data: "fa5", mimeType: "image/png" }]);
        await execTool({ prompt: "test", model: "test-model", contextTurns: 0 }, branchToolApi("conv-a5"));
        state.saveSessionImage.mockResolvedValue({ absPath: "/tmp/test.png", url: "/assets/images/session/test-sid/image-test.png" });
        state.generateOpenai.mockResolvedValue([{ data: "abc", mimeType: "image/png" }]);

        // run_end 结算先行且 post 挂起在飞（写通道 gatedPost）
        let releasePost: () => void = () => {};
        const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
        const gatedPostCalls: unknown[] = [];
        const gatedPost = vi.fn(async (_kind: string, data: unknown) => {
            gatedPostCalls.push(data);
            await postGate;
        });
        const first = makeActive({ conversationId: "conv-a5", postCustomMessage: gatedPost });
        sessionObserver("img-agent", first.active);
        await first.emit({ type: "run_end", inputs: [] });
        await vi.waitFor(() => expect(gatedPost).toHaveBeenCalledTimes(1));

        // onYield（调度线）撞在飞：等待而非跳过——await 返回前在飞必已落盘
        let onYieldDone = false;
        const onYieldRun = generationHandlers.onYield(assistant("完成"), branchHookApi("conv-a5"))
            .then(() => { onYieldDone = true; });
        await new Promise((r) => setTimeout(r, 0));
        expect(onYieldDone).toBe(false);

        releasePost();
        await onYieldRun;
        // 恰好一次投递（在飞结算包办）；onYield 兕底通道零投递
        expect(gatedPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(gatedPostCalls[0])).toContain("finalizer-a5.png");
        expect(fallbacks()).toHaveLength(0);
    });

    it("无 pending 时 finalizer 零开销（不读分支条目、不投递）", async () => {
        resetFallbacks();
        state.getBranchEntries.mockClear();
        const { active, finalizers, emit } = makeActive({ conversationId: "conv-a4" });
        sessionObserver("img-agent", active);
        await finalizers[0]!();
        expect(fallbacks()).toHaveLength(0);
        expect(state.getBranchEntries).not.toHaveBeenCalled();
        await emit({ type: "run_end", inputs: [] });
        expect(fallbacks()).toHaveLength(0);
    });
});
