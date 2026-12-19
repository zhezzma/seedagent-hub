/**
 * image-gen 的 ImageModel 构造（纯函数，便于测试）。
 *
 * 治本背景：扩展曾把注入条目塞进 provider 的 getAllModels()（目录注入），
 * 而 GET /api/models 全量序列化该数组——用户在 models.json 里把同 id 模型设为
 * 生图类型时会得到两条同 id 条目，管理页 v-for :key 撞车出幽灵卡片。
 * 现在扩展只挂 generateImages 能力、不注入目录；生图调用方（dispatchGenerate）
 * 用本函数自持构造 ImageModel 传入 Models.generateImages——该入口只校验
 * model.type / 按 model.provider 查注册表，不依赖目录条目。
 *
 * baseUrl 双级解析（对齐旧 getApiConfig 与装饰器期行为）：provider 级优先，
 * 缺省回落任一模型级 baseUrl，尾斜杠归一化。
 */

import type { ImageApi, ImageModel, Provider } from "@earendil-works/pi-ai";
import type { ImageModelEntry } from "./images-adapters.js";

/**
 * @param entry 扩展注册的 image 模型条目（findRegisteredImageEntry 查回）
 * @param provider pi-ai provider（Models.getProvider 查回，ModelBridge 目录中的注册条目）
 * @returns 构造好的 ImageModel；无 baseUrl（provider 级与模型级均缺）时 undefined，
 *   由调用方负责报错提示。
 */
export function buildImageModel(entry: ImageModelEntry, provider: Provider): ImageModel<ImageApi> | undefined {
    const providerBaseUrl: string | undefined = (
        provider.baseUrl ?? provider.getModels().find((m) => m.baseUrl)?.baseUrl
    )?.replace(/\/$/, "");
    if (!providerBaseUrl) return undefined;
    return {
        type: "image",
        id: entry.id,
        name: entry.id,
        api: entry.api,
        provider: provider.id,
        baseUrl: providerBaseUrl,
        input: entry.editable ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        output: ["image"],
    };
}
