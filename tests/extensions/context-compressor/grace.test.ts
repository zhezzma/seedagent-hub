/**
 * FULL_SENDS 宽限期投影测试（v2 融合核心行为）：
 * - 新压缩块（块后 assistant 数 < graceSends 且在末 8 条内）→ 投影原文；
 * - 计数达限 / 老块（位置守卫）/ 宽限关闭 / 归档缺失 / 回执标记 → 沿用压缩态。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@earendil-works/pi-ai";

import { graceBeforeRequest } from "@/extensions/context-compressor/grace.js";
import { hasHeadroomMarker, parseCompressedMarker } from "@/extensions/context-compressor/marker.js";
import { configureCcrStore, purgeAll, storeOriginal } from "@/extensions/context-compressor/ccr-store.js";
import { configureLedger, rotateLedger } from "@/extensions/context-compressor/ledger.js";
import { configureCompressorConfig, updateCompressorConfig } from "@/extensions/context-compressor/config.js";

const dataDir = mkdtempSync(join(tmpdir(), "seedagent-cc-grace-"));
let extConfig: Record<string, unknown> = {};
configureCcrStore({ dataDir, log: { warn: vi.fn() } });
configureLedger({ dataDir, log: { warn: vi.fn() } });
configureCompressorConfig({
    get: () => extConfig,
    update: (fn) => {
        extConfig = fn(extConfig);
        return extConfig;
    },
});

function userMsg(text: string): Message {
    return { role: "user", content: text, timestamp: Date.now() } as never;
}

function assistantMsg(text = "ok"): Message {
    return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never;
}

function toolResultMsg(text: string): Message {
    return {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        content: [{ type: "text", text }],
        isError: false,
        timestamp: Date.now(),
    } as never;
}

function markerFor(hash: string): string {
    return `compressed body\n\n[headroom:v2] 本输出已压缩（log）：原文 hash=${hash} 已存档。`;
}

describe("grace 投影", () => {
    beforeEach(async () => {
        await rotateLedger();
        purgeAll();
        updateCompressorConfig({ enabled: true, graceSends: 2 });
    });

    it("新压缩块投影原文，历史（落盘内容）保持压缩态", async () => {
        const original = "ORIGINAL LOG BODY\n".repeat(50);
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        const messages = [userMsg("run it"), assistantMsg(), toolResultMsg(markerFor(hash))];

        const result = await graceBeforeRequest({ messages }, {} as never, {} as never);
        expect(result).toBeDefined();
        const projected = result!.messages[2] as { content: Array<{ text: string }> };
        expect(projected.content[0]!.text).toBe(original);
        // 其余消息原样
        expect(result!.messages[0]).toBe(messages[0]);
    });

    it("发送计数达 graceSends 后停止投影（无状态推导）", async () => {
        const original = "BODY\n".repeat(100);
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        const block = toolResultMsg(markerFor(hash));

        // 第 1 次请求：块后 0 条 assistant → 投影
        expect(await graceBeforeRequest({ messages: [block] }, {} as never, {} as never)).toBeDefined();
        // 第 2 次：块后 1 条 assistant → 投影
        expect(await graceBeforeRequest({ messages: [block, assistantMsg()] }, {} as never, {} as never)).toBeDefined();
        // 第 3 次：块后 2 条 assistant → 达限，沿用压缩态
        expect(
            await graceBeforeRequest({ messages: [block, assistantMsg(), assistantMsg()] }, {} as never, {} as never),
        ).toBeUndefined();
    });

    it("位置守卫：远离尾部的老块永不投影（防会话恢复后大后缀缓存失效）", async () => {
        const original = "OLD\n".repeat(100);
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        // 块在 20 条消息的开头（floor = len-8 = 12，index 0 < floor）
        const messages: Message[] = [toolResultMsg(markerFor(hash))];
        for (let i = 0; i < 19; i += 1) messages.push(userMsg(`filler ${i}`));

        expect(await graceBeforeRequest({ messages }, {} as never, {} as never)).toBeUndefined();
    });

    it("graceSends = 0 关闭宽限", async () => {
        updateCompressorConfig({ graceSends: 0 });
        const original = "BODY\n".repeat(100);
        const hash = (await storeOriginal(original, { toolName: "bash", kind: "log" }))!;
        expect(await graceBeforeRequest({ messages: [toolResultMsg(markerFor(hash))] }, {} as never, {} as never)).toBeUndefined();
    });

    it("归档缺失/过期 → fail-open 沿用压缩态", async () => {
        const marker = markerFor("0000000000000000");
        expect(await graceBeforeRequest({ messages: [toolResultMsg(marker)] }, {} as never, {} as never)).toBeUndefined();
    });

    it("EPR 回执标记不是压缩标记，不参与投影", async () => {
        const receipt = "[headroom:receipt]\nschema=headroom-evidence-receipt/1\nsource_sha256=abc";
        expect(await graceBeforeRequest({ messages: [toolResultMsg(receipt)] }, {} as never, {} as never)).toBeUndefined();
    });

    it("无标记的普通 toolResult 不触发投影，且零数组拷贝、不 split 普通长文本", async () => {
        const plain = "normal log line\n".repeat(1000);
        const splitSpy = vi.spyOn(String.prototype, "split");
        try {
            const messages = [userMsg("hi"), assistantMsg(), toolResultMsg(plain)];
            expect(await graceBeforeRequest({ messages }, {} as never, {} as never)).toBeUndefined();
            expect(parseCompressedMarker(plain)).toBeUndefined();
            expect(hasHeadroomMarker(plain)).toBe(false);
            expect(splitSpy).not.toHaveBeenCalled();
        } finally {
            splitSpy.mockRestore();
        }
    });
});
