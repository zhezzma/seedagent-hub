/**
 * image-gen 会话清理钩子的注册面语义测试（拆分钉）：
 *
 * v16 形态：activate(ctx) 返回 hooks["session.delete"]（只清内存 pending 补发表），
 * 不再注册 session.purge；pi.generation 仅保留 afterResponse/onYield，不再注册 pi.tool。
 */
import { describe, expect, it, vi } from "vitest";
import { initImageGenTestContext } from "./setup-ctx.js";

vi.mock("@/extensions/image-gen/generate-openai.js", () => ({ generateOpenai: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-gemini-chat.js", () => ({ generateGeminiChat: vi.fn() }));
vi.mock("@/extensions/image-gen/generate-openai-chat.js", () => ({ generateOpenaiChat: vi.fn() }));

import { activate } from "@/extensions/image-gen/index.js";

const payload = { sessionId: "img-agent-7" };

describe("image-gen 会话清理钩子注册面（拆分钉）", () => {
    it("只注册 delete 钩子清 pending，不再重复注册 purge 钩子（sessions/<sid>/ 由核心 session-attachments 统一清理）", async () => {
        const ctx = initImageGenTestContext({ config: { imageModels: [] } });
        const activation = await activate(ctx);
        const deleteHook = activation.hooks?.["session.delete"];
        expect(deleteHook).toBeTruthy();
        expect(activation.hooks?.["session.purge"]).toBeUndefined();

        // 软删：内存 pending 清理，磁盘图片目录不动（可恢复）
        await deleteHook!(payload as never);

        // GenerationTask.beforeRequest 已平移至核心 session-media-context，image-gen 仅保留 afterResponse/onYield
        const genHook = (activation.extension.hooks ?? []).find((h) => h.task === "pi.generation");
        expect((genHook?.handlers as Record<string, unknown> | undefined)?.beforeRequest).toBeUndefined();
    });
});

describe("image-gen read 图片引用化钩子已上收核心（E-11 回归钉）", () => {
    it("image-gen 不再注册 ToolTask（pi.tool）钩子（已统一上收至核心 session-media-context）", async () => {
        const ctx = initImageGenTestContext({ config: { imageModels: [] } });
        const activation = await activate(ctx);
        const registration = (activation.extension.hooks ?? []).find((h) => h.task === "pi.tool");
        expect(registration).toBeUndefined();
    });
});
