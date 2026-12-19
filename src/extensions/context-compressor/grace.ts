/**
 * FULL_SENDS 宽限期投影（融合 SoL-Pi ObservationPack 的核心时机策略）。
 *
 * 落盘的历史永远是压缩态（前缀字节稳定的根基不动）；本模块只在实际组装
 * provider 请求时做临时替换：新压缩块的前 N 次（graceSends，默认 2）请求
 * 投影原文——模型刚拿到的大输出在紧接着的 1-2 轮几乎必然还要引用，宽限期
 * 免掉了「被迫 retrieve → 2 次模型请求 + 全文按写回价重新进上下文」的亏损。
 *
 * 缓存经济学安全性（设计核心）：
 * - 宽限只对「新鲜块」生效，新鲜块按定义在历史尾部，其后缀只有当前轮的几条
 *   消息——第 N+1 次请求换回压缩态时缓存失效重写的后缀趋近于零；
 * - 位置守卫（末 8 条内）封死「挂起的会话恢复后老块突然投影原文」的边角：
 *   老块投影原文会让其后整个大后缀缓存失效；
 * - 旧块（发送计数 ≥ graceSends）投影 = 落盘内容 = 字节稳定 = 永久缓存命中。
 *
 * 发送计数用 SoL-Pi 的无状态推导（数块之后的 assistant 消息数），进程重启
 * 与会话恢复天然正确。整体 fail-open：任何异常放行落盘内容。
 */
import type { Message } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import type { HookApi } from "@earendil-works/pi-durable";
import { readConfig } from "./config.js";
import { retrieveOriginalAsync } from "./ccr-store.js";
import { parseCompressedMarker } from "./marker.js";
import { appendEvent } from "./ledger.js";

let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureGraceLogger(warn: (msg: string) => void): void {
    configuredWarn = warn;
}

/** 位置守卫：只有位于消息列表末 N 条内的块才允许宽限投影。 */
const POSITION_WINDOW = 8;

interface ToolResultLike {
    role: "toolResult";
    content: Array<{ type: string; text?: string }>;
}

function isToolResult(message: Message | undefined): message is Message & ToolResultLike {
    return (
        message !== undefined &&
        (message as { role?: string }).role === "toolResult" &&
        Array.isArray((message as { content?: unknown }).content)
    );
}

function markerHash(message: Message & ToolResultLike): string | undefined {
    for (const block of message.content) {
        if (block.type !== "text" || typeof block.text !== "string") continue;
        const parsed = parseCompressedMarker(block.text);
        if (parsed) return parsed.hash;
    }
    return undefined;
}

/**
 * beforeRequest 处理器（GenerationTask 钩子）。
 * 返回 { messages } 仅当发生宽限投影；否则 undefined（沿用落盘内容）。
 */
export async function graceBeforeRequest(
    request: { messages: readonly Message[] },
    _api: HookApi,
    _context: Context,
): Promise<{ messages: Message[] } | undefined> {
    try {
        const { graceSends } = readConfig();
        if (graceSends <= 0) return undefined;

        const messages = request.messages;
        if (messages.length === 0) return undefined;
        const start = Math.max(0, messages.length - POSITION_WINDOW);

        // 无状态发送计数：仅扫描位置守卫窗口（末 8 条）内每条消息之后跟随的 assistant 数
        const assistantCountsAfter = new Array<number>(messages.length - start);
        let assistantCount = 0;
        for (let index = messages.length - 1; index >= start; index -= 1) {
            assistantCountsAfter[index - start] = assistantCount;
            if ((messages[index] as { role?: string } | undefined)?.role === "assistant") assistantCount += 1;
        }

        // 惰性浅拷贝：仅在首次发生宽限投影替换时创建 [...messages]，无压缩块时零数组拷贝
        let projected: Message[] | undefined;
        // 同 hash 去重：同一请求里同内容的多个压缩块只投影首个（内容寻址下
        // 同 hash 即同原文，重复投影只添体积不添信息）
        const graceSent = new Set<string>();

        for (let index = start; index < messages.length; index += 1) {
            const message = messages[index];
            if (!isToolResult(message)) continue;
            const hash = markerHash(message);
            if (!hash || graceSent.has(hash)) continue;

            const sendsSoFar = assistantCountsAfter[index - start]!;
            if (sendsSoFar >= graceSends) continue;

            const original = await retrieveOriginalAsync(hash);
            if (original === undefined) continue; // 归档缺失/过期 → 沿用压缩态

            projected ??= [...messages];
            projected[index] = {
                ...message,
                content: [{ type: "text", text: original }],
            } as Message;
            graceSent.add(hash);
            appendEvent({ event: "full", hash, sendNumber: sendsSoFar + 1 });
        }

        return projected ? { messages: projected } : undefined;
    } catch (error) {
        // fail-open：宽限失败绝不能打断请求
        configuredWarn(`[context-compressor] 宽限投影失败（fail-open）: ${error}`);
        return undefined;
    }
}
