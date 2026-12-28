/**
 * context-compressor 扩展级测试：afterTool 钩子直接驱动（shell-gate 同款形态）
 * + headroom_retrieve 分页工具 + /compressor 命令 + EPR 兜底接线（含空 reducerModel
 * 时会话当前模型回落）。
 *
 * 配置/账本走真实文件（本文件经 helpers/isolated-data-dir 独立 DATA_DIR）；账本每例前轮转隔离。
 * session-ops 仅命令回执冷路径惰性 import，此处 mock 掉避免拉起 engine pool/sqlite。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Models } from "@earendil-works/pi-ai";
import type { ToolExecutionResult } from "@earendil-works/pi-durable";
import type { ExtensionContext } from "@seedagent/sdk";

const receipts: string[] = [];
const toolsForCapability=vi.fn((capability:string, opts:{availableToolNames:ReadonlySet<string>})=>
    (capability==="public-web-search"?["news_lookup"]:capability==="public-web-fetch"?["article_reader"]:[])
        .filter(name=>opts.availableToolNames.has(name)));
let extConfig: Record<string, unknown> = {};
const dataDir = mkdtempSync(join(tmpdir(), "seedagent-cc-hook-"));

import { activate, commands, extension } from "@/extensions/context-compressor/index.js";
import { readConfig, updateCompressorConfig } from "@/extensions/context-compressor/config.js";
import { purgeAll, retrieveOriginal, storeOriginal } from "@/extensions/context-compressor/ccr-store.js";
import { aggregateLedger, rotateLedger } from "@/extensions/context-compressor/ledger.js";
import { REDUCER_RECEIPT_SCHEMA } from "@/extensions/context-compressor/reducer/receipt.js";

activate({
    paths: { dataDir },
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    config: {
        get: () => extConfig,
        update: (fn: (cur: Record<string, unknown>) => Record<string, unknown>) => {
            extConfig = fn(extConfig);
            return extConfig;
        },
        host: () => ({ serverPort: 3000, disabledExtensions: [] }),
        onChange: () => () => {},
    },
    host: { contracts: { toolsForCapability } },
    sessions: {
        readAgentId: async () => "fixture-agent",
        postCustomMessage: async (_sessionId: string, _kind: string, content: string) => {
            receipts.push(content);
        },
    },
    models: {
        listCatalog: async () => [],
        listAuthorizedCatalog: async () => [],
    },
} as unknown as ExtensionContext);

function toolCall(name: string) {
    return { type: "toolCall", id: "t1", name, arguments: {} } as never;
}

function textResult(text: string): ToolExecutionResult {
    return { output: [{ type: "text", text }], isError: false } as never;
}

/** 从 extension 对象取 afterTool 处理器（hook 注册面直接驱动，不依赖 registry 装配）。 */
function afterToolHandler() {
    const registration = (extension.hooks ?? []).find((h) => h.task === "pi.tool");
    expect(registration).toBeDefined();
    const handler = registration!.handlers.afterTool as (
        call: unknown,
        result: unknown,
        api?: unknown,
        context?: unknown,
    ) => Promise<ToolExecutionResult | undefined>;
    expect(handler).toBeDefined();
    return handler;
}

async function fireAfterTool(name: string, result: ToolExecutionResult, api?: unknown, context?: unknown) {
    return afterToolHandler()(toolCall(name), result, api, context);
}

function bigLog(): string {
    // 600 行折叠后保留 ~141 行，ratio ≈ 4，过 2:1 红线
    const lines = Array.from({ length: 600 }, (_, i) => `2026-01-01T00:00:00 INFO build step ${i} ${"x".repeat(20)}`);
    lines.push("2026-01-01T00:00:01 FATAL build failed: linker error");
    return lines.join("\n");
}

function bigJson(): string {
    return JSON.stringify(
        Array.from({ length: 120 }, (_, i) => ({
            id: i,
            path: `/repo/src/module-${i}/file.ts`,
            snippet: "const x = 1;".repeat(20),
        })),
    );
}

/** 启发式压不动的大 bash 日志：随机后缀固定补齐至 38 字符（确保 ≈14KB
 *  > 10KB 观察门槛；无重复/无长行；行数超限仅头尾折叠，ratio ≈ 1.7 < 2
 *  被红线拦下），供 EPR 路径用。 */
function incompressibleLog(): string {
    const lines = Array.from(
        { length: 260 },
        (_, i) => `INFO unique-${i} ${Math.random().toString(36).slice(2).padEnd(40, "x")}`,
    );
    return lines.join("\n");
}

function extractHash(text: string): string | undefined {
    return /hash=([0-9a-f]{16})/.exec(text)?.[1];
}

describe("context-compressor afterTool", () => {
    beforeEach(async () => {
        await rotateLedger();
        purgeAll();
        updateCompressorConfig({
            enabled: true,
            tools: { bash: true, grep: true, mcp: true, web: true, other: false },
            llmReducer: false,
            reducerModel: "",
        });
    });

    it("大 bash 日志输出被压缩，带 v2 标记与可取回的 hash", async () => {
        const original = bigLog();
        const result = await fireAfterTool("bash", textResult(original));
        expect(result).toBeDefined();

        const compressed = (result!.output as Array<{ type: string; text: string }>)[0]!.text;
        expect(compressed).toContain("[headroom:v2]");
        expect(compressed).toContain("FATAL build failed");
        expect(compressed.length).toBeLessThan(original.length / 2);

        const hash = extractHash(compressed);
        expect(hash).toBeDefined();
        expect(retrieveOriginal(hash!)).toBe(original);
    });

    it("低于 MIN_CHARS 的输出原样放行", async () => {
        expect(await fireAfterTool("bash", textResult("tiny output"))).toBeUndefined();
    });

    it("错误结果不压缩", async () => {
        const result = { output: [{ type: "text", text: bigLog() }], isError: true } as never;
        expect(await fireAfterTool("bash", result)).toBeUndefined();
    });

    it("白名单外工具（read）不压缩", async () => {
        const result = await fireAfterTool("read", textResult(bigLog()));
        expect(result).toBeUndefined();
    });

    it("总开关关闭后不压缩", async () => {
        updateCompressorConfig({ enabled: false });
        expect(await fireAfterTool("bash", textResult(bigLog()))).toBeUndefined();
        expect(readConfig().enabled).toBe(false);
    });

    it("含图片块的结果整体不碰", async () => {
        const result = {
            output: [
                { type: "text", text: bigLog() },
                { type: "image", data: "base64...", mimeType: "image/png" },
            ],
            isError: false,
        } as never;
        expect(await fireAfterTool("bash", result)).toBeUndefined();
    });

    it("MCP JSON 输出走 json 压缩器", async () => {
        const original = bigJson();
        const result = await fireAfterTool("mcp__fixture__search", textResult(original));
        expect(result).toBeDefined();
        const compressed = (result!.output as Array<{ type: string; text: string }>)[0]!.text;
        expect(compressed).toContain("（json");
        const hash = extractHash(compressed);
        expect(hash).toBeDefined();
        expect(retrieveOriginal(hash!)).toBe(original);
    });

    it("uses current Agent tool capability registration for web settings, and leaves MCP/search names in their own groups", async () => {
        const selectedExtensions=[{name:"fixture-web"}];
        const names=["article_reader","news_lookup","project_search","mcp__fixture__search"];
        const api={agent:async()=>({tools:names.map(name=>({name})),extensions:selectedExtensions})};
        const context={};
        const text=bigLog();
        updateCompressorConfig({tools:{web:false,grep:true,mcp:true,other:false}});
        toolsForCapability.mockClear();
        expect(await fireAfterTool("article_reader",textResult(text),api,context)).toBeUndefined();
        expect(toolsForCapability).toHaveBeenCalledTimes(2);
        const opts={agentId:"fixture-agent",availableToolNames:new Set(names),selectedExtensions};
        expect(toolsForCapability).toHaveBeenCalledWith("public-web-search",opts);
        expect(toolsForCapability).toHaveBeenCalledWith("public-web-fetch",opts);
        expect(await fireAfterTool("project_search",textResult(text),api,context)).toBeUndefined();
        toolsForCapability.mockClear();
        expect(await fireAfterTool("mcp__fixture__search",textResult(text),api,context)).toBeDefined();
        expect(toolsForCapability).not.toHaveBeenCalled();
        updateCompressorConfig({tools:{web:true,grep:false,mcp:false,other:false}});
        for(const name of ["article_reader","news_lookup"]){
            const result=await fireAfterTool(name,textResult(text),api,context);
            expect(result?.output[0]).toMatchObject({type:"text",text:expect.stringContaining("log")});
        }
        expect(await fireAfterTool("mcp__fixture__search",textResult(text),api,context)).toBeUndefined();
        expect(await fireAfterTool("project_search",textResult(text),api,context)).toBeUndefined();
    });

    it("grep 输出走 search 压缩器（长匹配行截断）", async () => {
        const original = Array.from({ length: 150 }, (_, i) => `src/f${i}.ts:${i}: ${"hit".repeat(300)}`).join("\n");
        const result = await fireAfterTool("grep", textResult(original));
        expect(result).toBeDefined();
        const compressed = (result!.output as Array<{ type: string; text: string }>)[0]!.text;
        expect(compressed).toContain("（search");
        expect(compressed).toContain("src/f0.ts:0:");
    });

    it("EPR 兜底：启发式无收益 + llmReducer 开启 + 回执验证通过 → 回执替换", async () => {
        const body = incompressibleLog();
        const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
        const validReceipt = JSON.stringify({
            schema: REDUCER_RECEIPT_SCHEMA,
            source_sha256: hash,
            status: "success",
            uncertain: false,
            evidence: [{ kind: "summary", quote: body.slice(0, 20) }],
        });
        const completeSimple = vi.fn(async () => ({
            role: "assistant",
            content: [{ type: "text", text: validReceipt }],
            stopReason: "stop",
        }));
        const fakeModels = {
            getModel: () => ({ id: "reducer-x" }),
            completeSimple,
        } as unknown as Models;

        updateCompressorConfig({ llmReducer: true, reducerModel: "test/reducer-x" });
        const result = await fireAfterTool("bash", textResult(body), { models: fakeModels });

        expect(completeSimple).toHaveBeenCalledTimes(1);
        expect(result).toBeDefined();
        const text = (result!.output as Array<{ text: string }>)[0]!.text;
        expect(text).toContain("[headroom:receipt]");
        expect(text).toContain("verified_evidence:");
        // 证据纪律：原文已先行归档
        expect(retrieveOriginal(hash)).toBe(body);
    });

    it("EPR 会话模型回落：reducerModel 空 + llmReducer 开 → 用会话当前模型出回执", async () => {
        const body = incompressibleLog();
        const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
        const validReceipt = JSON.stringify({
            schema: REDUCER_RECEIPT_SCHEMA,
            source_sha256: hash,
            status: "success",
            uncertain: false,
            evidence: [{ kind: "summary", quote: body.slice(0, 20) }],
        });
        const completeSimple = vi.fn(async () => ({
            role: "assistant",
            content: [{ type: "text", text: validReceipt }],
            stopReason: "stop",
        }));
        const getModel = vi.fn(() => ({ id: "session-model" }));
        const fakeModels = { getModel, completeSimple } as unknown as Models;
        // AgentDoc 快照回会话当前模型；HookApi 的 conversationId/snapshot 走 fake
        const api = {
            models: fakeModels,
            conversationId: "c1",
            snapshot: async () => ({ model: { provider: "test", modelId: "session-model" } }),
        };

        updateCompressorConfig({ llmReducer: true, reducerModel: "" });
        const result = await fireAfterTool("bash", textResult(body), api, {});

        // 会话模型作为回执模型解析（provider/modelId 均来自快照）
        expect(getModel).toHaveBeenCalledWith("test", "session-model");
        expect(completeSimple).toHaveBeenCalledTimes(1);
        expect(result).toBeDefined();
        expect((result!.output as Array<{ text: string }>)[0]!.text).toContain("[headroom:receipt]");
    });

    it("EPR 会话模型回落失败（无 context / 快照读不到模型）→ fail-open 原样放行", async () => {
        const completeSimple = vi.fn();
        const fakeModels = { getModel: vi.fn(), completeSimple } as unknown as Models;
        updateCompressorConfig({ llmReducer: true, reducerModel: "" });
        // 无 context：会话模型解析不了 → 不请模型原样放行
        expect(await fireAfterTool("bash", textResult(incompressibleLog()), { models: fakeModels })).toBeUndefined();
        expect(completeSimple).not.toHaveBeenCalled();
        // 有 context 但会话未设模型（快照无 model 字段）
        const api = {
            models: fakeModels,
            conversationId: "c1",
            snapshot: async () => ({}),
        };
        expect(await fireAfterTool("bash", textResult(incompressibleLog()), api, {})).toBeUndefined();
        expect(completeSimple).not.toHaveBeenCalled();
    });

    it("EPR 关闭（默认）或验证失败 → 原样放行", async () => {
        // 默认关：不请模型
        const completeSimple = vi.fn();
        const fakeModels = { getModel: () => ({}), completeSimple } as unknown as Models;
        expect(await fireAfterTool("bash", textResult(incompressibleLog()), { models: fakeModels })).toBeUndefined();
        expect(completeSimple).not.toHaveBeenCalled();

        // 开启但回执验证失败（quote 不在原文）→ fail-open 原样放行
        const body = incompressibleLog();
        const hash = createHash("sha256").update(body).digest("hex").slice(0, 16);
        const badReceipt = JSON.stringify({
            schema: REDUCER_RECEIPT_SCHEMA,
            source_sha256: hash,
            status: "success",
            uncertain: false,
            evidence: [{ kind: "summary", quote: "这句话不在日志里" }],
        });
        updateCompressorConfig({ llmReducer: true, reducerModel: "test/reducer-x" });
        const badModels = {
            getModel: () => ({}),
            completeSimple: async () => ({
                role: "assistant",
                content: [{ type: "text", text: badReceipt }],
                stopReason: "stop",
            }),
        } as unknown as Models;
        expect(await fireAfterTool("bash", textResult(body), { models: badModels })).toBeUndefined();
    });
});

describe("headroom_retrieve 工具（分页）", () => {
    beforeEach(() => {
        updateCompressorConfig({ enabled: true, tools: { bash: true, grep: true, mcp: true, other: false } });
        purgeAll();
    });

    function retrieveTool() {
        const tool = (extension.tools ?? []).find((t) => t.name === "headroom_retrieve");
        expect(tool).toBeDefined();
        return tool!;
    }

    it("按 hash 取回原文（小文件单页 eof）", async () => {
        // 直接归档小文件并手写标记，绕过 afterTool（bigLog ≈ 40KB 会跨页）
        const original = "SMALL ARCHIVE BODY\n".repeat(20);
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;

        const tool = retrieveTool();
        const retrieved = await tool.execute({ hash } as never, {} as never, {} as never);
        const text = (retrieved.output as Array<{ text: string }>)[0]!.text;
        expect(text).toContain("eof=true");
        expect(text).toContain(original);
        expect(retrieved.isError).toBeUndefined();
    });

    it("大原文分页：next_offset 续读直至 eof", async () => {
        const original = ("中文字符边界测试。".repeat(3000) + "\n").repeat(3); // ≈ 60KB（多字节）
        const result = await fireAfterTool("bash", textResult(original));
        const compressed = (result!.output as Array<{ text: string }>)[0]!.text;
        const hash = extractHash(compressed)!;

        const tool = retrieveTool();
        let offset = 0;
        const collected: string[] = [];
        for (let i = 0; i < 20; i += 1) {
            const page = await tool.execute({ hash, offset } as never, {} as never, {} as never);
            const text = (page.output as Array<{ text: string }>)[0]!.text;
            const header = text.slice(0, text.indexOf("]\n") + 2);
            const body = text.slice(header.length);
            collected.push(body);
            const nextOffset = Number(/next_offset=(\d+)/.exec(header)![1]);
            const eof = /eof=true/.test(header);
            if (eof) break;
            offset = nextOffset;
        }
        expect(collected.join("")).toBe(original);
    });

    it("无效 hash 返回 isError 提示", async () => {
        const tool = retrieveTool();
        const retrieved = await tool.execute({ hash: "ffffffffffffffff" } as never, {} as never, {} as never);
        expect(retrieved.isError).toBe(true);
        expect((retrieved.output as Array<{ text: string }>)[0]!.text).toContain("未找到");
    });
});

describe("/compressor 命令", () => {
    beforeEach(async () => {
        receipts.length = 0;
        await rotateLedger();
        updateCompressorConfig({ enabled: true, tools: { bash: true, grep: true, mcp: true, other: false } });
    });

    it("stats 从账本聚合压缩记录", async () => {
        await fireAfterTool("bash", textResult(bigLog()));
        await commands[0]!.handler("s1", "stats");
        const last = receipts.at(-1)!;
        expect(last).toContain("上下文压缩器统计");
        expect(last).toContain("bash");
    });

    it("off/on 切换全局开关", async () => {
        await commands[0]!.handler("s1", "off");
        expect(readConfig().enabled).toBe(false);
        expect(receipts.at(-1)).toContain("关闭");

        await commands[0]!.handler("s1", "on");
        expect(readConfig().enabled).toBe(true);
        expect(receipts.at(-1)).toContain("开启");
    });

    it("purge 清空存档并回执条数；reset 轮转账本", async () => {
        await fireAfterTool("bash", textResult(bigLog()));
        await commands[0]!.handler("s1", "purge");
        expect(receipts.at(-1)).toMatch(/已清空 CCR 原文存档 \d+ 条/);

        await commands[0]!.handler("s1", "reset");
        expect(receipts.at(-1)).toContain("轮转");
    });

    it("reset 轮转后 stats 归零（新账本从空开始）", async () => {
        await fireAfterTool("bash", textResult(bigLog()));
        await commands[0]!.handler("s1", "reset");
        const stats = aggregateLedger();
        expect(stats.compressCalls).toBe(0);
    });

    it("未知参数返回用法提示", async () => {
        await commands[0]!.handler("s1", "bogus");
        expect(receipts.at(-1)).toContain("用法：/compressor");
    });
});
