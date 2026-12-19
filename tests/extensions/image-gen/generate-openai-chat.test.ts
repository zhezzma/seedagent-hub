import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import * as contextBuilderModule from "@/extensions/image-gen/context-builder.js";
import { generateOpenaiChat } from "@/extensions/image-gen/generate-openai-chat.js";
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
    return fs.mkdtempSync(path.join(os.tmpdir(), "openai-chat-test-"));
});

const resolveAsset = (url: string): string | undefined => {
    if (!url.startsWith("/assets/")) return undefined;
    return join(tempRoot, url.slice("/assets/".length));
};

const readImageSpy = vi.fn(async (url: string) => {
    const p = resolveAsset(url);
    if (!p) return undefined;
    try {
        return (await readFile(p)).toString("base64");
    } catch {
        return undefined;
    }
});

const statImage = async (url: string) => {
    const p = resolveAsset(url);
    if (!p) return undefined;
    try {
        const s = await stat(p);
        return { size: s.size, absPath: p };
    } catch {
        return undefined;
    }
};

describe("generateOpenaiChat", () => {
    // 隔离本机 application.json 的 image-gen 配置，保证默认值断言确定性
    beforeEach(() => {
        readImageSpy.mockClear();
        initImageGenTestContext({
            dataRoot: tempRoot,
            config: {},
            media: {
                statImageAsync: statImage,
                readImageToBase64Async: readImageSpy,
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        const imagesDir = join(tempRoot, "images");
        if (existsSync(imagesDir)) rmSync(imagesDir, { recursive: true, force: true });
    });

    it("使用最后一条 user 文本作为 prompt，并把最后一条带图 user 消息中的所有图片发到 /images/edits", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000000,
                data: [
                    {
                        b64_json: outputBase64,
                        revised_prompt: "把它改成蓝色",
                    },
                ],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch = [
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: [
                                { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
                                { type: "image", data: "d29ybGQ=", mimeType: "image/jpeg" },
                            ],
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "assistant",
                            content: "收到图片了。",
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: "把它改成蓝色",
                        },
                    },
                ];

        vi.spyOn(contextBuilderModule, "mergePromptIntoTrailingImageMessage").mockReturnValue([
            {
                role: "user",
                content: [
                    { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
                    { type: "image_url", image_url: { url: "data:image/jpeg;base64,d29ybGQ=" } },
                ],
            },
            {
                role: "assistant",
                content: "收到图片了。",
            },
            {
                role: "user",
                content: "把它改成蓝色",
            },
        ] as any);

        const images = await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "把它改成蓝色",
            "gpt-image-1",
            branch,
            { contextTurns: 2 },
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");
        expect(init.method).toBe("POST");
        expect(init.headers).toEqual({
            Authorization: "Bearer test-key",
        });

        const body = init.body as FormData;
        expect(body).toBeInstanceOf(FormData);
        expect(body.get("prompt")).toBe("把它改成蓝色");
        // 默认 b64_json 时 edits 不携带 response_format，保官方 gpt-image-1 兼容
        expect(body.get("response_format")).toBeNull();
        expect(body.get("model")).toBe("gpt-image-1");
        expect(body.get("n")).toBe("1");
        // 未传 quality 时兜底 high；未传 aspectRatio 时不带 size
        expect(body.get("quality")).toBe("high");
        expect(body.get("size")).toBeNull();

        // 多图字段名为官方的 image[]（openai-node SDK 对数组字段加 [] 后缀）
        const inputImages = body.getAll("image[]") as File[];
        expect(inputImages).toHaveLength(2);
        expect(inputImages.map((file) => file.name)).toEqual(["image-1.png", "image-2.jpg"]);
        expect(inputImages.map((file) => file.type)).toEqual(["image/png", "image/jpeg"]);
        expect(Buffer.from(await inputImages[0].arrayBuffer()).toString("base64")).toBe("aGVsbG8=");
        expect(Buffer.from(await inputImages[1].arrayBuffer()).toString("base64")).toBe("d29ybGQ=");

        expect(images).toEqual([
            {
                data: outputBase64,
                mimeType: "image/png",
            },
        ]);
    });

    it("当 inputImages 为空时回退到 /images/generations", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000001,
                data: [
                    {
                        b64_json: outputBase64,
                        revised_prompt: "画一只蓝色的小猫",
                    },
                ],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch = [
                    {
                        type: "message",
                        message: {
                            role: "assistant",
                            content: "上一轮结束。",
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: "画一只蓝色的小猫",
                        },
                    },
                ];

        const images = await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "画一只蓝色的小猫",
            "gpt-image-1",
            branch,
            { contextTurns: 2 },
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/generations");
        expect(init.method).toBe("POST");
        expect(init.headers).toEqual({
            Authorization: "Bearer test-key",
            "Content-Type": "application/json",
        });
        expect(JSON.parse(String(init.body))).toEqual({
            model: "gpt-image-1",
            prompt: "画一只蓝色的小猫",
            n: 1,
            // 未传 quality 时兜底扩展配置 defaultQuality，未配置时缺省 high；未传 aspectRatio 时不带 size；
            // 缺省 b64_json 不发送 response_format（官方 GPT image 模型不支持该 legacy 参数）
            quality: "high",
        });

        expect(images).toEqual([
            {
                data: outputBase64,
                mimeType: "image/png",
            },
        ]);
    });

    it("从 mergePromptIntoTrailingImageMessage 的结果中取得最后一条用户消息文本和最后图片", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000002,
                data: [
                    {
                        b64_json: outputBase64,
                        revised_prompt: "merged 结果里的 prompt",
                    },
                ],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        vi.spyOn(contextBuilderModule, "buildContextMessages").mockResolvedValue([
            {
                role: "user",
                content: "别废话画",
            },
            {
                role: "assistant",
                content: "上一张还是废了，重画。",
            },
        ] as any);

        const mergeSpy = vi.spyOn(contextBuilderModule, "mergePromptIntoTrailingImageMessage").mockReturnValue([
            {
                role: "assistant",
                content: "上一张还是废了，重画。",
            },
            {
                role: "user",
                content: [
                    { type: "text", text: "merged 结果里的 prompt" },
                    { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
                ],
            },
        ] as any);

        const branch = [];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "真正的详细工具 prompt",
            "gpt-image-1",
            branch,
            { contextTurns: 2 },
        );

        expect(mergeSpy).toHaveBeenCalledWith(
            [
                {
                    role: "user",
                    content: "别废话画",
                },
                {
                    role: "assistant",
                    content: "上一张还是废了，重画。",
                },
            ],
            "真正的详细工具 prompt",
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");

        const body = init.body as FormData;
        expect(body.get("prompt")).toBe("merged 结果里的 prompt");
        const inputImages = body.getAll("image") as File[];
        expect(inputImages).toHaveLength(1);
        expect(Buffer.from(await inputImages[0].arrayBuffer()).toString("base64")).toBe("aGVsbG8=");
    });

    it("在处理后的上下文里有多条带图 user 消息时，prompt 取最后文本，图片只取最后一条带图 user 消息中的全部图片", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000002,
                data: [
                    {
                        b64_json: outputBase64,
                        revised_prompt: "把最新那张图改成蓝色",
                    },
                ],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch = [
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: [
                                { type: "image", data: "b2xkMQ==", mimeType: "image/png" },
                            ],
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "assistant",
                            content: "第一张图。",
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: [
                                { type: "image", data: "bmV3MQ==", mimeType: "image/png" },
                                { type: "image", data: "bmV3Mg==", mimeType: "image/webp" },
                            ],
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "assistant",
                            content: "第二张图。",
                        },
                    },
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: "把最新那张图改成蓝色",
                        },
                    },
                ];

        vi.spyOn(contextBuilderModule, "mergePromptIntoTrailingImageMessage").mockReturnValue([
            {
                role: "user",
                content: [
                    { type: "image_url", image_url: { url: "data:image/png;base64,b2xkMQ==" } },
                ],
            },
            {
                role: "assistant",
                content: "第一张图。",
            },
            {
                role: "user",
                content: [
                    { type: "image_url", image_url: { url: "data:image/png;base64,bmV3MQ==" } },
                    { type: "image_url", image_url: { url: "data:image/webp;base64,bmV3Mg==" } },
                ],
            },
            {
                role: "assistant",
                content: "第二张图。",
            },
            {
                role: "user",
                content: "把最新那张图改成蓝色",
            },
        ] as any);

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "忽略这个入参 prompt",
            "gpt-image-1",
            branch,
            { contextTurns: 3 },
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");

        const body = init.body as FormData;
        // 多图字段名为官方的 image[]
        const inputImages = body.getAll("image[]") as File[];
        expect(inputImages).toHaveLength(2);
        expect(inputImages.map((file) => file.name)).toEqual(["image-1.png", "image-2.webp"]);
        expect(Buffer.from(await inputImages[0].arrayBuffer()).toString("base64")).toBe("bmV3MQ==");
        expect(Buffer.from(await inputImages[1].arrayBuffer()).toString("base64")).toBe("bmV3Mg==");
    });

    it("显式 inputImages 追加为尾部图片消息并与 prompt 合并后走 /images/edits（空 session 上下文）", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000003,
                data: [{ b64_json: outputBase64 }],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch = [];

        const images = await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "把这张图变成油画风格",
            "gpt-image-1",
            branch,
            { contextTurns: 1 },
            undefined,
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");

        const body = init.body as FormData;
        // prompt 取 merge 后尾消息里的文本（与显式图片同一条消息）
        expect(body.get("prompt")).toBe("把这张图变成油画风格");
        const inputImages = body.getAll("image") as File[];
        expect(inputImages).toHaveLength(1);
        expect(inputImages[0].name).toBe("image-1.png");
        expect(inputImages[0].type).toBe("image/png");
        expect(Buffer.from(await inputImages[0].arrayBuffer()).toString("base64")).toBe("aGVsbG8=");

        expect(images).toEqual([{ data: outputBase64, mimeType: "image/png" }]);
    });

    it("显式 inputImages 优先于 session 上下文里的图片（取最后一条带图 user 消息）", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000004,
                data: [{ b64_json: outputBase64 }],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        // session 里有上传图；触发消息为纯文本（会被 buildContextMessages 剥掉）
        const branch = [
                    {
                        type: "message",
                        message: {
                            role: "user",
                            content: [
                                { type: "image", data: "c2Vzc2lvbg==", mimeType: "image/png" },
                                { type: "text", text: "上次上传的图" },
                            ],
                        },
                    },
                    {
                        type: "message",
                        message: { role: "assistant", content: "收到。" },
                    },
                    {
                        type: "message",
                        message: { role: "user", content: "用我指定的那张图改成蓝色" },
                    },
                ];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "改成蓝色",
            "gpt-image-1",
            branch,
            { contextTurns: 2 },
            undefined,
            [{ data: "ZXhwbGljaXQ=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");

        const body = init.body as FormData;
        expect(body.get("prompt")).toBe("改成蓝色");
        const inputImages = body.getAll("image") as File[];
        // 只发显式图片，不带 session 上传图
        expect(inputImages).toHaveLength(1);
        expect(Buffer.from(await inputImages[0].arrayBuffer()).toString("base64")).toBe("ZXhwbGljaXQ=");
    });

    it("options.quality 与 options.aspectRatio 映射为上游 quality/size 并透传给 /images/edits", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000005,
                data: [{ b64_json: outputBase64 }],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "改成蓝色",
            "gpt-image-1",
            branch,
            { quality: "high", aspectRatio: "16:9", contextTurns: 1 },
            undefined,
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");

        const body = init.body as FormData;
        expect(body.get("quality")).toBe("high");
        // sizeFormat 缺省 official：16:9 → 官方横向档 1536x1024
        expect(body.get("size")).toBe("1536x1024");
    });

    it("options.quality 与 options.aspectRatio 映射为上游 quality/size 并透传给 /images/generations", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000006,
                data: [{ b64_json: outputBase64 }],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "画一只蓝色的小猫",
            "gpt-image-1",
            branch,
            { quality: "low", aspectRatio: "2:3", contextTurns: 1 },
            undefined,
            [],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/generations");

        expect(JSON.parse(String(init.body))).toEqual({
            model: "gpt-image-1",
            prompt: "画一只蓝色的小猫",
            n: 1,
            quality: "low",
            // sizeFormat 缺省 official：2:3 → 官方纵向档 1024x1536；缺省 b64_json 不发送 response_format
            size: "1024x1536",
        });
    });

    it("options.sizeFormat=ratio 时 aspectRatio 原样透传为上游 size（适配只认比例语法的中转站）", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValueOnce(
            new Response(JSON.stringify({
                created: 1710000007,
                data: [{ b64_json: outputBase64 }],
            }), { status: 200, headers: { "content-type": "application/json" } }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];

        await generateOpenaiChat(
            { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
            "画一只蓝色的小猫",
            "gpt-image-2.5",
            branch,
            { quality: "high", aspectRatio: "16:9", contextTurns: 1, sizeFormat: "ratio" },
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://relay.example/v1/images/generations");
        const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        expect(body.size).toBe("16:9");
    });

    it("options.responseFormat=url 时 generations 请求发 response_format=url，并把返回的图片 URL 下载为 base64", async () => {
        const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({
                created: 1710000008,
                data: [{ url: "https://cdn.example/gen.png?sig=x" }],
            }), { status: 200, headers: { "content-type": "application/json" } }))
            .mockResolvedValueOnce(new Response(Buffer.from(pngBase64, "base64"), {
                status: 200,
                headers: { "content-type": "image/png" },
            }));
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];

        const images = await generateOpenaiChat(
            { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
            "画一只蓝色的小猫",
            "gpt-image-2.5",
            branch,
            { contextTurns: 1, responseFormat: "url" },
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toMatchObject({ response_format: "url" });
        expect(mockFetch.mock.calls[1][0]).toBe("https://cdn.example/gen.png?sig=x");
        expect(images).toEqual([{ data: pngBase64, mimeType: "image/png" }]);
    });

    it("responseFormat=url 且有输入图时，/images/edits 的 FormData 显式带 response_format=url（仅 URL 出图中转站的图生图格式）", async () => {
        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000009,
                data: [{ b64_json: outputBase64 }],
            }), { status: 200, headers: { "content-type": "application/json" } }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];
        const controller = new AbortController();

        await generateOpenaiChat(
            { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
            "把这张图变成油画风格",
            "gpt-image-2.5",
            branch,
            { contextTurns: 1, responseFormat: "url" },
            controller.signal,
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://relay.example/v1/images/edits");
        const body = init.body as FormData;
        // responseFormat=url 时 edits 显式携带 response_format=url（中转站实测要求 URL 出图）
        expect(body.get("response_format")).toBe("url");
        // AbortSignal 与超时信号合流透传到 edits 请求：外部中止立即传导
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.signal?.aborted).toBe(false);
        controller.abort();
        expect(init.signal?.aborted).toBe(true);
    });

    it("官方生成参数与 n 透传：edits 分支带 input_fidelity，generations 分支不带；显式 size 优先于 aspectRatio", async () => {
        const outputBase64 = "iVBORw0KGgoAAAABUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        // mockImplementation：两次调用各自返回新 Response（同一 Response 的 body 只能消费一次）
        const mockFetch = vi.fn().mockImplementation(async () =>
            new Response(JSON.stringify({ created: 1710000030, data: [{ b64_json: outputBase64 }] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const commonOptions = {
            contextTurns: 1,
            n: 3,
            quality: "xhigh",
            aspectRatio: "16:9",
            size: "1536x864",
            background: "transparent",
            complexity: "low",
            moderation: "low",
            inputFidelity: "high",
            outputFormat: "webp",
            outputCompression: 75,
        };

        // edits 分支（有输入图）：官方参数全量透传，含 input_fidelity
        await generateOpenaiChat(
            { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
            "把这张图做成透明背景",
            "gpt-image-2.5",
            [],
            commonOptions,
            undefined,
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        // generations 分支（无输入图）：n 透传（不再硬编码 1），input_fidelity 不携带
        await generateOpenaiChat(
            { baseUrl: "https://relay.example/v1", apiKey: "test-key" },
            "画一只猫",
            "gpt-image-2.5",
            [],
            commonOptions,
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);

        expect(mockFetch.mock.calls[0][0]).toBe("https://relay.example/v1/images/edits");
        const editsBody = mockFetch.mock.calls[0][1].body as FormData;
        expect(editsBody.get("n")).toBe("3");
        expect(editsBody.get("quality")).toBe("xhigh");
        expect(editsBody.get("size")).toBe("1536x864");
        expect(editsBody.get("background")).toBe("transparent");
        expect(editsBody.get("complexity")).toBe("low");
        expect(editsBody.get("moderation")).toBe("low");
        expect(editsBody.get("input_fidelity")).toBe("high");
        expect(editsBody.get("output_format")).toBe("webp");
        expect(editsBody.get("output_compression")).toBe("75");

        expect(mockFetch.mock.calls[1][0]).toBe("https://relay.example/v1/images/generations");
        const genBody = JSON.parse(String(mockFetch.mock.calls[1][1].body));
        expect(genBody).toMatchObject({
            n: 3,
            quality: "xhigh",
            size: "1536x864",
            background: "transparent",
            complexity: "low",
            moderation: "low",
            output_format: "webp",
            output_compression: 75,
        });
        // 官方 generations 无 input_fidelity 参数；缺省 b64_json 不发送 response_format
        expect("input_fidelity" in genBody).toBe(false);
        expect("response_format" in genBody).toBe(false);
    });

    it("未传 quality 时使用扩展配置的 defaultQuality", async () => {
        initImageGenTestContext({
            dataRoot: tempRoot,
            config: { defaultQuality: "medium" },
            media: { statImageAsync: statImage, readImageToBase64Async: readImageSpy },
        });

        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000007,
                data: [{ b64_json: outputBase64 }],
            }), {
                status: 200,
                headers: { "content-type": "application/json" },
            }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch: unknown[] = [];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "画一只蓝色的小猫",
            "gpt-image-1",
            branch,
            { contextTurns: 1 },
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(JSON.parse(String(init.body))).toMatchObject({ quality: "medium" });
    });

    it("显式传 inputImages 时不对历史图片读盘或压缩，也不二次压缩 inputImages", async () => {
        vi.mocked(compressForUpstream).mockClear();
        const readSpy = readImageSpy;

        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000040,
                data: [{ b64_json: outputBase64 }],
            }), { status: 200, headers: { "content-type": "application/json" } }),
        );
        vi.stubGlobal("fetch", mockFetch);

        const branch = [
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "text", text: "历史上传图" },
                        { type: "image", data: "c2Vzc2lvbg==", mimeType: "image/png" },
                        { type: "image", url: "/assets/images/session/sid-1/old.png", mimeType: "image/png" },
                    ],
                }],
            },
            {
                kind: "pi.assistant",
                model: [{ role: "assistant", content: "收到" }],
            },
            {
                kind: "pi.user",
                model: [{ role: "user", content: "触发消息" }],
            },
        ];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "把显式图改成水彩风",
            "gpt-image-1",
            branch,
            { contextTurns: 2 },
            undefined,
            [{ data: "ZXhwbGljaXQ=", mimeType: "image/png" }],
        );

        // 零历史读盘、零压缩（既不压历史图也不二次压 inputImages）
        expect(readSpy).not.toHaveBeenCalled();
        expect(compressForUpstream).not.toHaveBeenCalled();

        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://chatgpt2api.example/v1/images/edits");
        const body = init.body as FormData;
        expect(body.get("prompt")).toBe("把显式图改成水彩风");
        const sent = body.getAll("image") as File[];
        expect(sent).toHaveLength(1);
        expect(Buffer.from(await sent[0].arrayBuffer()).toString("base64")).toBe("ZXhwbGljaXQ=");
    });

    it("未传 inputImages 且多轮带图时，仅压缩最后一条带图 user 消息里的图片", async () => {
        vi.mocked(compressForUpstream).mockClear();

        const outputBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";
        const mockFetch = vi.fn().mockResolvedValue(
            new Response(JSON.stringify({
                created: 1710000041,
                data: [{ b64_json: outputBase64 }],
            }), { status: 200, headers: { "content-type": "application/json" } }),
        );
        vi.stubGlobal("fetch", mockFetch);

        // 硬切后上下文图只剩 url 形态：三个历史图落临时盘，文件内容即旧 base64 断言值
        const historyDir = join(tempRoot, "images", "session", "sid-openai");
        mkdirSync(historyDir, { recursive: true });
        writeFileSync(join(historyDir, "old.png"), Buffer.from("b2xkMQ==", "base64"));
        writeFileSync(join(historyDir, "new1.png"), Buffer.from("bmV3MQ==", "base64"));
        writeFileSync(join(historyDir, "new2.jpg"), Buffer.from("bmV3Mg==", "base64"));

        const branch = [
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [{ type: "image", url: "/assets/images/session/sid-openai/old.png", mimeType: "image/png" }],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "第一轮" }] },
            {
                kind: "pi.user",
                model: [{
                    role: "user",
                    content: [
                        { type: "image", url: "/assets/images/session/sid-openai/new1.png", mimeType: "image/png" },
                        { type: "image", url: "/assets/images/session/sid-openai/new2.jpg", mimeType: "image/jpeg" },
                    ],
                }],
            },
            { kind: "pi.assistant", model: [{ role: "assistant", content: "第二轮" }] },
            { kind: "pi.user", model: [{ role: "user", content: "编辑最新那组图" }] },
        ];

        await generateOpenaiChat(
            { baseUrl: "https://chatgpt2api.example/v1", apiKey: "test-key" },
            "编辑最新那组图",
            "gpt-image-1",
            branch,
            { contextTurns: 3 },
        );

        // 仅压缩最后一条带图 user 消息里的 2 张图，第一轮的 b2xkMQ== 不参与压缩
        expect(compressForUpstream).toHaveBeenCalledTimes(2);
        expect(compressForUpstream).toHaveBeenCalledWith({ data: "bmV3MQ==", mimeType: "image/png" });
        expect(compressForUpstream).toHaveBeenCalledWith({ data: "bmV3Mg==", mimeType: "image/jpeg" });
        expect(compressForUpstream).not.toHaveBeenCalledWith({ data: "b2xkMQ==", mimeType: "image/png" });
    });
});
