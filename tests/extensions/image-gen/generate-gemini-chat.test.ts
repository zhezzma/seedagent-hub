import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { generateGeminiChat } from "@/extensions/image-gen/generate-gemini-chat.js";
import { compressForUpstream } from "@/extensions/image-gen/image-compress.js";
import { initImageGenTestContext } from "./setup-ctx.js";

// 压缩层 mock：透传（真实压缩行为由宿主负责），
// 避免单测拉起真实 Photon wasm
vi.mock("@/extensions/image-gen/image-compress.js", () => ({
    compressForUpstream: vi.fn(async (image: { data: string; mimeType: string }) => image),
    getAgentImageCompressionConfig: vi.fn(() => undefined),
}));

// url 图片块落盘锚点（同 context-builder.test.ts 模式）：临时目录存放 /assets/images/...
const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "gemini-chat-test-"));
});

const resolveAsset = (url: string): string | undefined => {
    if (!url.startsWith("/assets/")) return undefined;
    return join(tempRoot, url.slice("/assets/".length));
};

const PNG_DATA_URI = "data:image/png;base64,aGVsbG8=";

describe("generateGeminiChat", () => {
    beforeEach(() => {
        initImageGenTestContext({
            dataRoot: tempRoot,
            media: {
                statImageAsync: async (url: string) => {
                    const p = resolveAsset(url);
                    if (!p) return undefined;
                    try {
                        const s = await stat(p);
                        return { size: s.size, absPath: p };
                    } catch {
                        return undefined;
                    }
                },
                readImageToBase64Async: async (url: string) => {
                    const p = resolveAsset(url);
                    if (!p) return undefined;
                    try {
                        return (await readFile(p)).toString("base64");
                    } catch {
                        return undefined;
                    }
                },
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        const imagesDir = join(tempRoot, "images");
        if (existsSync(imagesDir)) rmSync(imagesDir, { recursive: true, force: true });
    });

    /** 构造 Gemini chat completions 图片响应 */
    function geminiImageResponse(outputDataUri: string): Response {
        return new Response(JSON.stringify({
            choices: [
                {
                    message: {
                        images: [{ image_url: { url: outputDataUri } }],
                    },
                },
            ],
        }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }

    it("显式 inputImages 追加为尾部图片消息并与 prompt 合并成同一条 multimodal user 消息", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(geminiImageResponse(`data:image/png;base64,${outputBase64}`));
        vi.stubGlobal("fetch", mockFetch);

        const branch = [];

        const images = await generateGeminiChat(
            { baseUrl: "https://gateway.example/v1", apiKey: "test-key" },
            "把这张图变成油画风格",
            "google/gemini-3-pro-image",
            branch,
            1,
            undefined,
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://gateway.example/v1/chat/completions");
        expect(init.method).toBe("POST");

        // prompt 与显式图片在同一条 user 消息里（“基于这张图执行这个指令”的稳定形态）
        const body = JSON.parse(String(init.body)) as {
            model: string;
            stream: boolean;
            messages: Array<{ role: string; content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
        };
        expect(body.model).toBe("google/gemini-3-pro-image");
        expect(body.stream).toBe(false);
        expect(body.messages).toHaveLength(1);
        expect(body.messages[0].role).toBe("user");
        expect(body.messages[0].content[0]).toEqual({ type: "text", text: "把这张图变成油画风格" });
        expect(body.messages[0].content[1]).toEqual({ type: "image_url", image_url: { url: PNG_DATA_URI } });

        expect(images).toEqual([{ data: outputBase64, mimeType: "image/png" }]);
    });

    it("无 inputImages 时只发 prompt 文本（纯文生图）", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(geminiImageResponse(`data:image/png;base64,${outputBase64}`));
        vi.stubGlobal("fetch", mockFetch);

        const branch = [];

        await generateGeminiChat(
            { baseUrl: "https://gateway.example/v1", apiKey: "test-key" },
            "画一只赛博朋克风格的猫",
            "google/gemini-3-pro-image",
            branch,
            1,
        );

        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        const body = JSON.parse(String(init.body)) as {
            messages: Array<{ role: string; content: string }>;
        };
        expect(body.messages).toEqual([
            { role: "user", content: "画一只赛博朋克风格的猫" },
        ]);
    });

    it("先压历史上下文再追加 inputImages：显式 inputImages 不被二次压缩解码", async () => {
        vi.mocked(compressForUpstream).mockClear();
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(geminiImageResponse(`data:image/png;base64,${outputBase64}`));
        vi.stubGlobal("fetch", mockFetch);

        // 历史 url 图片块（硬切后唯一合法形态）：文件内容即旧 base64 断言值，
        // 读盘物化后压缩调用参数保持不变
        const historyDir = join(tempRoot, "images", "session", "test-sid");
        mkdirSync(historyDir, { recursive: true });
        writeFileSync(join(historyDir, "history.png"), Buffer.from("aGlzdG9yeQ==", "base64"));

        const branch = [
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "text", text: "参考旧图" },
                        { type: "image", url: "/assets/images/session/test-sid/history.png", mimeType: "image/png" },
                    ],
                }],
            },
            {
                kind: "pi.assistant",
                model: [{ role: "assistant", content: "好的" }],
            },
            {
                kind: "pi.user",
                model: [{ role: "user", content: "按新图重画" }],
            },
        ];

        await generateGeminiChat(
            { baseUrl: "https://gateway.example/v1", apiKey: "test-key" },
            "按新图重画",
            "google/gemini-3-pro-image",
            branch,
            1,
            undefined,
            [{ data: "aW5wdXQ=", mimeType: "image/jpeg" }],
        );

        // 仅压缩历史上下文里的图片，不重复解码 index.ts 已压过的 inputImages
        expect(compressForUpstream).toHaveBeenCalledTimes(1);
        expect(compressForUpstream).toHaveBeenCalledWith({ data: "aGlzdG9yeQ==", mimeType: "image/png" });
        expect(compressForUpstream).not.toHaveBeenCalledWith({ data: "aW5wdXQ=", mimeType: "image/jpeg" });

        // 最终请求仍同时包含历史图与合并后的 inputImages
        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: unknown }> };
        expect(body.messages).toHaveLength(3);
        expect(body.messages[2]).toEqual({
            role: "user",
            content: [
                { type: "text", text: "按新图重画" },
                { type: "image_url", image_url: { url: "data:image/jpeg;base64,aW5wdXQ=" } },
            ],
        });
    });
});
