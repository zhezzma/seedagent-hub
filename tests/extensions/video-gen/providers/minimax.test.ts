/**
 * MiniMax 渠道适配器测试：素材上传（int64 file_id 精度 / base_resp 非 0）、
 * 创建请求体组装（content 顺序 / ratio 条件发送 / extra / 水印）、创建/查询/
 * 取消的响应映射与错误透出、配置切片解析与请求校验（自 types.test.ts 迁入的
 * 渠道事实用例）、minimaxProvider 渠道面（isConfigured / validate / submit /
 * cancel / materialLimits）。fetch 全打桩，上传用 tmp 真实文件。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fetchMock = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>();

import {
    buildCreateBody,
    cancelVideoTask,
    createVideoTask,
    durationRange,
    minimaxProvider,
    queryVideoTask,
    resolveMiniMaxSettings,
    supportedResolutions,
    uploadVideoMaterial,
    validateMiniMaxRequest,
    MINIMAX_DEFAULT_BASE_URL,
    MINIMAX_DEFAULT_DURATION,
    MINIMAX_DEFAULT_MODEL,
    MINIMAX_DEFAULT_RESOLUTION,
    MINIMAX_PROMPT_MAX_CHARS,
} from "@/extensions/video-gen/providers/minimax.js";
import type { MiniMaxSettings } from "@/extensions/video-gen/providers/minimax.js";
import type { NormalizedVideoRequest } from "@/extensions/video-gen/providers/types.js";

/** 测试基准设置（与官方默认一致） */
const SETTINGS: MiniMaxSettings = {
    baseUrl: "https://api.minimax.cn",
    apiKey: "sk-x",
    defaultModel: "MiniMax-H3",
    defaultResolution: "768P",
    defaultDuration: 5,
    aigcWatermark: false,
};

/** 空配置切片解析出的默认设置（校验用例的基准；HTTP 用例用上面的 SETTINGS） */
const RESOLVED_DEFAULTS = resolveMiniMaxSettings(undefined);

/** 归一请求基准（文生视频；用例按需覆写） */
function baseRequest(patch: Partial<NormalizedVideoRequest> = {}): NormalizedVideoRequest {
    return {
        prompt: "p",
        model: "MiniMax-H3",
        resolution: "768P",
        duration: 5,
        mode: "t2v",
        ratio: "16:9",
        firstFrame: undefined,
        lastFrame: undefined,
        referenceImages: [],
        referenceVideos: [],
        referenceAudios: [],
        ratioIgnored: false,
        ...patch,
    };
}

const EMPTY_REFS = { referenceImages: [], referenceVideos: [], referenceAudios: [] };

function jsonResponse(body: string, status = 200): Response {
    return new Response(body, { status, headers: { "content-type": "application/json" } });
}

describe("video-gen minimax 适配层", () => {
    let tmpDir = "";

    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        tmpDir = mkdtempSync(join(tmpdir(), "video-minimax-"));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        if (tmpDir.startsWith(join(tmpdir(), "video-minimax-"))) {
            rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    describe("uploadVideoMaterial", () => {
        it("上传返回 mm_file 引用且保留 int64 精度（file_id 从响应原文提取）", async () => {
            const absPath = join(tmpDir, "clip.mp4");
            writeFileSync(absPath, Buffer.alloc(8, 1));
            // 响应原文带 2^53+1 的 int64 file_id：JSON.parse 会丢精度，必须正则提取
            const raw = '{"file":{"file_id":9007199254740993,"bytes":8},"base_resp":{"status_code":0,"status_msg":"success"}}';
            fetchMock.mockResolvedValue(jsonResponse(raw));

            const ref = await uploadVideoMaterial(SETTINGS, { absPath, filename: "clip.mp4" });

            expect(ref).toBe("mm_file://9007199254740993");

            const [url, init] = fetchMock.mock.calls[0]!;
            expect(String(url)).toBe("https://api.minimax.cn/v1/files/upload");
            expect((init as RequestInit).method).toBe("POST");
            expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-x" });
            const form = (init as RequestInit).body as FormData;
            expect(form).toBeInstanceOf(FormData);
            expect(form.get("purpose")).toBe("video_generation_input");
            const file = form.get("file") as File;
            expect(file.name).toBe("clip.mp4");
            // openAsBlob 的 type 默认为空：显式按扩展名补 MIME
            expect(file.type).toBe("video/mp4");
        });

        it("上传 base_resp 非 0 抛错（消息含 status_code 与 status_msg）", async () => {
            const absPath = join(tmpDir, "clip.mp4");
            writeFileSync(absPath, "x");
            fetchMock.mockResolvedValue(jsonResponse(
                JSON.stringify({ base_resp: { status_code: 2013, status_msg: "输入格式信息不正常" } }),
            ));

            await expect(uploadVideoMaterial(SETTINGS, { absPath, filename: "clip.mp4" }))
                .rejects.toThrow(/2013.*输入格式信息不正常|输入格式信息不正常.*2013/s);
        });

        it("上传 base_resp.status_code 为字符串形态同样识别为失败", async () => {
            const absPath = join(tmpDir, "clip.mp4");
            writeFileSync(absPath, "x");
            fetchMock.mockResolvedValue(jsonResponse(
                JSON.stringify({ file: { file_id: 1 }, base_resp: { status_code: "2013", status_msg: "格式错误" } }),
            ));

            await expect(uploadVideoMaterial(SETTINGS, { absPath, filename: "clip.mp4" }))
                .rejects.toThrow(/格式错误/);
        });

        it("上传非 2xx 优先读 base_resp.status_msg（官方把业务态放 body）", async () => {
            const absPath = join(tmpDir, "clip.mp4");
            writeFileSync(absPath, "x");
            fetchMock.mockResolvedValue(new Response(
                JSON.stringify({ base_resp: { status_code: 1004, status_msg: "鉴权失败" } }),
                { status: 401 },
            ));

            await expect(uploadVideoMaterial(SETTINGS, { absPath, filename: "clip.mp4" }))
                .rejects.toThrow(/鉴权失败/);
        });
    });

    describe("buildCreateBody", () => {
        it("首尾帧：content 顺序 text → first_frame → last_frame，图生视频不发送 ratio", () => {
            const request = baseRequest({ mode: "i2v", ratio: undefined, ratioIgnored: true });
            const body = buildCreateBody(
                request,
                { ...EMPTY_REFS, firstFrame: "mm_file://1", lastFrame: "mm_file://2" },
                SETTINGS,
            );
            expect(body.model).toBe("MiniMax-H3");
            expect(body.resolution).toBe("768P");
            expect(body.duration).toBe(5);
            expect(body.content).toEqual([
                { type: "text", text: "p" },
                { type: "image_url", image_url: { url: "mm_file://1" }, role: "first_frame" },
                { type: "image_url", image_url: { url: "mm_file://2" }, role: "last_frame" },
            ]);
            expect("ratio" in body).toBe(false);
            expect("extra" in body).toBe(false);
            expect("aigc_watermark" in body).toBe(false);
        });

        it("参考素材 + Max extra + 水印：roles 正确、extra 只含扩写模式", () => {
            const request = baseRequest({
                model: "MiniMax-H3-Max",
                mode: "r2v",
                resolution: "480P",
                ratio: "1:1",
                promptExpansionMode: "quality",
                referenceImages: ["mm_file://10"],
                referenceVideos: ["mm_file://20"],
                referenceAudios: ["mm_file://30"],
            });
            const body = buildCreateBody(
                request,
                { referenceImages: ["mm_file://10"], referenceVideos: ["mm_file://20"], referenceAudios: ["mm_file://30"] },
                { ...SETTINGS, aigcWatermark: true },
            );
            expect(body.extra).toEqual({ prompt_expansion_mode: "quality" });
            expect(body.aigc_watermark).toBe(true);
            expect(body.ratio).toBe("1:1");
            const items = body.content as Array<{ type: string; role?: string }>;
            expect(items.map((c) => c.type)).toEqual(["text", "image_url", "video_url", "audio_url"]);
            expect(items.map((c) => c.role)).toEqual([undefined, "reference_image", "reference_video", "reference_audio"]);
        });
    });

    describe("createVideoTask", () => {
        it("创建任务返回 task_id（请求体与鉴权头正确）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ task_id: "424010985738629" })));
            const body = { model: "MiniMax-H3", content: [{ type: "text", text: "p" }] };

            const taskId = await createVideoTask(SETTINGS, body);

            expect(taskId).toBe("424010985738629");
            const [url, init] = fetchMock.mock.calls[0]!;
            expect(String(url)).toBe("https://api.minimax.cn/v2/video_generation");
            expect((init as RequestInit).method).toBe("POST");
            expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-x" });
            expect(JSON.parse((init as RequestInit).body as string)).toEqual(body);
        });

        it("task_id 以超 2^53 数字形态返回时保留精度", async () => {
            fetchMock.mockResolvedValue(jsonResponse('{"task_id":9007199254740993}'));
            await expect(createVideoTask(SETTINGS, { model: "MiniMax-H3" })).resolves.toBe("9007199254740993");
        });

        it("400 错误透出 error.type 与 message（含 request_id）", async () => {
            fetchMock.mockResolvedValue(new Response(
                JSON.stringify({
                    type: "error",
                    error: { type: "bad_request_error", message: "invalid params, content must include a non-empty text item (2013)" },
                    request_id: "req-1",
                }),
                { status: 400 },
            ));

            await expect(createVideoTask(SETTINGS, {})).rejects.toThrow(
                /创建视频任务 \(HTTP 400\)：bad_request_error：invalid params.*\(2013\).*request_id: req-1/s,
            );
        });
    });

    describe("queryVideoTask", () => {
        it("查询映射：queued / running / succeeded（url）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ task: { status: "queued" } })));
            await expect(queryVideoTask(SETTINGS, "t-1")).resolves.toEqual({ status: "queued" });

            fetchMock.mockReset();
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ task: { status: "running" } })));
            await expect(queryVideoTask(SETTINGS, "t-1")).resolves.toEqual({ status: "running" });

            fetchMock.mockReset();
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify(
                { task: { status: "succeeded", content: { url: "https://cdn.example/v.mp4?sig=1" } } },
            )));
            await expect(queryVideoTask(SETTINGS, "t-1")).resolves.toEqual({
                status: "succeeded",
                url: "https://cdn.example/v.mp4?sig=1",
            });

            // 查询 URL 与鉴权头
            const [url, init] = fetchMock.mock.calls[0]!;
            expect(String(url)).toBe("https://api.minimax.cn/v2/query/video_generation/t-1");
            expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer sk-x" });
        });

        it("failed：message = error.message 带（code）后缀（1026 透出）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify(
                { task: { status: "failed", error: { code: "1026", message: "video description contains sensitive content" } } },
            )));
            const result = await queryVideoTask(SETTINGS, "t-1");
            expect(result.status).toBe("failed");
            expect((result as { message: string }).message).toContain("1026");
            expect((result as { message: string }).message).toContain("sensitive content");
        });

        it("failed：数字形态的 error.code 同样透出", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify(
                { task: { status: "failed", error: { code: 1026, message: "sensitive" } } },
            )));
            const result = await queryVideoTask(SETTINGS, "t-1");
            expect((result as { message: string }).message).toBe("sensitive（1026）");
        });

        it("succeeded 但无 content.url → failed（不静默重试死循环）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ task: { status: "succeeded" } })));
            const result = await queryVideoTask(SETTINGS, "t-1");
            expect(result).toEqual({ status: "failed", message: "生成成功但响应缺少视频地址" });
        });

        it("未知 status 按 running 处理（保守继续轮询，硬顶兜底）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ task: { status: "paused" } })));
            await expect(queryVideoTask(SETTINGS, "t-1")).resolves.toEqual({ status: "running" });
        });

        it("查询非 2xx 抛错（调用方重试）", async () => {
            fetchMock.mockResolvedValue(new Response("boom", { status: 500 }));
            await expect(queryVideoTask(SETTINGS, "t-1")).rejects.toThrow(/500/);
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    describe("cancelVideoTask", () => {
        it("取消返回响应里的 action（cancelled / deleted）", async () => {
            fetchMock.mockResolvedValue(jsonResponse(JSON.stringify({ action: "cancelled" })));
            await expect(cancelVideoTask(SETTINGS, "t-1")).resolves.toBe("cancelled");
            const [url, init] = fetchMock.mock.calls[0]!;
            expect(String(url)).toBe("https://api.minimax.cn/v2/video_generation/t-1");
            expect((init as RequestInit).method).toBe("DELETE");
        });

        it("取消非 2xx 抛错", async () => {
            fetchMock.mockResolvedValue(new Response("no", { status: 400 }));
            await expect(cancelVideoTask(SETTINGS, "t-1")).rejects.toThrow(/400/);
        });
    });

    it("apiKey 为空时不发请求直接抛错（四个入口一致）", async () => {
        const noKey = { ...SETTINGS, apiKey: "" };
        const absPath = join(tmpDir, "clip.mp4");
        writeFileSync(absPath, "x");

        await expect(uploadVideoMaterial(noKey, { absPath, filename: "clip.mp4" })).rejects.toThrow(/未配置 API 密钥/);
        await expect(createVideoTask(noKey, {})).rejects.toThrow(/未配置 API 密钥/);
        await expect(queryVideoTask(noKey, "t-1")).rejects.toThrow(/未配置 API 密钥/);
        await expect(cancelVideoTask(noKey, "t-1")).rejects.toThrow(/未配置 API 密钥/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    // ── 渠道事实（自 types.test.ts 迁入）──

    describe("resolveMiniMaxSettings：配置读取与解析", () => {
        it("空配置得默认值；baseUrl 尾部空白 trim；apiKey 缺省为空串", () => {
            expect(RESOLVED_DEFAULTS).toEqual({
                baseUrl: MINIMAX_DEFAULT_BASE_URL,
                apiKey: "",
                defaultModel: MINIMAX_DEFAULT_MODEL,
                defaultResolution: MINIMAX_DEFAULT_RESOLUTION,
                defaultDuration: MINIMAX_DEFAULT_DURATION,
                aigcWatermark: false,
            });

            const trimmed = resolveMiniMaxSettings({ baseUrl: "  https://relay.example.com  \n" });
            expect(trimmed.baseUrl).toBe("https://relay.example.com");
            expect(trimmed.apiKey).toBe("");
        });

        it("非法 defaultDuration（小数 / NaN / 越界 / 字符串）不静默洗值，原样保留", () => {
            expect(resolveMiniMaxSettings({ defaultDuration: 4.5 }).defaultDuration).toBe(4.5);
            expect(Number.isNaN(resolveMiniMaxSettings({ defaultDuration: Number.NaN }).defaultDuration as number)).toBe(true);
            expect(resolveMiniMaxSettings({ defaultDuration: 99 }).defaultDuration).toBe(99);
            expect(resolveMiniMaxSettings({ defaultDuration: 0 }).defaultDuration).toBe(0);
            expect(resolveMiniMaxSettings({ defaultDuration: "abc" as unknown as number }).defaultDuration).toBe("abc");
            expect(resolveMiniMaxSettings({ defaultDuration: 8 }).defaultDuration).toBe(8);
        });

        it("未知 defaultModel 不静默洗成 MiniMax-H3，原样保留；aigcWatermark 透传", () => {
            const s = resolveMiniMaxSettings({ defaultModel: "MiniMax-H9", aigcWatermark: true });
            expect(s.defaultModel).toBe("MiniMax-H9");
            expect(s.aigcWatermark).toBe(true);
        });
    });

    describe("模型档位表", () => {
        it("supportedResolutions：H3 → 768P/2K；其余 → 480P/768P", () => {
            expect(supportedResolutions("MiniMax-H3")).toEqual(["768P", "2K"]);
            expect(supportedResolutions("MiniMax-H3-Highspeed")).toEqual(["480P", "768P"]);
            expect(supportedResolutions("MiniMax-H3-Lite")).toEqual(["480P", "768P"]);
            expect(supportedResolutions("MiniMax-H3-Max")).toEqual(["480P", "768P"]);
        });

        it("durationRange：Max 最短 5 秒，其余 4 秒；上限恒 15", () => {
            expect(durationRange("MiniMax-H3")).toEqual({ min: 4, max: 15 });
            expect(durationRange("MiniMax-H3-Highspeed")).toEqual({ min: 4, max: 15 });
            expect(durationRange("MiniMax-H3-Lite")).toEqual({ min: 4, max: 15 });
            expect(durationRange("MiniMax-H3-Max")).toEqual({ min: 5, max: 15 });
        });
    });

    describe("validateMiniMaxRequest：mode 判定与缺省值", () => {
        it("文生视频：缺省 ratio=16:9、模型/分辨率/时长取配置默认", () => {
            const r = validateMiniMaxRequest({ prompt: "海边" }, RESOLVED_DEFAULTS);
            expect(r.mode).toBe("t2v");
            expect(r.model).toBe("MiniMax-H3");
            expect(r.resolution).toBe("768P");
            expect(r.duration).toBe(5);
            expect(r.ratio).toBe("16:9");
            expect(r.ratioIgnored).toBe(false);
            expect(r.promptExpansionMode).toBeUndefined();
        });

        it("ratio 非字符串（数字）报错，不静默按未传处理", () => {
            expect(() => validateMiniMaxRequest({ prompt: "海边", ratio: 1.77 as unknown as string }, RESOLVED_DEFAULTS))
                .toThrow(/ratio 必须是字符串/);
        });

        it("文生视频显式 adaptive 报错（消息含「文生视频」）", () => {
            expect(() => validateMiniMaxRequest({ prompt: "海边", ratio: "adaptive" }, RESOLVED_DEFAULTS))
                .toThrow(/文生视频/);
        });

        it("图生视频不发送 ratio：显式传 ratio → ratioIgnored=true；不传 → false", () => {
            const ignored = validateMiniMaxRequest({ prompt: "海边", firstFrame: "a.png", ratio: "9:16" }, RESOLVED_DEFAULTS);
            expect(ignored.mode).toBe("i2v");
            expect(ignored.ratio).toBeUndefined();
            expect(ignored.ratioIgnored).toBe(true);

            const clean = validateMiniMaxRequest({ prompt: "海边", firstFrame: "a.png" }, RESOLVED_DEFAULTS);
            expect(clean.mode).toBe("i2v");
            expect(clean.ratio).toBeUndefined();
            expect(clean.ratioIgnored).toBe(false);
        });

        it("首尾帧与参考素材互斥", () => {
            expect(() => validateMiniMaxRequest(
                { prompt: "海边", firstFrame: "a.png", referenceImages: ["b.png"] },
                RESOLVED_DEFAULTS,
            )).toThrow(/互斥/);
        });

        it("数量上限：参考图 10 / 参考视频 4 / 参考音频 4 / 混合 13 报错（消息含 12）", () => {
            const imgs = Array.from({ length: 10 }, (_, i) => `img-${i}.png`);
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceImages: imgs }, RESOLVED_DEFAULTS)).toThrow();

            const vids = Array.from({ length: 4 }, (_, i) => `v-${i}.mp4`);
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceVideos: vids }, RESOLVED_DEFAULTS)).toThrow();

            const auds = Array.from({ length: 4 }, (_, i) => `a-${i}.mp3`);
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceAudios: auds }, RESOLVED_DEFAULTS)).toThrow();

            expect(() => validateMiniMaxRequest({
                prompt: "x",
                referenceImages: imgs.slice(0, 9),
                referenceVideos: vids.slice(0, 3),
                referenceAudios: auds.slice(0, 1),
            }, RESOLVED_DEFAULTS)).toThrow(/12/);

            // 9 图 + 3 视频 = 12 恰好通过
            expect(() => validateMiniMaxRequest({
                prompt: "x",
                referenceImages: imgs.slice(0, 9),
                referenceVideos: vids.slice(0, 3),
            }, RESOLVED_DEFAULTS)).not.toThrow();
        });

        it("素材地址全为空白字符串时报错，不静默退化成文生视频", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceImages: ["   "] }, RESOLVED_DEFAULTS))
                .toThrow(/无效/);
            expect(() => validateMiniMaxRequest({ prompt: "x", firstFrame: "  " }, RESOLVED_DEFAULTS))
                .toThrow(/无效/);
        });

        it("素材字段类型防御：非字符串 / 非字符串数组报错", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", firstFrame: 123 as never }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceImages: "a.png" as never }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "x", referenceImages: [123] as never }, RESOLVED_DEFAULTS)).toThrow();
        });
    });

    describe("validateMiniMaxRequest：模型档位", () => {
        it("2K 仅 MiniMax-H3（Lite 传 2K 报错）", () => {
            expect(() => validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Lite", resolution: "2K" },
                RESOLVED_DEFAULTS,
            )).toThrow();
            expect(validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3", resolution: "2K" },
                RESOLVED_DEFAULTS,
            ).resolution).toBe("2K");
        });

        it("H3-Max 不支持 4 秒；16 秒与小数报错", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", model: "MiniMax-H3-Max", duration: 4 }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "x", duration: 16 }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "x", duration: 4.5 }, RESOLVED_DEFAULTS)).toThrow();
            expect(validateMiniMaxRequest({ prompt: "x", duration: 15 }, RESOLVED_DEFAULTS).duration).toBe(15);
        });

        it("合法全局默认在跨模型切换时不兼容时兼容回落（默认 2K + Max → 768P；默认 4 秒 + Max → 5）", () => {
            const s = resolveMiniMaxSettings({ defaultResolution: "2K", defaultDuration: 4 });
            const r = validateMiniMaxRequest({ prompt: "x", model: "MiniMax-H3-Max" }, s);
            expect(r.resolution).toBe("768P");
            expect(r.duration).toBe(5);
        });

        it("磁盘配置脏 defaultModel / defaultResolution / defaultDuration 时生成期直接报错，不静默洗值", () => {
            const badModel = resolveMiniMaxSettings({ defaultModel: "MiniMax-H9" });
            expect(() => validateMiniMaxRequest({ prompt: "x" }, badModel))
                .toThrow(/配置的默认视频模型（MiniMax-H9）不可用/);

            const badResolution = resolveMiniMaxSettings({ defaultResolution: "4K" });
            expect(() => validateMiniMaxRequest({ prompt: "x" }, badResolution))
                .toThrow(/配置的默认视频分辨率（4K）无效/);
            // 调用显式传入合法分辨率时不受坏默认阻塞
            expect(validateMiniMaxRequest({ prompt: "x", resolution: "768P" }, badResolution).resolution).toBe("768P");

            for (const dirty of [4.5, Number.NaN, 0, 99, "abc" as unknown as number]) {
                const badDuration = resolveMiniMaxSettings({ defaultDuration: dirty });
                expect(() => validateMiniMaxRequest({ prompt: "x" }, badDuration))
                    .toThrow(/配置的默认视频时长.*无效/);
                // 调用显式传入合法时长时不受坏默认阻塞
                expect(validateMiniMaxRequest({ prompt: "x", duration: 6 }, badDuration).duration).toBe(6);
            }
        });

        it("未知模型报错且消息列出可用模型", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", model: "MiniMax-H9" }, RESOLVED_DEFAULTS))
                .toThrow(/MiniMax-H3.*MiniMax-H3-Max/s);
        });
    });

    describe("validateMiniMaxRequest：ratio 规则", () => {
        it("H3-Lite 参考生视频必须显式指定具体比例（缺省/adaptive 报错，具体比例通过）", () => {
            expect(() => validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Lite", referenceImages: ["a.png"] },
                RESOLVED_DEFAULTS,
            )).toThrow();
            expect(() => validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Lite", referenceImages: ["a.png"], ratio: "adaptive" },
                RESOLVED_DEFAULTS,
            )).toThrow();
            const ok = validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Lite", referenceImages: ["a.png"], ratio: "1:1" },
                RESOLVED_DEFAULTS,
            );
            expect(ok.ratio).toBe("1:1");
            expect(ok.mode).toBe("r2v");
        });

        it("参考生视频缺省 adaptive 不发送（ratio 为 undefined）", () => {
            const r = validateMiniMaxRequest({ prompt: "x", referenceVideos: ["v.mp4"] }, RESOLVED_DEFAULTS);
            expect(r.mode).toBe("r2v");
            expect(r.ratio).toBeUndefined();
        });
    });

    describe("validateMiniMaxRequest：prompt 与扩写模式", () => {
        it("promptExpansionMode 仅 H3-Max（H3 + quality 报错；Max + quality 通过；Max + balance 报错）", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", promptExpansionMode: "quality" }, RESOLVED_DEFAULTS)).toThrow();
            const max = validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Max", promptExpansionMode: "quality" },
                RESOLVED_DEFAULTS,
            );
            expect(max.promptExpansionMode).toBe("quality");
            expect(() => validateMiniMaxRequest(
                { prompt: "x", model: "MiniMax-H3-Max", promptExpansionMode: "balance" },
                RESOLVED_DEFAULTS,
            )).toThrow();
        });

        it("prompt 为空报错；超 7000 字符报错；7000 个 emoji（码点计 7000）通过", () => {
            expect(() => validateMiniMaxRequest({ prompt: "" }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "   " }, RESOLVED_DEFAULTS)).toThrow();
            expect(() => validateMiniMaxRequest({ prompt: "海".repeat(MINIMAX_PROMPT_MAX_CHARS + 1) }, RESOLVED_DEFAULTS)).toThrow();

            const emojiPrompt = "🌊".repeat(MINIMAX_PROMPT_MAX_CHARS);
            expect([...emojiPrompt].length).toBe(MINIMAX_PROMPT_MAX_CHARS);
            expect(() => validateMiniMaxRequest({ prompt: emojiPrompt }, RESOLVED_DEFAULTS)).not.toThrow();
        });

        it("duration 传字符串 \"5\" 报错（defineTool 不做运行时 schema 校验的防御）", () => {
            expect(() => validateMiniMaxRequest({ prompt: "x", duration: "5" as never }, RESOLVED_DEFAULTS)).toThrow();
        });
    });

    // ── 渠道面（VideoTaskProvider 实现）──

    describe("minimaxProvider", () => {
        it("isConfigured：切片缺失 / apiKey 空白为 false；非空为 true", () => {
            expect(minimaxProvider.isConfigured(undefined)).toBe(false);
            expect(minimaxProvider.isConfigured({ apiKey: "  " })).toBe(false);
            expect(minimaxProvider.isConfigured({ apiKey: "sk-x" })).toBe(true);
        });

        it("validate 读切片默认值：defaultModel=MiniMax-H3-Max 时缺省模型为 Max、默认 4 秒回落 5", () => {
            const r = minimaxProvider.validate({ prompt: "p" }, { apiKey: "k", defaultModel: "MiniMax-H3-Max", defaultDuration: 4 });
            expect(r).toMatchObject({ model: "MiniMax-H3-Max", duration: 5 });
        });

        it("validate：切片中显式配置的 defaultModel / defaultDuration 非法且调用未传对应参数时直接报错", () => {
            expect(() => minimaxProvider.validate({ prompt: "p" }, { apiKey: "k", defaultModel: "MiniMax-H9" }))
                .toThrow(/配置的默认视频模型（MiniMax-H9）不可用/);
            // 调用显式传合法 model 时不受坏 defaultModel 阻塞
            const r = minimaxProvider.validate({ prompt: "p", model: "MiniMax-H3-Lite" }, { apiKey: "k", defaultModel: "MiniMax-H9" });
            expect(r.model).toBe("MiniMax-H3-Lite");

            expect(() => minimaxProvider.validate({ prompt: "p" }, { apiKey: "k", defaultDuration: 4.5 }))
                .toThrow(/配置的默认视频时长（4\.5）无效/);
            expect(() => minimaxProvider.validate({ prompt: "p" }, { apiKey: "k", defaultDuration: 99 }))
                .toThrow(/配置的默认视频时长（99）无效/);
            expect(() => minimaxProvider.validate({ prompt: "p" }, { apiKey: "k", defaultDuration: "abc" as unknown as number }))
                .toThrow(/配置的默认视频时长（abc）无效/);
        });

        it("submit：按 content 顺序上传参考图/视频/音频并回填 mm_file 引用，最后创建任务", async () => {
            // 三个 tmp 真实文件；fetch 依次返回 upload(1) / upload(2) / upload(3) / create("t-9")
            const pngPath = join(tmpDir, "a.png");
            const mp4Path = join(tmpDir, "b.mp4");
            const mp3Path = join(tmpDir, "c.mp3");
            writeFileSync(pngPath, "png");
            writeFileSync(mp4Path, "mp4");
            writeFileSync(mp3Path, "mp3");
            const uploadResp = (id: number) => jsonResponse(
                `{"file":{"file_id":${id},"bytes":3},"base_resp":{"status_code":0,"status_msg":"success"}}`,
            );
            fetchMock.mockResolvedValueOnce(uploadResp(1))
                .mockResolvedValueOnce(uploadResp(2))
                .mockResolvedValueOnce(uploadResp(3))
                .mockResolvedValueOnce(jsonResponse(JSON.stringify({ task_id: "t-9" })));

            const result = await minimaxProvider.submit(
                baseRequest({
                    mode: "r2v",
                    ratio: undefined,
                    referenceImages: [pngPath],
                    referenceVideos: [mp4Path],
                    referenceAudios: [mp3Path],
                }),
                {
                    referenceImages: [{ absPath: pngPath, filename: "a.png", bytes: 3 }],
                    referenceVideos: [{ absPath: mp4Path, filename: "b.mp4", bytes: 3 }],
                    referenceAudios: [{ absPath: mp3Path, filename: "c.mp3", bytes: 3 }],
                },
                { apiKey: "sk-x" },
            );

            expect(result).toEqual({ taskId: "t-9" });
            expect(fetchMock).toHaveBeenCalledTimes(4);
            // 前 3 次 = 素材上传（/v1/files/upload），第 4 次 = 创建任务（/v2/video_generation）
            expect(String(fetchMock.mock.calls[0]![0]).endsWith("/v1/files/upload")).toBe(true);
            expect(String(fetchMock.mock.calls[1]![0]).endsWith("/v1/files/upload")).toBe(true);
            expect(String(fetchMock.mock.calls[2]![0]).endsWith("/v1/files/upload")).toBe(true);
            expect(String(fetchMock.mock.calls[3]![0]).endsWith("/v2/video_generation")).toBe(true);
            // 创建体 content.slice(1)：参考素材按上传顺序回填 mm_file 引用（role 同 buildCreateBody 用例）
            const body = JSON.parse((fetchMock.mock.calls[3]![1] as RequestInit).body as string);
            expect(body.content.slice(1)).toEqual([
                { type: "image_url", image_url: { url: "mm_file://1" }, role: "reference_image" },
                { type: "video_url", video_url: { url: "mm_file://2" }, role: "reference_video" },
                { type: "audio_url", audio_url: { url: "mm_file://3" }, role: "reference_audio" },
            ]);
        });

        it("cancel.whileStatus 只含 queued", () => {
            expect(minimaxProvider.cancel?.whileStatus).toEqual(["queued"]);
        });

        it("materialLimits：官方规格白名单与单文件上限", () => {
            expect(minimaxProvider.materialLimits.image).toEqual({
                exts: ["jpg", "jpeg", "png", "webp", "heic", "heif"],
                maxBytes: 30 * 1024 * 1024,
            });
            expect(minimaxProvider.materialLimits.video).toEqual({ exts: ["mp4", "mov"], maxBytes: 50 * 1024 * 1024 });
            expect(minimaxProvider.materialLimits.audio).toEqual({ exts: ["wav", "mp3"], maxBytes: 15 * 1024 * 1024 });
        });

        it("upload / create / query / cancel 均携带单次超时 AbortSignal 并传导外部中止", async () => {
            const settings = { ...RESOLVED_DEFAULTS, apiKey: "sk-mm" };
            const pngPath = join(tmpDir, "sig.png");
            writeFileSync(pngPath, "png");

            const assertSignalPropagates = (callIndex: number, controller: AbortController) => {
                const init = fetchMock.mock.calls[callIndex]![1] as RequestInit;
                expect(init.signal).toBeInstanceOf(AbortSignal);
                expect(init.signal?.aborted).toBe(false);
                controller.abort();
                expect(init.signal?.aborted).toBe(true);
            };

            const c1 = new AbortController();
            fetchMock.mockResolvedValueOnce(jsonResponse(`{"file":{"file_id":42,"bytes":3},"base_resp":{"status_code":0}}`));
            await uploadVideoMaterial(settings, { absPath: pngPath, filename: "sig.png" }, c1.signal);
            assertSignalPropagates(0, c1);

            const c2 = new AbortController();
            fetchMock.mockResolvedValueOnce(jsonResponse(JSON.stringify({ task_id: "t-sig" })));
            await createVideoTask(settings, { model: "MiniMax-H3" }, c2.signal);
            assertSignalPropagates(1, c2);

            const c3 = new AbortController();
            fetchMock.mockResolvedValueOnce(jsonResponse(JSON.stringify({ task: { status: "running" } })));
            await queryVideoTask(settings, "t-sig", c3.signal);
            assertSignalPropagates(2, c3);

            const c4 = new AbortController();
            fetchMock.mockResolvedValueOnce(jsonResponse(JSON.stringify({ action: "cancelled" })));
            await cancelVideoTask(settings, "t-sig", c4.signal);
            assertSignalPropagates(3, c4);
        });
    });
});
