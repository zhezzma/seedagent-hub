/**
 * judge 扩展图片压缩（发往 classifier / vision 上游的直连通道）。
 *
 * 为什么不直接复用核心 compressForUpstream（agent/engine/image-compress）
 * 在此处收口：它绑定 per-agent 的 AgentConfig.imageCompression（会话 agent 的
 * 生图/识图压缩档）并带 prepared 信号供消费方降级坏块；judge 的压缩档跟
 * classifier 模型声明的 inputLimits.images.resize 走，不该被会话 agent 的
 * 压缩档绑定。本通道仅供 judge 扩展自用，核心 prepare 直接复用上游
 * pi-durable `fitImage`（自带魔数嗅探）与 `DEFAULT_IMAGE_LIMITS`
 * （2000px / 4.5MB）。
 *
 * 失败哲学与上游 fitImage 的分歧点：fitImage 对坏图/不可 prepare 的图返回
 * omitted（coding-agent 转录路径——provider 会拒的图不能进转录毒化后续每次
 * 请求）；本通道是 judge 一次性 classifier 调用——剔除会让模型无图作答
 * （静默错答），回退原图让 provider 拒绝、产生可见失败更安全。
 */

import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { DEFAULT_IMAGE_LIMITS, type ImageLimits } from "@earendil-works/pi-durable/tools";

let configuredGetImagesProcessor: (() => Promise<unknown>) | undefined;
let configuredWarn: (msg: string) => void = (msg) => console.warn(msg);

export function configureJudgeImageUpstream(opts: {
    getImagesProcessor: () => Promise<unknown>;
    warn?: (msg: string) => void;
}): void {
    configuredGetImagesProcessor = opts.getImagesProcessor;
    if (opts.warn) configuredWarn = opts.warn;
}

/** 直连上游路径的缺省压缩档：直接引用上游常量（消除手写拷贝的漂移风险）。 */
export const UPSTREAM_IMAGE_LIMITS: ImageLimits = DEFAULT_IMAGE_LIMITS;

function toBase64String(data: string | Uint8Array): string {
    if (typeof data === "string") return data;
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64");
}

/**
 * 压缩单张发往上游的图片；失败/解码失败时原样返回。
 * 入参支持 base64 字符串或原始 Uint8Array（传入原始字节可跳过 Buffer → base64 → Buffer 双重编解码）。
 * 不返回 prepared 信号——judge 只关心「拿到的图能不能发」，
 * 坏图由 loadInputImageBytesAsync 的魔数校验拦截；prepare 失败罕见，回退原图直传
 * 与 image-gen compressForUpstream 行为一致（provider 大概率也会拒）。
 */
export async function compressImageForUpstream(
    image: { data: string | Uint8Array; mimeType: string },
    limits: ImageLimits = UPSTREAM_IMAGE_LIMITS,
): Promise<{ data: string; mimeType: string }> {
    try {
        if (!configuredGetImagesProcessor) {
            throw new Error("images processor not configured");
        }
        const processor = (await configuredGetImagesProcessor()) as Parameters<typeof fitImage>[3];
        // 不能直接传 Buffer：小 Buffer 落在 Node 内存池（共享 ArrayBuffer），
        // 而 pi-durable worker 路径的 bytes.slice() 对 Buffer 走 subarray 语义
        // （共享内存而非复制），转移池化 buffer 会被 structured clone 拒绝
        // （Cannot transfer object of unsupported type）——复制成独立 buffer 的
        // 普通 Uint8Array（与 compressForUpstream 同款）。
        const bytes = typeof image.data === "string"
            ? new Uint8Array(Buffer.from(image.data, "base64"))
            : new Uint8Array(image.data);
        const fitted = await fitImage(bytes, image.mimeType, limits, processor);
        if (fitted.kind === "omitted") {
            // fitImage 内部吞掉 prepare 异常、以 note 说明原因——回退原图前留痕
            //（旧实现经外层 catch 记 warn，换用上游后不能失去可观测性）
            configuredWarn(`[image-upstream] 图片不适配上游，原样直传: ${fitted.note}`);
            return { data: toBase64String(image.data), mimeType: image.mimeType };
        }
        return { data: fitted.image.data, mimeType: fitted.image.mimeType };
    } catch (error) {
        configuredWarn(
            `[image-upstream] 图片压缩失败，原样直传: ${error instanceof Error ? error.message : String(error)}`,
        );
        return { data: toBase64String(image.data), mimeType: image.mimeType };
    }
}
