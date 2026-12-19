/**
 * video-gen 扩展设置 REST 路由（GET / PUT /settings）。
 *
 * 保留全部既有校验与合并写语义：
 * - defaultProvider：空串 = 随机 / 已注册渠道 id（非空未注册拒绝）
 * - MiniMax 切片：Base URL http(s) 校验、默认模型枚举、默认分辨率与默认时长
 *   按所选模型的 supportedResolutions / durationRange 严格校验
 * - 密钥掩码：GET 回显 SECRET_FIELD_MASK（不回显明文）；PUT 收到掩码保留旧值
 * - 合并写：providers 与 minimax 切片做非数组对象判定，保留未知字段与其它渠道
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import {
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
} from "../../shared/model-selection.js";
import { getVideoProviders } from "./providers/index.js";
import {
    durationRange,
    MINIMAX_DEFAULT_BASE_URL,
    MINIMAX_DEFAULT_DURATION,
    MINIMAX_DEFAULT_MODEL,
    MINIMAX_DEFAULT_RESOLUTION,
    MINIMAX_MAX_DURATION,
    MINIMAX_MIN_DURATION,
    MINIMAX_MODELS,
    MINIMAX_RESOLUTIONS,
    resolveMiniMaxSettings,
    supportedResolutions,
} from "./providers/minimax.js";
import type { MiniMaxModel } from "./providers/minimax.js";
import { getDefaultProviderId, getProviderSettings } from "./types.js";

const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === "object" && !Array.isArray(value);
}

export interface VideoGenProviderOption {
    id: string;
    label: string;
    configured: boolean;
}

export interface VideoGenModelOption {
    value: string;
    isDefault: boolean;
    invalid?: boolean;
    supportedResolutions: string[];
    minDuration: number;
    maxDuration: number;
}

export interface VideoGenResolutionOption {
    value: string;
    isDefault: boolean;
    invalid?: boolean;
}

export interface VideoGenDurationOption {
    value: string;
    seconds?: number;
    isDefault: boolean;
    invalid?: boolean;
}

export interface VideoGenSettingsPayload {
    defaultProvider: string;
    defaultProviderInvalid: boolean;
    providers: VideoGenProviderOption[];
    minimax: {
        baseUrl: string;
        apiKey: string;
        defaultModel: string;
        defaultResolution: string;
        defaultDuration: string;
        aigcWatermark: boolean;
    };
    options: {
        models: VideoGenModelOption[];
        resolutions: VideoGenResolutionOption[];
        durations: VideoGenDurationOption[];
    };
    defaults: {
        baseUrl: string;
        model: string;
        resolution: string;
        duration: number;
    };
}

function buildVideoGenSettingsPayload(
    configApi: ExtensionContext["config"],
): VideoGenSettingsPayload {
    const settings = resolveMiniMaxSettings(getProviderSettings(configApi, "minimax"));
    const videoProviders = getVideoProviders();
    const defaultProvider = getDefaultProviderId(configApi) ?? "";
    const defaultProviderInvalid =
        Boolean(defaultProvider) && !videoProviders.some((p) => p.id === defaultProvider);

    const providers: VideoGenProviderOption[] = videoProviders.map((p) => ({
        id: p.id,
        label: p.label,
        configured: p.isConfigured(getProviderSettings(configApi, p.id)),
    }));

    const models: VideoGenModelOption[] = MINIMAX_MODELS.map((m) => {
        const range = durationRange(m);
        return {
            value: m,
            isDefault: m === MINIMAX_DEFAULT_MODEL,
            supportedResolutions: [...supportedResolutions(m)],
            minDuration: range.min,
            maxDuration: range.max,
        };
    });
    if (
        settings.defaultModel
        && !(MINIMAX_MODELS as readonly string[]).includes(settings.defaultModel)
    ) {
        models.push({
            value: settings.defaultModel,
            isDefault: false,
            invalid: true,
            supportedResolutions: [...MINIMAX_RESOLUTIONS],
            minDuration: MINIMAX_MIN_DURATION,
            maxDuration: MINIMAX_MAX_DURATION,
        });
    }

    const resolutions: VideoGenResolutionOption[] = MINIMAX_RESOLUTIONS.map((r) => ({
        value: r,
        isDefault: r === MINIMAX_DEFAULT_RESOLUTION,
    }));
    if (
        settings.defaultResolution
        && !(MINIMAX_RESOLUTIONS as readonly string[]).includes(settings.defaultResolution)
    ) {
        resolutions.push({
            value: settings.defaultResolution,
            isDefault: false,
            invalid: true,
        });
    }

    const durationValue = String(settings.defaultDuration);
    const durations: VideoGenDurationOption[] = Array.from(
        { length: MINIMAX_MAX_DURATION - MINIMAX_MIN_DURATION + 1 },
        (_, i) => {
            const seconds = i + MINIMAX_MIN_DURATION;
            return {
                value: String(seconds),
                seconds,
                isDefault: seconds === MINIMAX_DEFAULT_DURATION,
            };
        },
    );
    if (!durations.some((d) => d.value === durationValue)) {
        durations.push({
            value: durationValue,
            isDefault: false,
            invalid: true,
        });
    }

    return {
        defaultProvider,
        defaultProviderInvalid,
        providers,
        minimax: {
            baseUrl: settings.baseUrl,
            apiKey: maskSecret(settings.apiKey),
            defaultModel: settings.defaultModel,
            defaultResolution: settings.defaultResolution,
            defaultDuration: durationValue,
            aigcWatermark: settings.aigcWatermark,
        },
        options: {
            models,
            resolutions,
            durations,
        },
        defaults: {
            baseUrl: MINIMAX_DEFAULT_BASE_URL,
            model: MINIMAX_DEFAULT_MODEL,
            resolution: MINIMAX_DEFAULT_RESOLUTION,
            duration: MINIMAX_DEFAULT_DURATION,
        },
    };
}

export function createVideoGenSettingsRoutes(
    ctx: Pick<ExtensionContext, "config" | "log">,
): Hono {
    const app = new Hono();
    const { config: configApi, log } = ctx;

    app.get("/settings", (c: Context) => {
        return reply(c, buildVideoGenSettingsPayload(configApi));
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        // ── 默认渠道校验 ──
        if (typeof body.defaultProvider !== "string") {
            return fail(c, "defaultProvider 必须是字符串", 400);
        }
        const defaultProvider = body.defaultProvider.trim();
        const videoProviders = getVideoProviders();
        if (defaultProvider !== "" && !videoProviders.some((p) => p.id === defaultProvider)) {
            const ids = videoProviders.map((p) => p.id).join(" / ");
            return fail(c, `未知的视频提供商：${defaultProvider}。可用：${ids}。`, 400);
        }

        // ── MiniMax 配置校验 ──
        if (!isPlainObject(body.minimax)) {
            return fail(c, "minimax 配置必须是对象", 400);
        }
        const mm = body.minimax;
        if (typeof mm.apiKey !== "string") {
            return fail(c, "minimax.apiKey 必须是字符串", 400);
        }
        if (typeof mm.aigcWatermark !== "boolean") {
            return fail(c, "minimax.aigcWatermark 必须是布尔值", 400);
        }
        const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

        const baseUrl = str(mm.baseUrl);
        if (baseUrl && !HTTP_URL_PATTERN.test(baseUrl)) {
            return fail(c, "Base URL 必须以 http:// 或 https:// 开头的完整 URL", 400);
        }

        const model = str(mm.defaultModel) || MINIMAX_DEFAULT_MODEL;
        if (!(MINIMAX_MODELS as readonly string[]).includes(model)) {
            return fail(c, `默认模型必须是 ${MINIMAX_MODELS.join(" / ")}，收到：${model}`, 400);
        }
        const modelKey = model as MiniMaxModel;

        const resolution = str(mm.defaultResolution) || MINIMAX_DEFAULT_RESOLUTION;
        const validResolutions = supportedResolutions(modelKey);
        if (!validResolutions.includes(resolution)) {
            return fail(
                c,
                `${model} 不支持分辨率 ${resolution}（支持：${validResolutions.join(" / ")}）`,
                400,
            );
        }

        const rawDuration = mm.defaultDuration;
        let durationRaw: string;
        if (rawDuration === undefined || rawDuration === null) {
            durationRaw = "";
        } else if (typeof rawDuration === "number") {
            durationRaw = Number.isFinite(rawDuration) ? String(rawDuration) : "NaN";
        } else if (typeof rawDuration === "string") {
            durationRaw = rawDuration.trim();
        } else {
            return fail(c, "默认时长必须是整数秒数", 400);
        }
        const duration = durationRaw ? Number(durationRaw) : MINIMAX_DEFAULT_DURATION;
        const range = durationRange(modelKey);
        if (!Number.isInteger(duration) || duration < range.min || duration > range.max) {
            return fail(
                c,
                `${model} 支持 ${range.min}~${range.max} 秒，收到：${durationRaw || "(空)"}`,
                400,
            );
        }

        const aigcWatermark = mm.aigcWatermark;

        try {
            const storedApiKey = resolveMiniMaxSettings(getProviderSettings(configApi, "minimax")).apiKey;
            const apiKey = resolveMaskedSecret(mm.apiKey, storedApiKey);

            configApi.update((existing) => {
                const existingProviders = isPlainObject(existing.providers) ? existing.providers : {};
                const existingMinimax = isPlainObject(existingProviders.minimax)
                    ? existingProviders.minimax
                    : {};
                return {
                    ...existing,
                    defaultProvider,
                    providers: {
                        ...existingProviders,
                        minimax: {
                            ...existingMinimax,
                            baseUrl: baseUrl || MINIMAX_DEFAULT_BASE_URL,
                            apiKey,
                            defaultModel: model,
                            defaultResolution: resolution,
                            defaultDuration: duration,
                            aigcWatermark,
                        },
                    },
                };
            });
            return reply(c, buildVideoGenSettingsPayload(configApi));
        } catch (error) {
            log.error(
                `[video-gen] 设置保存失败: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
            return fail(c, "保存失败：写入扩展配置时发生意外错误，详见服务端日志", 500);
        }
    });

    return app;
}
