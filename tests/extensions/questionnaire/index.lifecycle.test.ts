import { describe, expect, it, vi } from "vitest";
import { createRegistry, type Registry, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { activate } from "@/extensions/questionnaire/index.js";
import { renderQuestionnaireToA2UI } from "@/extensions/questionnaire/render.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function setup() {
    const warn = vi.fn();
    const steer = vi.fn(async (_sessionId: string, _text: string) => {});
    const ensure = vi.fn(async (_sessionId: string) => ({}));
    const handlers = new Map<string, { sessionKey: string; onAction: (payload: any) => Promise<any[]> }>();

    const ctx = createMockExtensionContext({
        id: "questionnaire",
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

function questionnaireTool(registry: Registry) {
    const tool = registry.snapshot().tools().map(({ tool }) => tool).find((entry) => entry.name === "show_questionnaire");
    if (!tool) throw new Error("show_questionnaire not registered");
    return tool;
}

const CTX = {} as Context;

async function callShow(registry: Registry, args: unknown, conversationId = 7) {
    const { api, appended } = makeApi(conversationId);
    const result = await questionnaireTool(registry).execute(args as never, api, CTX);
    return { result, appended };
}

function extractSurfaceId(data: unknown): string {
    const match = String(data).match(/"surfaceId":"([^"]+)"/);
    expect(match).not.toBeNull();
    return match![1];
}

function freshQuestionnaireArgs(title = "测试问卷") {
    return {
        title,
        questions: [{ id: "q1", type: "fill", text: "请输入", result: "" }],
        summaryText: "",
        submitted: false,
    };
}

function gradedQuestionnaireArgs(title = "测试问卷") {
    return {
        title,
        questions: [{ id: "q1", type: "fill", text: "请输入", result: "✅ 正确" }],
        summaryText: "全部正确",
        submitted: true,
    };
}

describe("questionnaire 扩展（v16 activate 契约）", () => {
    it("activate 注册 show_questionnaire 工具 + questionnaire-render displayableKinds 贡献", () => {
        const { activation, registry } = setup();
        expect(questionnaireTool(registry)).toBeTruthy();
        expect(activation.contributions?.displayableKinds).toContain("questionnaire-render");
        expect(activation.contributions?.interactiveTools?.show_questionnaire).toBe("问卷");
    });

    it("出新卷 → control.terminate + 渲染面板 + 注册 handler + custom 条目落流", async () => {
        const { registry, handlers } = setup();
        const { result, appended } = await callShow(registry, freshQuestionnaireArgs());

        expect(result.control).toEqual({ terminate: true });
        expect((result.output as Array<{ type: string; text: string }>)[0].text).toContain("Questionnaire queued");
        expect(result.details).toMatchObject({ queued: true, graded: false, title: "测试问卷" });

        expect(appended).toHaveLength(1);
        expect(appended[0].kind).toBe("questionnaire-render");
        const surfaceId = extractSurfaceId(appended[0].data);
        expect(handlers.get(surfaceId)?.sessionKey).toBe("lifecycle-agent-7");
    });

    it("回填调用（submitted=true）不终止回合，模型可继续收尾（仍渲染就地回填）", async () => {
        const { registry } = setup();
        const first = await callShow(registry, freshQuestionnaireArgs());
        const firstSurfaceId = extractSurfaceId(first.appended[0].data);
        const { result, appended } = await callShow(registry, gradedQuestionnaireArgs());

        expect(result.control).toBeUndefined();
        expect((result.output as Array<{ type: string; text: string }>)[0].text).toContain("graded");
        expect(result.details).toMatchObject({ queued: false, graded: true });
        expect(appended).toHaveLength(1);
        expect(extractSurfaceId(appended[0].data)).toBe(firstSurfaceId);
        expect(String(appended[0].data)).toContain("✅ 正确");
    });

    it("result 非空但 submitted 漏传时仍判为回填：不终止回合", async () => {
        const { registry } = setup();
        const { result } = await callShow(registry, {
            title: "测试问卷",
            questions: [{ id: "q1", type: "fill", text: "请输入", result: "已答" }],
        });

        expect(result.control).toBeUndefined();
        expect(result.details).toMatchObject({ graded: true });
    });

    it("参数非法 → 不渲染不注册 handler", async () => {
        const { registry, handlers } = setup();
        for (const badArgs of [
            { title: "", questions: [{ id: "q1", type: "fill", text: "x" }] },
            { title: "有效", questions: "not-array" },
            { title: "有效", questions: [{ id: "", type: "fill", text: "" }, { id: "q2", type: "unknown", text: "x" }] },
        ]) {
            const { appended } = await callShow(registry, badArgs, 42);
            expect(appended).toEqual([]);
        }
        expect(handlers.size).toBe(0);
    });

    it("缺 value 的选项回退用 label 作为 value，choice 题不再降级", async () => {
        const { registry } = setup();
        const { appended } = await callShow(registry, {
            title: "选项卷",
            questions: [
                {
                    id: "q1",
                    type: "single",
                    text: "选哪个？",
                    options: [
                        { label: "选项甲" },
                        { label: "选项乙", value: "" },
                        { label: "选项丙", value: 123 },
                        { label: "选项丁", value: "ding" },
                        { label: "选项戊", value: null },
                        { label: "选项己", value: "   " },
                    ],
                },
            ],
            submitted: false,
        });

        expect(String(appended[0].data)).toContain("选项丙");
        expect(String(appended[0].data)).not.toContain("请输入答案");
    });

    it.each([
        ["options 字段缺失", { id: "q1", type: "single", text: "选哪个？" }],
        ["options 空数组", { id: "q1", type: "single", text: "选哪个？", options: [] }],
        ["options 元素全非法", { id: "q1", type: "multi", text: "选哪个？", options: [{ label: "" }, { value: "x" }] }],
    ])("对 %s 的 choice 题降级为 fill，避免不可作答死题", async (_name, question) => {
        const { registry } = setup();
        const { appended } = await callShow(registry, {
            title: "退化卷",
            questions: [question],
            submitted: false,
        });

        expect(appended).toHaveLength(1);
        expect(String(appended[0].data)).not.toContain("ChoicePicker");
    });

    it("append 失败只记 warn（不阻断 terminate 返回）", async () => {
        const { registry, warn } = setup();
        const { api } = makeApi();
        (api as unknown as { commit: () => Promise<unknown> }).commit = async () => {
            throw new Error("append boom");
        };

        const result = await questionnaireTool(registry).execute(freshQuestionnaireArgs() as never, api, CTX);
        expect(result.control).toEqual({ terminate: true });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("append boom"));
    });

    it("面板提交（questionnaire.submit）→ steer 注入 /a2ui-event + /submitted 回执；可重复提交", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callShow(registry, freshQuestionnaireArgs());
        const surfaceId = extractSurfaceId(appended[0].data);

        const buildPayload = (answers: Record<string, unknown>) => ({
            action: {
                name: "questionnaire.submit",
                surfaceId,
                sourceComponentId: "submit_btn",
                timestamp: new Date().toISOString(),
                context: {},
            },
            surfaces: { [surfaceId]: { answers } },
        });

        const first = await handlers.get(surfaceId)!.onAction(buildPayload({ q1: "A" }));
        expect(first).toEqual([
            { version: "v1.0", updateDataModel: { surfaceId, path: "/submitted", value: true } },
        ]);
        expect(steer).toHaveBeenCalledTimes(1);
        const firstText = steer.mock.calls[0][1];
        expect(firstText).toContain("/a2ui-event ");
        expect(firstText).toContain('"name":"questionnaire.submit"');
        expect(firstText).toContain('"q1":"A"');

        await handlers.get(surfaceId)!.onAction(buildPayload({ q1: "B" }));
        expect(steer).toHaveBeenCalledTimes(2);
        expect(steer.mock.calls[1][1]).toContain('"q1":"B"');
    });

    it("答卷提取钳制：超长值截断、危险键跳过、非字符串值忽略", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callShow(registry, freshQuestionnaireArgs());
        const surfaceId = extractSurfaceId(appended[0].data);

        const long = "答".repeat(5000);
        await handlers.get(surfaceId)!.onAction({
            action: { name: "questionnaire.submit", surfaceId, sourceComponentId: "b", timestamp: new Date().toISOString(), context: {} },
            surfaces: {
                [surfaceId]: {
                    answers: { q1: long, __proto__: "x", q2: 123, q3: ["a", "b"] },
                },
            },
        });

        const text = steer.mock.calls[0][1];
        expect(text).toContain(`"q1":"${"答".repeat(4000)}`);
        expect(text).toContain('"q3":["a","b"]');
        expect(text).not.toContain('"q2"');
    });

    it("steer 失败 → 面板回执 submitted=false（失败可见）", async () => {
        const { registry, handlers, steer, warn } = setup();
        const { appended } = await callShow(registry, freshQuestionnaireArgs());
        const surfaceId = extractSurfaceId(appended[0].data);
        steer.mockRejectedValueOnce(new Error("session closed"));

        const messages = await handlers.get(surfaceId)!.onAction({
            action: { name: "questionnaire.submit", surfaceId, sourceComponentId: "b", timestamp: new Date().toISOString(), context: {} },
            surfaces: { [surfaceId]: { answers: { q1: "a" } } },
        });

        expect(messages).toEqual([
            { version: "v1.0", updateDataModel: { surfaceId, path: "/submitted", value: false } },
        ]);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("session closed"));
    });

    it("同名面板上的非 questionnaire.submit 事件静默忽略（防串台）", async () => {
        const { registry, handlers, steer } = setup();
        const { appended } = await callShow(registry, freshQuestionnaireArgs());
        const surfaceId = extractSurfaceId(appended[0].data);

        const messages = await handlers.get(surfaceId)!.onAction({
            action: { name: "other.action", surfaceId, sourceComponentId: "x", timestamp: new Date().toISOString(), context: {} },
            surfaces: {},
        });

        expect(messages).toEqual([]);
        expect(steer).not.toHaveBeenCalled();
    });

    it("show_questionnaire 的 options 元素允许省略 value", () => {
        const { registry } = setup();
        const tool = questionnaireTool(registry);
        const optionSchema = (tool.parameters as { properties: Record<string, { items: { properties: Record<string, { items: { properties: { value?: { minLength?: number }; required?: string[] } } }> } }> }).properties.questions.items.properties.options.items;
        expect(optionSchema.required).toEqual(["label"]);
        expect(optionSchema.properties.value.minLength).toBeUndefined();
    });

    it("session.delete 钩子回收面板 handler", async () => {
        const { activation, registry, handlers } = setup();
        const { appended } = await callShow(registry, freshQuestionnaireArgs(), 42);
        const surfaceId = extractSurfaceId(appended[0].data);
        expect(handlers.get(surfaceId)).toBeTruthy();

        await activation.hooks?.["session.delete"]?.({ sessionId: "lifecycle-agent-42", sessionPath: "/tmp/x.jsonl", agentId: "lifecycle-agent", cwd: "/tmp" });
        expect(handlers.get(surfaceId)).toBeUndefined();
    });

    it("renderQuestionnaireToA2UI 面板内容带 surfaceId 与 submit 事件（渲染契约锚点）", () => {
        const a2ui = renderQuestionnaireToA2UI(
            { title: "卷", questions: [{ id: "q1", type: "fill", text: "?" }] },
            "surface-x",
        );
        expect(a2ui).toContain("dev.seedcode/basic");
        expect(a2ui).toContain('"version":"v1.0"');
        expect(a2ui).toContain("questionnaire.submit");
        expect(a2ui).toContain('"surfaceId":"surface-x"');
    });
});
