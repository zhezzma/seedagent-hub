/**
 * headroom_retrieve 工具 v2：模型侧取回被压缩输出的原文（CCR 的 R）。
 * v2 升级（SoL-Pi obs_recall 同款）：分页读取——16KB/400 行每页，
 * 返回 next_offset/eof 续读语义，防止「取回原文」这步本身撑爆上下文。
 *
 * 工具描述即模型教学面：「看到 [headroom:v2] 标记需要全文时调我」。
 */
import { Type } from "typebox";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { PAGE_LIMITS, readPageAsync } from "./ccr-store.js";
import { appendEvent } from "./ledger.js";

export function createHeadroomRetrieveTool(): ToolRegistration {
    return {
        name: "headroom_retrieve",
        description:
            "取回被上下文压缩器折叠的工具输出原文（分页）。当工具输出出现 [headroom:v2] 标记（含 16 位 hash），" +
            "且你需要被省略/折叠的完整内容（而不是摘要）时调用；hash 必填，offset 传上次返回的 next_offset 续读下一页。" +
            "不需要全文时不要调用。",
        parameters: Type.Object({
            hash: Type.String({ description: "压缩标记中的 hash（16 位十六进制字符串）" }),
            offset: Type.Optional(Type.Integer({ minimum: 0, description: "字节偏移，默认 0；续读传上次返回的 next_offset" })),
        }),
        async execute(args: { hash: string; offset?: number }) {
            const page = await readPageAsync(args.hash, args.offset ?? 0, PAGE_LIMITS);
            if (page === undefined) {
                return {
                    output: [
                        {
                            type: "text" as const,
                            text: `未找到 hash=${args.hash} 的原文（可能已过 24h TTL 清理、offset 越界或 hash 不存在）。请基于现有压缩内容继续工作。`,
                        },
                    ],
                    isError: true,
                };
            }
            appendEvent({ event: "recall", hash: args.hash, offset: args.offset ?? 0, bytes: page.bytes, eof: page.eof });
            const header =
                `[headroom_retrieve hash=${args.hash} offset=${args.offset ?? 0} ` +
                `next_offset=${page.nextOffset} eof=${page.eof} chunk_bytes=${page.bytes} chunk_lines=${page.lines}]\n`;
            return { output: [{ type: "text" as const, text: header + page.text }] };
        },
    };
}
