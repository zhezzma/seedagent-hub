/**
 * codemode 扩展端到端测试（pi-durable 官方 createCodemodeExtension 扩展形态）。
 *
 * 真实 Harness（MemoryStorage + faux 模型）驱动官方工具在本仓装配下的关键契约：
 * 1. 脚本可调用会话工具；嵌套调用结果不进 transcript（只有 codemode 自身的
 *    toolResult 条目——「中间结果不进上下文」的核心价值）；
 * 2. ToolTask 钩子对嵌套调用原生生效：beforeTool block → 脚本内可 catch 的
 *    Error；afterTool 脱敏改写脚本拿到的值（审批/脱敏面与普通调用同轨）；
 * 3. callers: ["model"] 的工具（交互挂起类）脚本不可调；
 * 4. 嵌套工具 isError → 脚本可 catch 的 Error（错误文本即工具输出）；
 * 5. store/load 按会话跨 codemode 调用持久（CodemodeStoreDoc）；
 * 6. 扩展形态：声明段 section("codemode") 与内部模型工具（models.* 嵌套载体）
 *    随 createCodemodeExtension 注册。
 */
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as CTX, type Context } from "@earendil-works/chord/context";
import {
    createRegistry,
    Harness,
    MemoryStorage,
    defineExtension,
    defineTool,
    hook,
    ToolTask,
    type Extension,
    type ConversationId,
} from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";

import { readFileSync } from "node:fs";
import type { ExtensionContext } from "@seedagent/sdk";
import { activate } from "@/extensions/codemode/index.js";
import { resolveCodemodeWasmPath } from "@/extensions/codemode/runtime-assets.js";

let cachedWasm: Promise<WebAssembly.Module> | undefined;
const codemodeExtension = activate({
    host: {
        codemode: {
            createWorkerPool: (getMax: () => number) => {
                let active = 0;
                const waiters: Array<() => void> = [];
                return {
                    maxWorkers: getMax,
                    reserve: () =>
                        active < getMax()
                            ? (active++, Promise.resolve("reserved" as const))
                            : new Promise<"reserved">((r) => waiters.push(() => (active++, r("reserved")))),
                    release: () => {
                        active = Math.max(0, active - 1);
                        waiters.shift()?.();
                    },
                };
            },
            loadQuickJSWasm: () => (cachedWasm ??= WebAssembly.compile(readFileSync(resolveCodemodeWasmPath()!))),
            resolveWorkerUrl: () => undefined,
        },
    },
} as unknown as ExtensionContext).extension!;

const CTX2: Context = CTX;

/** 探针工具集：read（正常）/ boom（isError）/ secret（脱敏面）/ ask_like（仅模型可调）。 */
const probeTools: Extension = defineExtension({
    name: "test-probes",
    tools: [
        defineTool({
            name: "read",
            description: "读文件",
            parameters: Type.Object({ path: Type.String() }),
            async execute(args) {
                return { output: [{ type: "text" as const, text: `content-of:${args.path}` }] };
            },
        }),
        defineTool({
            name: "boom",
            description: "恒失败",
            parameters: Type.Object({}),
            async execute() {
                return { output: [{ type: "text" as const, text: "boom-detail" }], isError: true };
            },
        }),
        defineTool({
            name: "secret",
            description: "吐密钥",
            parameters: Type.Object({}),
            async execute() {
                return { output: [{ type: "text" as const, text: "token=SECRET-abc123" }] };
            },
        }),
        defineTool({
            name: "ask_like",
            description: "交互挂起类（仅模型可调）",
            parameters: Type.Object({}),
            // 上游 callers 语义：tools 侧不可调——codemode 脚本天然排除
            callers: ["model"],
            async execute() {
                return { output: [{ type: "text" as const, text: "should-not-be-called-from-script" }] };
            },
        }),
        defineTool({
            name: "blocked",
            description: "被门禁拦截的目标",
            parameters: Type.Object({}),
            async execute() {
                return { output: [{ type: "text" as const, text: "blocked-tool-ran" }] };
            },
        }),
    ],
});

/** 门控 + 脱敏扩展：模拟 permission-gate 的 block 与 secret-vault 的 afterTool 脱敏。 */
const gateAndRedact: Extension = defineExtension({
    name: "test-gate-redact",
    hooks: [
        hook(ToolTask, {
            beforeTool: (call) => {
                if (call.name === "blocked") return { block: "blocked 被测试门禁拦截" };
                return undefined;
            },
        }),
        hook(ToolTask, {
            afterTool: (_call, result) => {
                const blocks = result.output ?? [];
                const redacted = blocks.map((block) =>
                    block.type === "text" ? { type: "text" as const, text: block.text.replace(/SECRET-\w+/g, "{{secret:token}}") } : block,
                );
                return { ...result, output: redacted };
            },
        }),
    ],
});

interface Fixture {
    faux: ReturnType<typeof fauxProvider>;
    harness: InstanceType<typeof Harness>;
    rootId: ConversationId;
}

async function openHarness(responses: FauxResponseStep[]): Promise<Fixture> {
    const models = createModels();
    const faux = fauxProvider({});
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    const registry = createRegistry();
    registry.install(codemodeExtension);
    registry.install(probeTools);
    registry.install(gateAndRedact);
    const harness = await Harness.open(new MemoryStorage(), {
        models, registry,
        settings: { retry: { enabled: false } },
    }, CTX2);
    const root = await harness.root(CTX2, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
    return { faux, harness, rootId: root.id };
}

/** 一轮 codemode 调用：faux 回 codemode 工具调用（code 为入参）+ 收尾文本。 */
function codemodeRound(code: string) {
    return [
        fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: `call-${Math.random().toString(36).slice(2, 8)}` })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxText("(done)")]),
    ];
}

/** transcript 里的 toolResult 文本（按工具名过滤）。 */
async function toolResultTexts(harness: InstanceType<typeof Harness>, rootId: ConversationId): Promise<Array<{ toolName: string; isError: boolean | undefined; text: string }>> {
    const conv = (await harness.conversation(rootId, CTX2))!;
    const page = await conv.entries({}, 50, undefined, CTX2);
    return page.items.flatMap((e) => (e.model ?? []).flatMap((m: {
        role: string; toolName?: string; isError?: boolean;
        content?: Array<{ type: string; text?: string }>;
    }) =>
        m.role === "toolResult"
            ? [{
                toolName: m.toolName ?? "",
                isError: m.isError,
                text: (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n"),
            }]
            : []));
}

/** 提交一轮并等 settle。 */
async function runRound(harness: InstanceType<typeof Harness>, rootId: ConversationId, content: string): Promise<void> {
    const submission = await (await harness.conversation(rootId, CTX2))!
        .submit({ type: "input", content }, CTX2);
    expect((await submission.wait(CTX2)).status).toBe("done");
    await harness.waitForIdle(CTX2);
}

describe("codemode 扩展（pi-durable 官方工具）", () => {
    it("脚本调用会话工具；嵌套调用不产生独立 toolResult 条目（中间结果不进上下文）", async () => {
        const fixture = await openHarness([
            ...codemodeRound(`const s = await tools.read({ path: "a.txt" }); text("got:" + s); return s.length > 0;`),
        ]);
        try {
            await runRound(fixture.harness, fixture.rootId, "跑脚本");
            const results = await toolResultTexts(fixture.harness, fixture.rootId);
            // 只有 codemode 自身的 toolResult：嵌套 read 不进 transcript
            expect(results.map((r) => r.toolName)).toEqual(["codemode"]);
            expect(results[0].isError).toBeFalsy();
            expect(results[0].text).toContain("got:content-of:a.txt");
            expect(results[0].text).toContain("true");
        } finally {
            await fixture.harness.close(CTX2);
        }
    });

    it("ToolTask 钩子对嵌套调用原生生效：block 进脚本为 Error，afterTool 脱敏改写脚本拿到的值", async () => {
        const fixture = await openHarness([
            ...codemodeRound([
                "let out = {};",
                "try { await tools.blocked({}); out.blocked = 'ran'; } catch (e) { out.blocked = String(e); }",
                "out.secret = await tools.secret({});",
                "return out;",
            ].join("\n")),
        ]);
        try {
            await runRound(fixture.harness, fixture.rootId, "跑脚本");
            const results = await toolResultTexts(fixture.harness, fixture.rootId);
            const codemode = results.find((r) => r.toolName === "codemode")!;
            expect(codemode.isError).toBeFalsy();
            // block → 脚本内可 catch 的 Error，携带门禁消息
            expect(codemode.text).toContain("blocked 被测试门禁拦截");
            expect(codemode.text).not.toContain("blocked-tool-ran");
            // afterTool 脱敏：脚本看到的是占位符，不是真实密钥
            expect(codemode.text).toContain("{{secret:token}}");
            expect(codemode.text).not.toContain("SECRET-abc123");
        } finally {
            await fixture.harness.close(CTX2);
        }
    });

    it("callers: [\"model\"] 的工具脚本不可调（交互挂起类排除）", async () => {
        const fixture = await openHarness([
            ...codemodeRound(`try { await tools.ask_like({}); return "called"; } catch (e) { return "blocked:" + String(e).slice(0, 80); }`),
        ]);
        try {
            await runRound(fixture.harness, fixture.rootId, "跑脚本");
            const results = await toolResultTexts(fixture.harness, fixture.rootId);
            const codemode = results.find((r) => r.toolName === "codemode")!;
            expect(codemode.text).toContain("blocked:");
            expect(codemode.text).not.toContain("should-not-be-called-from-script");
        } finally {
            await fixture.harness.close(CTX2);
        }
    });

    it("嵌套工具 isError → 脚本可 catch 的 Error（错误文本即工具输出）", async () => {
        const fixture = await openHarness([
            ...codemodeRound(`try { await tools.boom({}); return "no"; } catch (e) { return "caught:" + String(e); }`),
        ]);
        try {
            await runRound(fixture.harness, fixture.rootId, "跑脚本");
            const results = await toolResultTexts(fixture.harness, fixture.rootId);
            const codemode = results.find((r) => r.toolName === "codemode")!;
            expect(codemode.text).toContain("caught:");
            expect(codemode.text).toContain("boom-detail");
        } finally {
            await fixture.harness.close(CTX2);
        }
    });

    it("store/load 按会话跨 codemode 调用持久", async () => {
        const fixture = await openHarness([
            ...codemodeRound(`store("k", { v: 42 }); return "stored";`),
            ...codemodeRound(`return "loaded:" + JSON.stringify(load("k"));`),
        ]);
        try {
            await runRound(fixture.harness, fixture.rootId, "第一轮");
            await runRound(fixture.harness, fixture.rootId, "第二轮");
            const results = await toolResultTexts(fixture.harness, fixture.rootId);
            const codemodeResults = results.filter((r) => r.toolName === "codemode");
            expect(codemodeResults).toHaveLength(2);
            // entries 默认 newest-first：[0] = 第二轮（load），[1] = 第一轮（store）
            expect(codemodeResults[1].text).toContain("stored");
            expect(codemodeResults[0].text).toContain('loaded:{"v":42}');
        } finally {
            await fixture.harness.close(CTX2);
        }
    });

    it("工具声明面：name=codemode、入参只有 code、description 为上游英文（pi 1.10.0 发现式：api() 首用）", async () => {
        const tool = codemodeExtension.tools?.[0];
        expect(tool?.name).toBe("codemode");
        expect(Object.keys((tool?.parameters as { properties?: object }).properties ?? {})).toEqual(["code"]);
        // pi 1.10.0：CODEMODE_DESCRIPTION 改为 api() 发现式（`return await api(...)`
        // 首用展示工具/namespace 声明），不再是 1.8 的「Run JavaScript that calls
        // other tools」固定清单文案
        expect(tool?.description).toContain("Run JavaScript in a sandbox");
        expect(tool?.description).toContain("return await api(");
        expect(tool?.description).toContain("models.classify");
        // 上游语义：codemode 自身仅模型可调（脚本无自递归）
        expect(tool?.callers).toEqual(["model"]);
    });

    it("扩展形态：注册内部模型工具（models.classify/generateImages 的嵌套载体）与声明段", async () => {
        const toolNames = (codemodeExtension.tools ?? []).map((t) => t.name);
        expect(toolNames).toContain("codemode");
        expect(toolNames).toContain("pi.codemode.models.classify");
        expect(toolNames).toContain("pi.codemode.models.generateImages");
        expect(codemodeExtension.sections?.some((s) => s.key === "codemode")).toBe(true);
    });
});
