import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRegistry, type Registry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { activate } from "@/extensions/question/index.js";
import { renderQuestionToA2UI } from "@/extensions/question/render.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function setup() {
    const warn = vi.fn();
    const steer = vi.fn(async (_sessionId: string, _text: string) => {});
    const ensure = vi.fn(async (_sessionId: string) => ({}));
    const handlers = new Map<string, { sessionKey: string; onAction: (payload: any) => Promise<any[]> }>();

    const ctx = createMockExtensionContext({
        id: "question",
        overrides: {
            log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn(), agent: vi.fn(), task: vi.fn() },
            sessions: {
                readAgentId: async () => "lifecycle-agent",
                resolveSessionScopeId: async (_api: unknown, conversationId: unknown) => String(conversationId),
                ensure,
                steer,
            },
            events: {
                onA2uiAction: (surfaceId: string, handler: { sessionKey: string; onAction: (payload: any) => Promise<any[]> }) => {
                    handlers.set(surfaceId, handler);
                },
                clearA2uiActionsBySession: (sessionId: string) => {
                    for (const [id, h] of handlers.entries()) {
                        if (h.sessionKey === sessionId) handlers.delete(id);
                    }
                },
            },
        },
    });

    const activation = activate(ctx);
    const registry = createRegistry();
    registry.install(activation.extension);
    return { activation, registry, warn, steer, ensure, handlers };
}

function makeApi(conversationId = 7) {
    const appended: Array<{ kind: string; data?: unknown }> = [];
    const api = {
        taskId: 1,
        conversationId,
        callId: "call-1",
        async commit(change: (tx: { appendEntry(id: unknown, value: { kind: string; data?: unknown }): Promise<unknown> }) => unknown) {
            return change({
                appendEntry: async (_id, value) => {
                    appended.push(value);
                    return { id: appended.length };
                },
            });
        },
    };
    return { api: api as unknown as ToolExecutionApi, appended };
}

function questionTool(registry: Registry) {
    const tool = registry.snapshot().tools().map(({ tool }) => tool).find((entry) => entry.name === "ask_question");
    if (!tool) throw new Error("ask_question not registered");
    return tool;
}

const CTX = {} as Context;
const askArgs = (question = "选哪个？") => ({
    question,
    options: [{ label: "A", value: "a" }],
});

async function callAsk(registry: Registry, args: unknown, conversationId = 7) {
    const { api, appended } = makeApi(conversationId);
    const result = await questionTool(registry).execute(args as never, api, CTX);
    return { result, appended };
}

function extractSurfaceId(data: unknown): string {
    const match = String(data).match(/"surfaceId":"([^"]+)"/);
    expect(match).not.toBeNull();
    return match![1];
}

describe("question 扩展（v16 activate 契约）", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("activate 注册 ask_question 工具 + question-render displayableKinds 贡献", () => {
        const { activation, registry } = setup();
        expect(questionTool(registry)).toBeTruthy();
        expect(activation.contributions?.displayableKinds).toContain("question-render");
        expect(activation.contributions?.interactiveTools?.ask_question).toBe("问题");
    });

    it("execute 渲染面板 + 注册 handler + custom 条目落流（api.commit 内 appendEntry）", async () => {
        const { registry, handlers } = setup();
        const { result, appended } = await callAsk(registry, askArgs());

        expect(result.control).toEqual({ terminate: true });
        expect((result.output as Array<{ type: string; text: string }>)[0].text).toContain("Question queued");
        expect(result.details).toEqual({ queued: true, question: "选哪个？" });

        expect(appended).toHaveLength(1);
        expect(appended[0].kind).toBe("question-render");
        expect(String(appended[0].data)).toContain("question.submit");
        const surfaceId = extractSurfaceId(appended[0].data);
        expect(handlers.get(surfaceId)?.sessionKey).toBe("lifecycle-agent-7");
    });

    it("参数非法 → 不渲染不注册 handler，仍 terminate（queued:false 带内反馈）", async () => {
        const { registry, handlers } = setup();
        const { result, appended } = await callAsk(registry, { question: "" });

        expect(result.control).toEqual({ terminate: true });
        expect(result.details).toEqual({ queued: false, question: "" });
        expect(appended).toEqual([]);
        expect(handlers.size).toBe(0);
    });

    it("落流失败只记 warn（不阻断 terminate 返回）", async () => {
        const { registry, warn } = setup();
        const { api } = makeApi();
        (api as unknown as { commit: () => Promise<unknown> }).commit = async () => {
            throw new Error("append boom");
        };

        const result = await questionTool(registry).execute(askArgs() as never, api, CTX);
        expect(result.control).toEqual({ terminate: true });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("append boom"));
    });

    it("每次工具调用一张新面板（不同 surfaceId）", async () => {
        const { registry } = setup();
        const first = await callAsk(registry, askArgs("第一问"));
        const second = await callAsk(registry, askArgs("第二问"));
        expect(first.appended).toHaveLength(1);
        expect(second.appended).toHaveLength(1);
        expect(extractSurfaceId(second.appended[0].data)).not.toBe(extractSurfaceId(first.appended[0].data));
        expect(String(second.appended[0].data)).toContain("第二问");
    });

    it("面板提交（question.submit）→ steer 注入 /a2ui-event + /result 回填", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callAsk(registry, askArgs());
        const surfaceId = extractSurfaceId(appended[0].data);

        const handler = handlers.get(surfaceId)!;
        const messages = await handler.onAction({
            action: { name: "question.submit", surfaceId, sourceComponentId: "opt-a", timestamp: new Date().toISOString(), context: { value: "a", label: "A" } },
            surfaces: {},
        });

        expect(steer).toHaveBeenCalledTimes(1);
        const text = steer.mock.calls[0][1];
        expect(text).toContain("/a2ui-event ");
        expect(text).toContain('"name":"question.submit"');
        expect(text).toContain('"value":"a"');
        expect(messages).toEqual([
            {
                version: "v1.0",
                updateDataModel: { surfaceId, path: "/result", value: "✅ 已选择：A" },
            },
        ]);
    });

    it("steer 失败 → 面板给出失败回填（不静默丢失点击）", async () => {
        const { registry, handlers, steer, warn } = setup();
        const { appended } = await callAsk(registry, askArgs());
        const surfaceId = extractSurfaceId(appended[0].data);
        steer.mockRejectedValueOnce(new Error("session closed"));

        const messages = await handlers.get(surfaceId)!.onAction({
            action: { name: "question.submit", surfaceId, sourceComponentId: "opt-a", timestamp: new Date().toISOString(), context: { value: "a", label: "A" } },
            surfaces: {},
        });

        expect(messages[0].updateDataModel.value).toBe("⚠️ 提交失败，请重试");
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("session closed"));
    });

    it("自定义作答走 surfaces 快照的 customAnswer，且长度钳制生效", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callAsk(registry, askArgs("说说你的想法？"));
        const surfaceId = extractSurfaceId(appended[0].data);

        const longAnswer = "长".repeat(5000);
        const messages = await handlers.get(surfaceId)!.onAction({
            action: { name: "question.submit", surfaceId, sourceComponentId: "opt-a", timestamp: new Date().toISOString(), context: {} },
            surfaces: { [surfaceId]: { customAnswer: longAnswer } },
        });

        const text = steer.mock.calls[0][1];
        expect(text).toContain(`"customAnswer":"${"长".repeat(4000)}`);
        expect(messages[0].updateDataModel.value).toBe(`✅ 已收到：${"长".repeat(4000)}`);
    });

    it("同名面板上的非 question.submit 事件静默忽略（防串台）", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callAsk(registry, askArgs());
        const surfaceId = extractSurfaceId(appended[0].data);

        const messages = await handlers.get(surfaceId)!.onAction({
            action: { name: "other.action", surfaceId, sourceComponentId: "x", timestamp: new Date().toISOString(), context: {} },
            surfaces: {},
        });

        expect(messages).toEqual([]);
        expect(steer).not.toHaveBeenCalled();
    });

    it("uninstall 注销工具", () => {
        const { activation, registry } = setup();
        expect(questionTool(registry)).toBeTruthy();
        registry.uninstall(activation.extension);
        expect(registry.snapshot().tools().some(({ tool }) => tool.name === "ask_question")).toBe(false);
    });

    it("session.delete 钩子回收面板 handler", async () => {
        const { activation, registry, handlers } = setup();
        const { appended } = await callAsk(registry, askArgs(), 42);
        const surfaceId = extractSurfaceId(appended[0].data);
        expect(handlers.get(surfaceId)).toBeTruthy();

        await activation.hooks?.["session.delete"]?.({ sessionId: "lifecycle-agent-42", sessionPath: "/tmp/x.jsonl", agentId: "lifecycle-agent", cwd: "/tmp" });
        expect(handlers.get(surfaceId)).toBeUndefined();
    });

    it("renderQuestionToA2UI 面板内容带 surfaceId 与 submit 事件（渲染契约锚点）", () => {
        const a2ui = renderQuestionToA2UI({ question: "选哪个？", options: [{ label: "A", value: "a" }] }, "surface-x");
        expect(a2ui).toContain("dev.seedcode/basic");
        expect(a2ui).toContain('"version":"v1.0"');
        expect(a2ui).toContain("question.submit");
        expect(a2ui).toContain('"surfaceId":"surface-x"');
    });
});
