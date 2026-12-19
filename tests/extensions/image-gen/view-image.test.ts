import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { initImageGenTestContext } from "./setup-ctx.js";

const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

const realSetImmediate = setImmediate;
/** 等待异步 readFile 完成后首次进入 describeImage（fake timers 下 advanceTimersByTimeAsync(0) 不等 libuv 线程池） */
async function flushUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
        await new Promise<void>((resolve) => realSetImmediate(resolve));
    }
    if (!predicate()) {
        throw new Error(`flushUntil timed out after ${timeoutMs}ms waiting for predicate`);
    }
}

const fsSpies = vi.hoisted(() => ({
    readSync: vi.fn(),
    readFileSync: vi.fn(),
    readFile: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs")>();
    return {
        ...actual,
        readSync: (...args: Parameters<typeof actual.readSync>) => {
            fsSpies.readSync(...args);
            return actual.readSync(...args);
        },
        readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
            fsSpies.readFileSync(...args);
            return actual.readFileSync(...args);
        },
    };
});

vi.mock("node:fs/promises", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:fs/promises")>();
    return {
        ...actual,
        readFile: (...args: Parameters<typeof actual.readFile>) => {
            fsSpies.readFile(...args);
            return actual.readFile(...args);
        },
    };
});

const tempRoot = vi.hoisted(() => {
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    return fs.mkdtempSync(path.join(os.tmpdir(), "view-image-test-"));
});

const pickVisionModelMock = vi.hoisted(() => vi.fn());
const describeImageMock = vi.hoisted(() => vi.fn());

// view-image 内部直接请求识图模型：mock 掉模型选择与识图请求
vi.mock("@/extensions/image-gen/types.js", () => ({
    pickVisionModel: pickVisionModelMock,
}));
vi.mock("@/extensions/image-gen/generate-vision.js", () => ({
    describeImage: describeImageMock,
}));
// 压缩层 mock：透传（识图 fallback 收到的 base64/mimeType 不变，既有断言零改动）
vi.mock("@/extensions/image-gen/image-compress.js", () => ({
    compressForUpstream: vi.fn(async (image: { data: string | Uint8Array; mimeType: string }) => ({
        data: typeof image.data === "string"
            ? image.data
            : Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString("base64"),
        mimeType: image.mimeType,
    })),
    getAgentImageCompressionConfig: vi.fn(() => undefined),
}));

import { executeViewImage, viewImageToolDefinition } from "@/extensions/image-gen/view-image.js";
import { compressForUpstream } from "@/extensions/image-gen/image-compress.js";

const EXT_TO_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
};

function looksLikeTestImage(buf: Buffer, mimeType: string): boolean {
    if (buf.length < 2) return false;
    if (mimeType === "image/png") return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    if (mimeType === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8;
    if (mimeType === "image/gif") return buf.length >= 6 && buf.subarray(0, 4).toString("ascii") === "GIF8";
    if (mimeType === "image/webp") return buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
    if (mimeType === "image/bmp") return buf[0] === 0x42 && buf[1] === 0x4d;
    return false;
}

describe("view_image", () => {
    const visionEntry = { provider: "openrouter", model: "google/gemini-3-pro", name: "Gemini" };

    beforeEach(() => {
        initImageGenTestContext({
            dataRoot: tempRoot,
            media: {
                maxImageBytes: IMAGE_MAX_BYTES,
                isUnreachableWindowsDrivePath: (url: string) =>
                    process.platform !== "win32" && /^[a-zA-Z]:[\\/]/.test(url),
                imageMimeFromPath: (url: string) => {
                    const m = url.toLowerCase().match(/\.(png|jpe?g|gif|webp|bmp|ico)(?:$|[?#])/);
                    return m ? EXT_TO_MIME[`.${m[1]}`] : undefined;
                },
                resolveImageUrlToPath: (url: string) => {
                    const clean = url.split(/[?#]/)[0];
                    if (clean.startsWith("/assets/")) return join(tempRoot, clean.slice("/assets/".length));
                    if (/^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith("/")) return clean;
                    return join(tempRoot, clean);
                },
                looksLikeImage: looksLikeTestImage,
            },
        });
        pickVisionModelMock.mockReset().mockReturnValue(undefined);
        describeImageMock.mockReset();
        fsSpies.readSync.mockClear();
        fsSpies.readFileSync.mockClear();
        fsSpies.readFile.mockClear();
    });

    afterEach(() => {
        const imagesDir = join(tempRoot, "images");
        if (existsSync(imagesDir)) rmSync(imagesDir, { recursive: true, force: true });
    });

    it("工具定义有正确的 name 和 parameters", () => {
        expect(viewImageToolDefinition.name).toBe("view_image");
        expect(viewImageToolDefinition.parameters).toBeDefined();
    });

    it("读取存在的图片返回 url 引用 image 块（不内联 base64，防 session 膨胀）", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-view");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        const result = await executeViewImage({ url: "/assets/images/session/sid-view/test.png" });
        expect(result.output).toHaveLength(1);
        expect(result.output[0].type).toBe("image");
        expect((result.output[0] as any).url).toBe("/assets/images/session/sid-view/test.png");
        expect((result.output[0] as any).data).toBe("");
        expect((result.output[0] as any).mimeType).toBe("image/png");
        expect((result.details as any).url).toBe("/assets/images/session/sid-view/test.png");
    });

    it("文件不存在返回错误文本", async () => {
        const result = await executeViewImage({ url: "/assets/images/session/nope/missing.png" });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("找不到");
    });

    it("非图片扩展名被拒绝", async () => {
        mkdirSync(join(tempRoot, "images", "session", "sid-bad"), { recursive: true });
        writeFileSync(join(tempRoot, "images", "session", "sid-bad", "file.txt"), "not an image");

        const result = await executeViewImage({ url: "/assets/images/session/sid-bad/file.txt" });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("不支持");
    });

    it("超过 IMAGE_MAX_BYTES 返回图片过大（不进入识图/注入链）", async () => {
        const dir = join(tempRoot, "images", "session", "sid-huge");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "huge.png"), Buffer.alloc(IMAGE_MAX_BYTES + 1));

        const result = await executeViewImage({ url: "/assets/images/session/sid-huge/huge.png" });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("图片过大");
        expect(describeImageMock).not.toHaveBeenCalled();
    });

    it("非 Windows 宿主传 Windows 盘符路径返回明确错误（与 loadInputImage 一致）", async () => {
        if (process.platform === "win32") return;

        const result = await executeViewImage({ url: "D:\\pics\\img.png" });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("Windows 路径在当前环境");
        expect((result.output[0] as any).text).toContain("D:\\pics\\img.png");
    });

    it("图片扩展名但内容不是有效图片时拒绝", async () => {
        mkdirSync(join(tempRoot, "images", "session", "sid-fake"), { recursive: true });
        writeFileSync(join(tempRoot, "images", "session", "sid-fake", "fake.png"), "not really png");

        const result = await executeViewImage({ url: "/assets/images/session/sid-fake/fake.png" });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("不是有效图片");
    });

    it("支持磁盘绝对路径识别图片（data 目录之外，含正斜杠形式）", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const outsideDir = join(tmpdir(), `view-image-abs-${randomUUID().slice(0, 8)}`);
        mkdirSync(outsideDir, { recursive: true });
        const abs = join(outsideDir, "abs.png");
        writeFileSync(abs, Buffer.from(pngBase64, "base64"));
        try {
            // 平台原生分隔符形式
            const result = await executeViewImage(
                { url: abs },
                { input: ["image", "text"], name: "Claude" },
            );
            expect(result.output[0].type).toBe("image");
            expect((result.output[0] as any).url).toBe(abs);
            expect((result.output[0] as any).mimeType).toBe("image/png");

            // 正斜杠形式（Windows 上 D:/... 亦常见）
            const result2 = await executeViewImage(
                { url: abs.split("\\").join("/") },
                { input: ["image", "text"], name: "Claude" },
            );
            expect(result2.output[0].type).toBe("image");
            expect((result2.output[0] as any).mimeType).toBe("image/png");
        } finally {
            rmSync(outsideDir, { recursive: true, force: true });
        }
    });

    it("非多模态模型用绝对路径走识图 fallback", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const outsideDir = join(tmpdir(), `view-image-abs-fb-${randomUUID().slice(0, 8)}`);
        mkdirSync(outsideDir, { recursive: true });
        const abs = join(outsideDir, "abs.png");
        writeFileSync(abs, Buffer.from(pngBase64, "base64"));
        try {
            pickVisionModelMock.mockReturnValue(visionEntry);
            describeImageMock.mockResolvedValue("绝对路径图片的描述。");
            const result = await executeViewImage(
                { url: abs, prompt: "图里有什么？" },
                { input: ["text"], name: "GLM-5.2" },
            );
            expect(result.output[0].type).toBe("text");
            expect((result.output[0] as any).text).toBe("绝对路径图片的描述。");
            expect(describeImageMock).toHaveBeenCalledWith(
                "openrouter", "google/gemini-3-pro", pngBase64, "image/png", "图里有什么？", undefined,
            );
        } finally {
            rmSync(outsideDir, { recursive: true, force: true });
        }
    });

    it("绝对路径文件不存在返回错误文本", async () => {
        const result = await executeViewImage({ url: join(tmpdir(), "definitely-missing-xyz.png") });
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("找不到");
    });

    it("多模态模型正常读图", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-multi");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        const result = await executeViewImage(
            { url: "/assets/images/session/sid-multi/test.png" },
            { input: ["image", "text"], name: "Claude" },
        );
        expect(result.output[0].type).toBe("image");
        expect((result.output[0] as any).url).toBe("/assets/images/session/sid-multi/test.png");
        expect((result.details as any).unsupportedModel).toBeUndefined();
    });

    it("多模态主路径仅读前 12 字节文件头做魔数校验，不整读完整图片文件", async () => {
        const dir = join(tempRoot, "images", "session", "sid-header-only");
        mkdirSync(dir, { recursive: true });
        // 构造带合法 PNG 头的较大文件（64KB）
        const bigPng = Buffer.alloc(64 * 1024, 0);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bigPng, 0);
        writeFileSync(join(dir, "big.png"), bigPng);

        fsSpies.readSync.mockClear();
        fsSpies.readFileSync.mockClear();
        fsSpies.readFile.mockClear();

        const result = await executeViewImage(
            { url: "/assets/images/session/sid-header-only/big.png" },
            { input: ["image", "text"], name: "Claude" },
        );

        expect(result.output[0].type).toBe("image");
        expect(fsSpies.readSync).toHaveBeenCalledTimes(1);
        // readSync(fd, buf, 0, 12, 0)：仅读 12 字节文件头
        expect(fsSpies.readSync.mock.calls[0][2]).toBe(0);
        expect(fsSpies.readSync.mock.calls[0][3]).toBe(12);
        expect(fsSpies.readSync.mock.calls[0][4]).toBe(0);
        // 多模态主路径不触发整文件同步或异步读盘
        expect(fsSpies.readFile).not.toHaveBeenCalled();
        expect(fsSpies.readFileSync).not.toHaveBeenCalled();
    });

    it("非多模态 fallback 路径先读头校验，再通过 async readFile 整读并正常识图", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-async-fb");
        mkdirSync(dir, { recursive: true });
        const filePath = join(dir, "test.png");
        writeFileSync(filePath, Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        describeImageMock.mockResolvedValue("异步整读识图成功");
        fsSpies.readSync.mockClear();
        fsSpies.readFileSync.mockClear();
        fsSpies.readFile.mockClear();

        const result = await executeViewImage(
            { url: "/assets/images/session/sid-async-fb/test.png", prompt: "描述细节" },
            { input: ["text"], name: "GLM-5.2" },
        );

        expect(result.output[0]).toEqual({ type: "text", text: "异步整读识图成功" });
        expect(fsSpies.readSync).toHaveBeenCalledTimes(1);
        expect(fsSpies.readFile).toHaveBeenCalledTimes(1);
        expect(fsSpies.readFile).toHaveBeenCalledWith(filePath);
        expect(fsSpies.readFileSync).not.toHaveBeenCalled();
        expect(describeImageMock).toHaveBeenCalledWith(
            "openrouter", "google/gemini-3-pro", pngBase64, "image/png", "描述细节", undefined,
        );
    });

    it("多模态路径附带 read 式 info 备注：历史剥离后留痕 + 并行调用提示（防空结果误判重调循环）", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-note");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        const result = await executeViewImage(
            { url: "/assets/images/session/sid-note/test.png" },
            { input: ["image", "text"], name: "Claude" },
        );
        expect(result.output[0].type).toBe("image");
        // diagnostics 经 appendToolResult 渲染成 <harness> 文本落库：历史轮剥掉
        // image 块后这行字还在，模型不再把空结果误判成「工具没返回」
        expect(result.diagnostics).toHaveLength(1);
        const diag = result.diagnostics![0];
        expect(diag.severity).toBe("info");
        expect(diag.code).toBe("image");
        expect(diag.message).toContain("image/png");
        expect(diag.message).toContain("/assets/images/session/sid-note/test.png");
        // 策略提示：一条消息内并行调用可同屏多图（拆掉 seedcode-29227 式循环）
        expect(diag.message).toContain("one message");
    });

    it("非多模态识图 fallback 不带 diagnostics（文本结果本身可留痕）", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-fb-note");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        describeImageMock.mockResolvedValue("这是一只猫的图片。");
        const result = await executeViewImage(
            { url: "/assets/images/session/sid-fb-note/test.png" },
            { input: ["text"], name: "GLM-5.2" },
        );
        expect(result.output[0].type).toBe("text");
        expect(result.diagnostics).toBeUndefined();
    });

    it("非多模态模型且未配置识图模型时返回警告", async () => {
        // pickVisionModel 默认返回 undefined（未配置）
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-glm");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        const result = await executeViewImage(
            { url: "/assets/images/session/sid-glm/test.png" },
            { input: ["text"], name: "GLM-5.2" },
        );
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toContain("GLM-5.2");
        expect((result.output[0] as any).text).toContain("不支持图片输入");
        expect((result.output[0] as any).text).toContain("未配置识图模型");
        expect((result.details as any).unsupportedModel).toBe(true);
        expect((result.details as any).noVisionModel).toBe(true);
        expect(describeImageMock).not.toHaveBeenCalled();
    });

    it("非多模态模型直接请求识图模型返回描述", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-fallback");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        describeImageMock.mockResolvedValue("这是一只猫的图片。");
        const result = await executeViewImage(
            { url: "/assets/images/session/sid-fallback/test.png", prompt: "图里有什么？" },
            { input: ["text"], name: "GLM-5.2" },
        );
        expect(result.output[0].type).toBe("text");
        expect((result.output[0] as any).text).toBe("这是一只猫的图片。");
        expect(result.details).toMatchObject({ visionFallback: true, visionModel: "google/gemini-3-pro" });
        // describeImage 收到正确的 provider/model/base64/mimeType/prompt/signal
        expect(describeImageMock).toHaveBeenCalledWith("openrouter", "google/gemini-3-pro", pngBase64, "image/png", "图里有什么？", undefined);
    });

    it("识图 fallback 前过压缩层：压缩结果（含 mimeType 转换）发给识图模型", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-vision-compress");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        describeImageMock.mockResolvedValue("描述结果");
        vi.mocked(compressForUpstream).mockImplementationOnce(async () => ({
            data: "compressed-jpeg",
            mimeType: "image/jpeg",
        }));

        await executeViewImage(
            { url: "/assets/images/session/sid-vision-compress/test.png", prompt: "图里有什么？" },
            { input: ["text"], name: "GLM-5.2" },
        );

        expect(compressForUpstream).toHaveBeenCalledWith({
            data: Buffer.from(pngBase64, "base64"),
            mimeType: "image/png",
        });
        // describeImage 收到压缩后的 base64/mimeType，不是磁盘原图
        expect(describeImageMock).toHaveBeenCalledWith("openrouter", "google/gemini-3-pro", "compressed-jpeg", "image/jpeg", "图里有什么？", undefined);
        // 磁盘原件不动
        const onDisk = readFileSync(join(dir, "test.png"));
        expect(onDisk.toString("base64")).toBe(pngBase64);
    });

    it("识图不传 prompt 时用默认描述", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-default-prompt");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        describeImageMock.mockResolvedValue("描述结果");
        await executeViewImage(
            { url: "/assets/images/session/sid-default-prompt/test.png" },
            { input: ["text"], name: "GLM-5.2" },
        );
        expect(describeImageMock).toHaveBeenCalledWith("openrouter", "google/gemini-3-pro", pngBase64, "image/png", "请详细描述这张图片的内容。", undefined);
    });

    it("识图失败后指数退避重试（1s/2s），第 3 次成功", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-retry");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            describeImageMock
                .mockRejectedValueOnce(new Error("502 Bad Gateway"))
                .mockRejectedValueOnce(new Error("503 Service Unavailable"))
                .mockResolvedValue("第三次成功的识图描述。");
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-retry/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            expect(describeImageMock).toHaveBeenCalledTimes(1); // 第 1 次立即失败，进入 1s 退避
            await vi.advanceTimersByTimeAsync(1500); // 越过 1s 退避
            expect(describeImageMock).toHaveBeenCalledTimes(2); // 第 2 次失败，进入 2s 退避
            await vi.advanceTimersByTimeAsync(2500); // 越过 2s 退避
            expect(describeImageMock).toHaveBeenCalledTimes(3); // 第 3 次成功
            const result = await promise;
            expect(result.output[0]).toMatchObject({ type: "text", text: "第三次成功的识图描述。" });
            expect(result.details).toMatchObject({ visionFallback: true, attempts: 3 });
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图重试感知中止信号：请求失败后已中止则立即退出，不再退避重试", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-abort-req");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        const controller = new AbortController();
        vi.useFakeTimers();
        try {
            // 首次请求失败的同时用户点中止：后续不得再退避/重试
            describeImageMock.mockImplementation(async () => {
                controller.abort();
                throw new Error("502 Bad Gateway");
            });
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-abort-req/test.png" },
                { input: ["text"], name: "GLM-5.2" },
                controller.signal,
            );
            // 中止的 reject 经 listener 同步发出、沿 await 链微任务传播：预挂 no-op
            // handler，避免 promise 在 abort 与下方 rejects 断言之间的宏任务检查点
            // 被记为 unhandledRejection
            promise.catch(() => {});
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            // 不推进 1s/2s/4s 退避就应 settle（修复前会睡满退避并重试满 4 次）
            await expect(promise).rejects.toThrow();
            expect(describeImageMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图重试感知中止信号：退避 sleep 期间中止则立即打断，不再发起下一次", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-abort-sleep");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        const controller = new AbortController();
        vi.useFakeTimers();
        try {
            describeImageMock.mockRejectedValueOnce(new Error("502 Bad Gateway"));
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-abort-sleep/test.png" },
                { input: ["text"], name: "GLM-5.2" },
                controller.signal,
            );
            // 同上：预挂 no-op handler 防 abort 后的 unhandledRejection 窗口
            promise.catch(() => {});
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            expect(describeImageMock).toHaveBeenCalledTimes(1); // 首次失败，进入 1s 退避
            controller.abort(); // 退避等待中用户点中止
            await vi.advanceTimersByTimeAsync(0);
            // 不推进 1s 退避就应 settle，且不发起第 2 次请求（修复前会睡满 1s+2s+4s）
            await expect(promise).rejects.toThrow();
            expect(describeImageMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图持续抛异常时退避重试 4 次后降级到警告", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-err");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            describeImageMock.mockRejectedValue(new Error("500 Internal Server Error"));
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-err/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(10_000); // 跑完 1s/2s/4s 全部退避
            const result = await promise;
            expect(describeImageMock).toHaveBeenCalledTimes(4);
            const text = (result.output[0] as any).text;
            expect(result.output[0].type).toBe("text");
            expect(text).toContain("不支持图片输入");
            expect(text).toContain("识图模型调用失败");
            expect(text).toContain("已重试 4 次");
            expect((result.details as any).unsupportedModel).toBe(true);
            expect((result.details as any).fallbackError).toBeDefined();
            expect((result.details as any).attempts).toBe(4);
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图遇到明确 4xx（非 429/408）不可恢复客户端错误时直接早退，不再盲目退避重试", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-4xx");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            describeImageMock.mockRejectedValue(new Error("401 Unauthorized: invalid api key"));
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-4xx/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            // 不推进任何退避时间即可立即返回，且只调用 1 次
            const result = await promise;
            expect(describeImageMock).toHaveBeenCalledTimes(1);
            expect(result.details).toMatchObject({ unsupportedModel: true, attempts: 1 });
            expect((result.output[0] as any).text).toContain("401 Unauthorized");
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图遇到 429 限流 / 408 超时仍按指数退避重试", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-429-408");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            describeImageMock
                .mockRejectedValueOnce(new Error("429 Too Many Requests"))
                .mockRejectedValueOnce(Object.assign(new Error("Request Timeout"), { status: 408 }))
                .mockResolvedValue("429/408 恢复后的描述");
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-429-408/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            expect(describeImageMock).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1500);
            expect(describeImageMock).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(2500);
            const result = await promise;
            expect(describeImageMock).toHaveBeenCalledTimes(3);
            expect(result.output[0]).toMatchObject({ type: "text", text: "429/408 恢复后的描述" });
            expect(result.details).toMatchObject({ visionFallback: true, attempts: 3 });
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图遇到 :443 端口与 5xx 伴随 4xx 数字（412 bytes 等）不得误判为 4xx，继续指数退避重试", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-no-false-4xx");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            describeImageMock
                .mockRejectedValueOnce(new Error("connect ECONNREFUSED 127.0.0.1:443"))
                .mockRejectedValueOnce(new Error("HTTP 503 Service Unavailable: connect ETIMEDOUT 10.0.0.1:443"))
                .mockRejectedValueOnce(new Error("502 Bad Gateway (412 bytes)"))
                .mockResolvedValue("瞬时网络与 5xx 故障恢复后的描述");
            const promise = executeViewImage(
                { url: "/assets/images/session/sid-no-false-4xx/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(0);
            expect(describeImageMock).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1500);
            expect(describeImageMock).toHaveBeenCalledTimes(2);
            await vi.advanceTimersByTimeAsync(2500);
            expect(describeImageMock).toHaveBeenCalledTimes(3);
            await vi.advanceTimersByTimeAsync(4500);
            const result = await promise;
            expect(describeImageMock).toHaveBeenCalledTimes(4);
            expect(result.output[0]).toMatchObject({ type: "text", text: "瞬时网络与 5xx 故障恢复后的描述" });
            expect(result.details).toMatchObject({ visionFallback: true, attempts: 4 });
        } finally {
            vi.useRealTimers();
        }
    });

    it("识图遇到非标准 4xx 状态码（如 status=443）不误判为不可重试客户端错误，而明确 HTTP 语境标准 4xx 仍早退", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/wcAAwAB/pv44gAAAABJRU5ErkJggg==";
        const dir = join(tempRoot, "images", "session", "sid-rfc-4xx");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "test.png"), Buffer.from(pngBase64, "base64"));

        pickVisionModelMock.mockReturnValue(visionEntry);
        vi.useFakeTimers();
        try {
            // 非标准码 443 → 继续重试
            describeImageMock
                .mockRejectedValueOnce(Object.assign(new Error("non-standard"), { status: 443 }))
                .mockResolvedValueOnce("443 重试后成功");
            const p1 = executeViewImage(
                { url: "/assets/images/session/sid-rfc-4xx/test.png" },
                { input: ["text"], name: "GLM-5.2" },
            );
            await flushUntil(() => describeImageMock.mock.calls.length >= 1);
            await vi.advanceTimersByTimeAsync(1500);
            const r1 = await p1;
            expect(describeImageMock).toHaveBeenCalledTimes(2);
            expect(r1.output[0]).toMatchObject({ type: "text", text: "443 重试后成功" });

            // 明确 HTTP 语境标准 4xx（HTTP/1.1 403 / status: 400 / (HTTP 401)）仍直接早退
            for (const msg of ["HTTP/1.1 403 Forbidden", "Request failed with status: 400", "Upstream error (HTTP 401)"]) {
                describeImageMock.mockReset().mockRejectedValue(new Error(msg));
                const p = executeViewImage(
                    { url: "/assets/images/session/sid-rfc-4xx/test.png" },
                    { input: ["text"], name: "GLM-5.2" },
                );
                await flushUntil(() => describeImageMock.mock.calls.length >= 1);
                await vi.advanceTimersByTimeAsync(0);
                const r = await p;
                expect(describeImageMock).toHaveBeenCalledTimes(1);
                expect(r.details).toMatchObject({ unsupportedModel: true, attempts: 1 });
            }
        } finally {
            vi.useRealTimers();
        }
    });
});
