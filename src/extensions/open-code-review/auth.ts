// src/extensions/open-code-review/auth.ts
import type { Api, AuthResult, Model } from "@earendil-works/pi-ai";

export class OcrModelError extends Error {
    override readonly name = "OcrModelError";
}

/**
 * ocr 的 extra_headers 保留头（resolver.go:844）：由 ocr 自己的 auth/content-type
 * 机制管理，透传会被 ParseExtraHeaders 直接拒绝，必须先跳过。
 * 导出供 runner.ts 序列化侧复用，保持单一真相。
 */
export const OCR_RESERVED_HEADERS = new Set(["authorization", "x-api-key", "content-type", "user-agent"]);

export interface OcrAuth {
    /** OCR_LLM_URL；auth 未给时回退模型自带的 baseUrl，再无则不设。 */
    readonly llmUrl?: string;
    /** OCR_LLM_TOKEN。 */
    readonly llmToken?: string;
    /**
     * 附加 HTTP 头（provider 的自定义请求头，如网关的 x-refresh-token），
     * 序列化进 OCR_LLM_EXTRA_HEADERS 随 ocr 每个请求发送；保留头与空值已过滤。
     */
    readonly extraHeaders?: Record<string, string>;
    /** 凭据解析出的附加环境变量（如自定义网关要求），一并注入子进程。 */
    readonly extraEnv?: Record<string, string>;
    /** 模型走 anthropic 协议族时为 true → OCR_USE_ANTHROPIC=1，否则显式 0（ocr 默认 true，OpenAI 模型不可依赖默认）。 */
    readonly useAnthropic: boolean;
}

/**
 * 为当前会话模型解析 ocr 需要的 endpoint + 凭据 + 附加头（直消费 Models.getAuth）。
 * 模型对象由调用方从会话上下文取得，本函数只负责凭据解析。
 * 凭据只经返回值进入子进程环境变量；禁止写日志/上下文/异常消息。
 */
export async function resolveOcrAuth(
    models: { readonly getAuth: (model: Model<Api>) => Promise<AuthResult | undefined> },
    model: Model<Api>,
): Promise<OcrAuth> {
    let result: AuthResult | undefined;
    try {
        result = await models.getAuth(model);
    } catch (error) {
        // 只透出 getAuth 自己的错误描述，不透出凭据本体
        const message = error instanceof Error ? error.message : String(error);
        throw new OcrModelError(`解析当前会话模型凭据失败: ${message}`);
    }
    if (!result) {
        throw new OcrModelError("解析当前会话模型凭据失败: provider 凭据未配置");
    }
    // F03 keyless（authMode: none）provider 的 apiKey 是 pi-ai 占位符 "keyless"，不是真实凭据；
    // 绝不能把它当作 OCR_LLM_TOKEN 拼成 Authorization: Bearer keyless。
    if (result.source === "keyless") {
        throw new OcrModelError(
            "当前会话模型使用无鉴权（authMode: none）provider，ocr 集成需要 token 型凭据；请切换到带 API Key 的模型后重试",
        );
    }
    const { auth, env } = result;
    // URL 取值顺序：auth resolution 显式 baseUrl 优先，回退模型自带的 baseUrl（自定义 provider 常挂在模型上）
    const llmUrl = auth.baseUrl ?? (model as { baseUrl?: string }).baseUrl;
    // headers 型认证（apiKey 为空且仅 headers 携带凭据）无法完整构造 ocr 三件套（url+token+model），
    // 必须显式失败；apiKey 与 headers 并存（如 API Key + 网关刷新令牌）则走 token + extra_headers 双通道
    const hasHeaderOnlyAuth =
        auth.apiKey === undefined &&
        auth.headers !== undefined &&
        Object.values(auth.headers).some((v) => v !== null);
    if (hasHeaderOnlyAuth) {
        throw new OcrModelError(
            "当前会话模型使用 headers 型认证，ocr 集成暂不支持（需要 token 型凭据）；请切换到 token 型 provider 的模型后重试",
        );
    }
    // 附加请求头：滤 null/空值与 ocr 保留头（token 由 OCR_LLM_TOKEN 走专用通道，ocr 自行生成 Authorization）
    const extraHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(auth.headers ?? {})) {
        if (value === null || value.trim() === "") continue;
        if (OCR_RESERVED_HEADERS.has(key.toLowerCase())) continue;
        extraHeaders[key] = value;
    }
    // pi-ai KnownApi 含 "anthropic-messages"；用 includes 覆盖未来 anthropic_* 变体
    const api = String(model.api ?? "");
    return {
        llmUrl,
        llmToken: auth.apiKey,
        extraHeaders: Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
        extraEnv: env,
        useAnthropic: api.includes("anthropic"),
    };
}
