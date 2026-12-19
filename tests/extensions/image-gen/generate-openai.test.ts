import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateOpenai } from "@/extensions/image-gen/generate-openai.js";
import { initImageGenTestContext } from "./setup-ctx.js";

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aOQAAAAASUVORK5CYII=";

function jsonResponse(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

describe("generateOpenai", () => {
    // 隔离本机 application.json 的 image-gen 配置，保证 defaultQuality 断言确定性
    beforeEach(() => {
        initImageGenTestContext({ config: {} });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("默认（未配 responseFormat）不发送 response_format（官方 GPT image 模型不支持该 legacy 参数），直接提取 b64_json", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000000,
            data: [{ b64_json: PNG_BASE64, revised_prompt: "一只猫" }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        const images = await generateOpenai(
            { baseUrl: "https://gw.example/v1", apiKey: "k" },
            { prompt: "一只猫", n: 2 } as any,
            "google/imagen-4.0-fast-generate-001",
            {} as any,
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://gw.example/v1/images/generations");
        expect(JSON.parse(String(init.body))).toMatchObject({
            model: "google/imagen-4.0-fast-generate-001",
            prompt: "一只猫",
            n: 2,
        });
        // 缺省 b64_json 不携带 response_format（与 edits 同款语义，保官方 GPT image 兼容）；
        // 网关模型族也不发官方顶层 quality
        expect("response_format" in JSON.parse(String(init.body))).toBe(false);
        expect("quality" in JSON.parse(String(init.body))).toBe(false);
        // providerOptions 注入（google/imagen 前缀 → googleVertex 参数）钉住，防回归；
        // 网关模型族（imagen）宽高比走 googleVertex.aspectRatio 专用通道，顶层不发 size
        expect(JSON.parse(String(init.body)).providerOptions).toEqual({
            googleVertex: { aspectRatio: "1:1", safetyFilterLevel: "block_some" },
        });
        expect("size" in JSON.parse(String(init.body))).toBe(false);
        expect(images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    });

    it("文生图：bfl 模型（网关模型族）无论是否带 outputFormat 都不发顶层 size（防 providerOptions 真值误判泄漏）", async () => {
        const mockFetch = vi.fn().mockImplementation(async () => jsonResponse({
            created: 1710000017,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        // 不带 outputFormat/safetyTolerance：providerOptions 为 undefined，但 bfl 属网关模型族，仍不发 size
        await generateOpenai(
            { baseUrl: "https://gw.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9" } as any,
            "bfl/flux-pro-1.1",
            {} as any,
        );
        // 带 outputFormat：providerOptions 存在，同样不发 size
        await generateOpenai(
            { baseUrl: "https://gw.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9", outputFormat: "png" } as any,
            "bfl/flux-pro-1.1",
            {} as any,
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const bodyA = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        const bodyB = JSON.parse(String(mockFetch.mock.calls[1][1].body));
        expect("size" in bodyA).toBe(false);
        expect("size" in bodyB).toBe(false);
        // 两种调用线格式一致：是否带 size 不取决于无关参数
        expect(bodyA.providerOptions).toBeUndefined();
        expect(bodyB.providerOptions).toEqual({ blackForestLabs: { outputFormat: "png" } });
    });

    it("文生图（非网关模型族的 OpenAI 风格模型）：sizeFormat 缺省 official 时 aspectRatio 映射为官方 size（16:9 → 1536x1024）", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000015,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9" } as any,
            "gpt-image-2.5",
            {} as any,
        );

        const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        expect(body.size).toBe("1536x1024");
        // 非网关模型纯文生图：quality 仅显式提供时发送（未提供不发，走上游缺省 auto）
        expect("quality" in body).toBe(false);
    });

    it("文生图：官方生成参数显式提供时透传（background/complexity/moderation/output_format/压缩/帧参数），显式 size 优先于 aspectRatio 映射", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000018,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            {
                prompt: "x",
                aspectRatio: "16:9",
                size: "1536x864",
                quality: "xhigh",
                n: 10,
                background: "transparent",
                complexity: "high",
                moderation: "low",
                outputFormat: "webp",
                outputCompression: 80,
                frameCount: 8,
                frameDurationMs: 120,
            } as any,
            "gpt-image-2.5",
            {} as any,
        );

        const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        expect(body).toMatchObject({
            model: "gpt-image-2.5",
            n: 10,
            quality: "xhigh",
            size: "1536x864",
            background: "transparent",
            complexity: "high",
            moderation: "low",
            output_format: "webp",
            output_compression: 80,
            frame_count: 8,
            frame_duration_ms: 120,
        });
        expect("response_format" in body).toBe(false);
    });

    it("文生图：网关模型族（google/imagen）不发任何官方顶层参数（quality/background/output_format/moderation/压缩/size），宽高比仍走 googleVertex", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000019,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://gw.example/v1", apiKey: "k" },
            {
                prompt: "x",
                quality: "high",
                background: "transparent",
                outputFormat: "webp",
                moderation: "low",
                outputCompression: 80,
                size: "1536x864",
                aspectRatio: "16:9",
            } as any,
            "google/imagen-4.0-fast-generate-001",
            {} as any,
        );

        const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        for (const key of ["quality", "background", "output_format", "moderation", "output_compression", "size"]) {
            expect(key in body).toBe(false);
        }
        expect(body.providerOptions).toEqual({
            googleVertex: { aspectRatio: "16:9", safetyFilterLevel: "block_some" },
        });
    });

    it("文生图（无 providerOptions）：sizeFormat=ratio 时 aspectRatio 原样透传", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000016,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9" } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "b64_json",
            [],
            "ratio",
        );

        const body = JSON.parse(String(mockFetch.mock.calls[0][1].body));
        expect(body.size).toBe("16:9");
    });

    it("带输入图：官方生成参数与 input_fidelity 透传到 /images/edits 的 FormData（snake_case），显式 size 优先", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000020,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            {
                prompt: "把背景做成透明",
                aspectRatio: "16:9",
                size: "1536x864",
                inputFidelity: "high",
                background: "transparent",
                complexity: "medium",
                moderation: "low",
                outputFormat: "png",
                outputCompression: 90,
            } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "b64_json",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        const body = mockFetch.mock.calls[0][1].body as FormData;
        expect(mockFetch.mock.calls[0][0]).toBe("https://relay.example/v1/images/edits");
        expect(body.get("input_fidelity")).toBe("high");
        expect(body.get("background")).toBe("transparent");
        expect(body.get("complexity")).toBe("medium");
        expect(body.get("moderation")).toBe("low");
        expect(body.get("output_format")).toBe("png");
        expect(body.get("output_compression")).toBe("90");
        expect(body.get("size")).toBe("1536x864");
    });

    it("responseFormat=url 时请求 response_format=url，并把返回的图片 URL 下载为 base64", async () => {
        const mockFetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({
                created: 1710000001,
                data: [{ url: "https://cdn.example/img.png?expires=1&sig=a", revised_prompt: "海报" }],
            }))
            .mockResolvedValueOnce(new Response(Buffer.from(PNG_BASE64, "base64"), {
                status: 200,
                headers: { "content-type": "image/png" },
            }));
        vi.stubGlobal("fetch", mockFetch);

        const images = await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "海报", n: 1 } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const [genUrl, genInit] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(genUrl).toBe("https://relay.example/v1/images/generations");
        expect(JSON.parse(String(genInit.body))).toMatchObject({
            model: "gpt-image-2.5",
            response_format: "url",
        });
        // 第二次 fetch：下载响应里的图片 URL（含 query 签名，不能被截断）
        expect(mockFetch.mock.calls[1][0]).toBe("https://cdn.example/img.png?expires=1&sig=a");
        expect(images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    });

    it("b64_json 响应里混入 url 条目时也能下载提取（响应解析对 OpenAI 规范两个字段都支持）", async () => {
        const mockFetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({
                created: 1710000002,
                data: [
                    { b64_json: PNG_BASE64 },
                    { url: "https://cdn.example/second.jpg" },
                ],
            }))
            .mockResolvedValueOnce(new Response(Buffer.from(PNG_BASE64, "base64"), {
                status: 200,
                headers: { "content-type": "image/jpeg" },
            }));
        vi.stubGlobal("fetch", mockFetch);

        const images = await generateOpenai(
            { baseUrl: "https://gw.example/v1", apiKey: "k" },
            { prompt: "x", n: 2 } as any,
            "some-model",
            {} as any,
        );

        // 下载内容按魔数识别真实类型：content-type 谎报 image/jpeg，实际字节是 PNG → 以嗅探结果为准
        expect(images).toEqual([
            { data: PNG_BASE64, mimeType: "image/png" },
            { data: PNG_BASE64, mimeType: "image/png" },
        ]);
    });

    it("url 下载失败时抛出带状态码的错误", async () => {
        const mockFetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({ created: 1, data: [{ url: "https://cdn.example/x.png" }] }))
            .mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
        vi.stubGlobal("fetch", mockFetch);

        await expect(generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x" } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
        )).rejects.toThrow(/403/);
    });

    it("带输入图时走 /images/edits（multipart）：多图字段名 image[]（官方 SDK 语义），默认不带 response_format，quality 兜底 defaultQuality", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000010,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        const images = await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "把两只猫合成一张", n: 2 } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "b64_json",
            [
                { data: "aGVsbG8=", mimeType: "image/png" },
                { data: "d29ybGQ=", mimeType: "image/jpeg" },
            ],
        );

        expect(mockFetch).toHaveBeenCalledTimes(1);
        const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(url).toBe("https://relay.example/v1/images/edits");
        expect(init.method).toBe("POST");
        const body = init.body as FormData;
        expect(body.get("model")).toBe("gpt-image-2.5");
        expect(body.get("prompt")).toBe("把两只猫合成一张");
        expect(body.get("n")).toBe("2");
        // quality 未显式提供时兜底 defaultQuality（缺省 high）；size 未传不带；
        // response_format 默认不携带，保官方 gpt-image-1 edits 兼容
        expect(body.get("quality")).toBe("high");
        expect(body.get("size")).toBeNull();
        expect(body.get("response_format")).toBeNull();
        const files = body.getAll("image[]") as File[];
        expect(files.map((f) => f.name)).toEqual(["image-1.png", "image-2.jpg"]);
        // 单图时字段名退回官方的 image（无 [] 后缀）
        expect(body.getAll("image")).toEqual([]);
        expect(images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    });

    it("responseFormat=url 且带输入图：edits 的 FormData 显式带 response_format=url，url 响应下载转 base64", async () => {
        const mockFetch = vi.fn()
            .mockResolvedValueOnce(jsonResponse({
                created: 1710000011,
                data: [{ url: "https://cdn.example/edited.png?sig=z" }],
            }))
            .mockResolvedValueOnce(new Response(Buffer.from(PNG_BASE64, "base64"), {
                status: 200,
                headers: { "content-type": "image/png" },
            }));
        vi.stubGlobal("fetch", mockFetch);

        const images = await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "改成未来城市夜景", n: 1 } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        expect(mockFetch).toHaveBeenCalledTimes(2);
        const body = mockFetch.mock.calls[0][1].body as FormData;
        expect(body.get("response_format")).toBe("url");
        expect(mockFetch.mock.calls[1][0]).toBe("https://cdn.example/edited.png?sig=z");
        expect(images).toEqual([{ data: PNG_BASE64, mimeType: "image/png" }]);
    });

    it("edits 分支 AbortSignal 透传到 /images/edits 请求", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000013,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        const controller = new AbortController();
        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", n: 1 } as any,
            "gpt-image-2.5",
            {} as any,
            controller.signal,
            "url",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(init.signal).toBeInstanceOf(AbortSignal);
        expect(init.signal?.aborted).toBe(false);
        controller.abort();
        expect(init.signal?.aborted).toBe(true);
    });

    it("edits 分支上游非 2xx 时抛出带状态码的错误", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(
            new Response("server exploded", { status: 500 }),
        ));

        await expect(generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", n: 1 } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        )).rejects.toThrow(/图片编辑请求失败 \(500\)/);
    });

    it("edits 分支 sizeFormat=official（缺省）时 aspectRatio 映射为官方 size（16:9 → 1536x1024）", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000012,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9" } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        const body = mockFetch.mock.calls[0][1].body as FormData;
        expect(body.get("size")).toBe("1536x1024");
    });

    it("edits 分支 sizeFormat=ratio 时 aspectRatio 原样透传（适配只认比例语法的中转站）", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000012,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", aspectRatio: "16:9" } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "url",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
            "ratio",
        );

        const body = mockFetch.mock.calls[0][1].body as FormData;
        expect(body.get("size")).toBe("16:9");
    });

    it("单图字段名为官方的 image（无 [] 后缀）", async () => {
        const mockFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
            created: 1710000014,
            data: [{ b64_json: PNG_BASE64 }],
        }));
        vi.stubGlobal("fetch", mockFetch);

        await generateOpenai(
            { baseUrl: "https://relay.example/v1", apiKey: "k" },
            { prompt: "x", n: 1 } as any,
            "gpt-image-2.5",
            {} as any,
            undefined,
            "b64_json",
            [{ data: "aGVsbG8=", mimeType: "image/png" }],
        );

        const body = mockFetch.mock.calls[0][1].body as FormData;
        const files = body.getAll("image") as File[];
        expect(files.map((f) => f.name)).toEqual(["image-1.png"]);
        expect(body.getAll("image[]")).toEqual([]);
    });
});
