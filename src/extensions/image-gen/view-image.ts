/**
 * view_image 工具：让主对话 LLM 按需识别图片内容。
 *
 * session 里生成图只存 url（省 token），主 LLM 默认看不到图片内容。
 * 当用户要求"识别/分析/查看图片"时，LLM 调用本工具。
 *
 * 工具结果只存 url 引用（{ type:"image", data:"", url, mimeType }），不内联 base64：
 * 历史教训是每次调用 ~1.6MB base64 永久沉积在 session 文件里，
 * 累积几百 MB 后启动扫描/加载直接 OOM。当轮 LLM 需要看图时，
 * 由 context-hook 按 toolCallId 识别活跃 view_image toolResult，
 * 从磁盘读回 base64 注入 LLM 上下文（见 context-hook.ts）。
 *
 * 多模态路径附带 read 式 info 备注（diagnostics → <harness> 文本落库）：
 * 历史轮剥掉 image 块后备注留痕，防空结果被误判成「工具没返回」
 * 而反复重调（seedcode-29227 实测循环 28 次），详见下方返回处注释。
 */

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { Type } from "typebox";
import { getImageGenContext } from "./ctx.js";
import { compressForUpstream, type ImageCompressionConfig } from "./image-compress.js";
import { pickVisionModel } from "./types.js";
import { describeImage } from "./generate-vision.js";

export const viewImageToolDefinition = {
    name: "view_image",
    // durable 体系 description 是唯一进入模型工具面的通道：原 promptSnippet/
    // promptGuidelines 死字段的 3 条英文规约并入描述（此前从未到达模型）。
    description: [
        "读取指定图片并返回给 AI 识别。当用户要求识别、查看、分析已生成图片或指定路径图片的内容时调用此工具。参数 url 为 generate_image 返回的 /assets/... 地址、data 目录下相对路径，或磁盘绝对路径（Windows 如 D:\\pics\\img.png，Linux 如 /home/user/img.png）。建议始终传入 prompt 参数描述你想了解的内容——当主模型不支持识图时，prompt 会交给 fallback 识图模型，具体的问题能得到更精准的结果。",
        "1. Use view_image only when the user explicitly asks to recognize, analyze, or view image content.",
        "2. The url comes from generate_image's result or the user-provided path. Absolute filesystem paths are supported (Windows D:\\a\\b.png or Linux /home/u/b.png).",
        "3. Always pass a prompt describing what you want to know about the image (e.g., 'describe this image in detail', 'how many cats are there?', 'what text is shown?'). When the main model can't see images, this prompt goes to a fallback vision model — specific questions yield precise answers.",
    ].join("\n"),
    parameters: Type.Object({
        url: Type.String({ description: "图片地址（generate_image 返回的 /assets/... url、data 目录下相对路径，或磁盘绝对路径如 D:\\pics\\img.png / /home/user/img.png）" }),
        prompt: Type.Optional(Type.String({
            description: "建议传入。描述你想了解的图片内容（如'描述这张图的所有细节'、'图里有几只猫？'、'图中显示了什么文字？'）。主模型不支持识图时，此 prompt 会交给 fallback 识图模型，具体的问题能得到更精准的结果。",
        })),
    }),
};

/** 默认识图 prompt */
const DEFAULT_VISION_PROMPT = "请详细描述这张图片的内容。";

/** fallback 识图最大重试次数 */
const VISION_FALLBACK_MAX_RETRIES = 4;

/** 重试退避基数（毫秒），第 n 次失败后等待 base * 2^(n-1)：1s / 2s / 4s */
const VISION_RETRY_BACKOFF_BASE_MS = 1000;

/** 可中止退避：signal 在等待期间触发则立即 reject（AbortError），不等满间隔 */
const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });

/** 标准 RFC HTTP 4xx 不可恢复客户端错误集合（排除 408 请求超时、429 限流及非标准码如 443） */
const NON_RETRYABLE_CLIENT_STATUS_CODES = new Set([
    400, 401, 402, 403, 404, 405, 406, 407,
    409, 410, 411, 412, 413, 414, 415, 416, 417,
    421, 422, 423, 424, 425, 426, 428, 431, 451,
]);

/** 从异常对象或错误文本中提取明确的 HTTP 状态码 */
function extractHttpStatusCode(err: unknown): number | undefined {
    if (err && typeof err === "object") {
        const record = err as { status?: unknown; statusCode?: unknown };
        const candidate = record.status ?? record.statusCode;
        if (typeof candidate === "number" && Number.isInteger(candidate)) {
            return candidate;
        }
    }
    const message = err instanceof Error ? err.message : String(err);
    // 匹配完整 [1-5]\d{2} 使句首/HTTP 5xx 优先命中；仅认句首状态码、HTTP(/x.y) <code>、status( code)[:=]<code> 等明确 HTTP 语境，
    // 不匹配泛化 ":443" / "(412 bytes)" 等端口号或字节数。
    const match = /(?:^\s*|\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s*code)?\s*[:=]?\s*)([1-5]\d{2})\b/i.exec(message);
    return match ? Number(match[1]) : undefined;
}

/** 明确的标准 RFC 4xx 客户端错误（排除 408 请求超时、429 限流与非标准码）属于不可恢复错误，不应盲目退避重试 */
function isNonRetryableClientError(err: unknown): boolean {
    const status = extractHttpStatusCode(err);
    return status !== undefined && NON_RETRYABLE_CLIENT_STATUS_CODES.has(status);
}

/**
 * 直接请求识图模型（describeImage），失败自动重试，最多 maxRetries 次，重试间隔指数退避。
 * （50x 等瞬时错误需要几秒恢复，零间隔重试几乎必败；明确的 4xx 非 408/429 客户端错误直接早退）
 */
async function callVisionFallback(
    visionModel: { provider: string; model: string },
    imageBase64: string,
    mimeType: string,
    prompt: string,
    signal: AbortSignal | undefined,
    maxRetries: number,
): Promise<{ description: string | null; attempts: number; error: unknown | null }> {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const description = await describeImage(
                visionModel.provider,
                visionModel.model,
                imageBase64,
                mimeType,
                prompt,
                signal,
            );
            return { description, attempts: attempt, error: null };
        } catch (err) {
            lastErr = err;
            // 用户已中止（手动停止会话）：立即向上抛 AbortError，让框架把工具记为
            // aborted——此前中止后仍会睡满 1s/2s/4s 退避并空转重试满 4 次，
            // 表现为 view_image 无法立即停止（最坏拖 ~7s）。
            // 有意语义：abort 落在 describeImage 已成功 resolve 之后时，本轮循环
            // 已 return，工具正常返回已获得的描述（工作已完成，不浪费）。
            signal?.throwIfAborted();
            // 明确的 4xx（非 429/408）客户端错误不可恢复，直接早退不再白等 1s+2s+4s
            if (isNonRetryableClientError(err)) {
                return { description: null, attempts: attempt, error: err };
            }
            if (attempt < maxRetries) {
                await sleep(VISION_RETRY_BACKOFF_BASE_MS * 2 ** (attempt - 1), signal);
            }
        }
    }
    return { description: null, attempts: maxRetries, error: lastErr };
}

/** 图片魔数校验所需的最大文件头长度（WebP 需检查 0..11 字节的 RIFF...WEBP） */
const IMAGE_HEADER_BYTES = 12;

/** 仅读取文件前 12 字节用于魔数校验，避免多模态主路径整读最大 32MB 文件 */
function readImageHeader(absPath: string): Buffer {
    const fd = openSync(absPath, "r");
    try {
        const buf = Buffer.allocUnsafe(IMAGE_HEADER_BYTES);
        const bytesRead = readSync(fd, buf, 0, IMAGE_HEADER_BYTES, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        closeSync(fd);
    }
}

/** view_image 工具执行逻辑（独立导出便于测试） */
export async function executeViewImage(
    params: { url: string; prompt?: string },
    model?: { input?: ("text" | "image")[]; name?: string; id?: string },
    signal?: AbortSignal,
    compressionConfig?: ImageCompressionConfig,
): Promise<{
    output: Array<{ type: "text"; text: string } | { type: "image"; data: string; url: string; mimeType: string }>;
    details: Record<string, unknown>;
    /** read 式 info 备注（仅多模态 image 块路径）：经 appendToolResult 渲染成 <harness> 文本落库 */
    diagnostics?: Array<{ severity: "info" | "warn" | "error"; message: string; code?: string }>;
}> {
    const url = params.url?.trim();
    if (!url) {
        return { output: [{ type: "text", text: "缺少图片地址参数。" }], details: {} };
    }

    const ctx = getImageGenContext();
    const maxBytes = ctx.host.media.maxImageBytes;
    // 非 Windows 宿主上的 Windows 盘符路径必然不可访问，提前给明确错误（与 loadInputImage 一致）
    if (ctx.host.media.isUnreachableWindowsDrivePath(url)) {
        return { output: [{ type: "text", text: `Windows 路径在当前环境（${process.platform}）不可访问：${url}` }], details: {} };
    }

    // 安全校验：图片白名单
    const mime = ctx.host.media.imageMimeFromPath(url);
    if (!mime) {
        return { output: [{ type: "text", text: `不支持的文件类型：${url}。仅支持图片文件（png/jpg/gif/webp/bmp/ico）。` }], details: {} };
    }

    // 解析路径（相对路径走 resolveSafe 防越界；绝对路径直接使用，
    // 安全由上方的扩展名白名单 + 后续魔数/大小校验兜底）
    let abs: string;
    try {
        abs = ctx.host.media.resolveImageUrlToPath(url);
    } catch {
        return { output: [{ type: "text", text: `路径不合法或越界：${url}` }], details: {} };
    }

    if (!existsSync(abs)) {
        return { output: [{ type: "text", text: `找不到图片文件：${url}` }], details: {} };
    }

    const stat = statSync(abs);
    if (!stat.isFile()) {
        return { output: [{ type: "text", text: `找不到图片文件：${url}` }], details: {} };
    }

    if (stat.size > maxBytes) {
        return { output: [{ type: "text", text: `图片过大（${stat.size} 字节，上限 ${maxBytes} 字节）。` }], details: {} };
    }

    // 仅读前 12 字节文件头做魔数校验，避免多模态主路径整读最大 32MB 图片文件
    const header = readImageHeader(abs);
    if (!ctx.host.media.looksLikeImage(header, mime)) {
        return { output: [{ type: "text", text: `文件扩展名是图片，但内容不是有效图片：${url}` }], details: {} };
    }

    // 检测当前模型是否支持图片输入
    if (model && Array.isArray(model.input) && !model.input.includes("image")) {
        const modelName = model.name || model.id || "当前模型";
        // 不支持图片输入：直接请求识图模型描述图片
        const visionModel = pickVisionModel();
        if (!visionModel) {
            return {
                output: [{ type: "text", text: `${modelName} 不支持图片输入，且未配置识图模型，无法识别图片内容。` }],
                details: { unsupportedModel: true, noVisionModel: true },
            };
        }
        const promptText = params.prompt?.trim() || DEFAULT_VISION_PROMPT;
        // 仅在非多模态 visionFallback 分支内才异步整读图片字节
        const buf = await readFile(abs);
        // 发往识图模型前压缩：Buffer 直传跳过 Buffer → base64 → Buffer 双重编解码（磁盘原件不动），
        // 失败原样回退。识图只求看懂内容，缩到 2000px 内不影响描述质量。
        const imageInput = { data: buf, mimeType: mime };
        const compressed = compressionConfig
            ? await compressForUpstream(imageInput, compressionConfig)
            : await compressForUpstream(imageInput);
        const { description, attempts, error } = await callVisionFallback(
            visionModel,
            compressed.data,
            compressed.mimeType,
            promptText,
            signal,
            VISION_FALLBACK_MAX_RETRIES,
        );
        if (error !== null) {
            return {
                output: [{ type: "text", text: `${modelName} 不支持图片输入，且识图模型调用失败（已重试 ${attempts} 次）：${error}` }],
                details: { unsupportedModel: true, fallbackError: String(error), attempts },
            };
        }
        return {
            output: [{ type: "text", text: description || "识图模型未返回有效描述。" }],
            details: { url, mimeType: mime, visionFallback: true, visionModel: visionModel.model, attempts },
        };
    }

    // 模型支持图片：返回 image 块。
    // data: "" 占位（而非 undefined）：provider 编码层（pi-ai 如 anthropic-messages 的
    // convertImageBlock）对 image 块的 data 字段无条件字符串化，undefined 会产出
    // 非法请求体；空字符串安全通过，且不落 base64 进 session（防膨胀）。
    // 当轮 LLM 需要看图时，context-hook 按 url 读盘还原真实 base64 注入（坏块/超限
    // 在那里降级文本）。
    //
    // read 式 info 备注（与 read.js 的 "Read image file [mime]" 同款通道）：
    // toolResult 只存 image 块时，历史轮被 context-hook 剥成空文本，多模态模型
    // 会把空结果误判成「工具没返回」而反复重调（seedcode-29227 实测：3 张图
    // 循环重调 28 次，直到模型改用 read 才逃出）。diagnostics 经 appendToolResult
    // 渲染成 <harness> 文本落库（"stored message is exactly what the model sees"），
    // 历史剥离后留痕；尾句提示并行调用可同屏多图，直接拆掉循环诱因。
    return {
        output: [{ type: "image", data: "", url, mimeType: mime }],
        diagnostics: [{
            severity: "info",
            code: "image",
            message: `Viewed image [${mime}] at ${url}. The image is attached only while this is the latest tool result; older results keep this note only. To view several images together, call view_image for all of them in one message.`,
        }],
        details: { url, mimeType: mime },
    };
}
