/**
 * key-rotator 设置 REST 路由（替换原 A2UI settings-form.ts）：
 * - GET /settings：返回可轮询 provider 列表、损坏/不可读标记、配置上限与脱敏 key 状态
 * - PUT /settings：校验并保存（保留损坏保护锁、models.json 不可读 fail-closed 锁、
 *   陈旧清理、不可见字符清洗、禁止 `!` 命令式 key、按 key 值合并保留禁用状态）
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionModelsDomain } from "@seedagent/sdk";
import { compareProviderIds, parseJsonBody } from "../../shared/model-selection.js";
import {
    DEFAULT_FIXED_MINUTES,
    getProviderConfig,
    MAX_FIXED_MINUTES,
    MAX_KEY_LENGTH,
    MAX_KEYS_PER_PROVIDER,
    MAX_MATCH_TEXT_LENGTH,
    MAX_PROVIDERS,
    MIN_FIXED_MINUTES,
    stripInvisibleChars,
    type AutoDisableConfig,
    type KeyRotatorConfigShape,
    type ProviderRotationConfig,
} from "./config.js";
import { getKeyRotatorRuntime } from "./runtime.js";

export interface KeyStatusSummary {
    masked: string;
    disabled: boolean;
    recoverAt: number | null;
    statusText: string;
}

export interface ProviderSettingsEntry {
    id: string;
    keys: string;
    strategy: "round-robin" | "random";
    matchText: string;
    recover: "fixed" | "until-midnight";
    fixedMinutes: number;
    keyStatuses: KeyStatusSummary[];
}

export interface KeyRotatorSettingsPayload {
    corrupted: boolean;
    modelsReadable: boolean;
    providers: ProviderSettingsEntry[];
    limits: {
        maxProviders: number;
        maxKeysPerProvider: number;
        maxKeyLength: number;
        maxMatchTextLength: number;
        minFixedMinutes: number;
        maxFixedMinutes: number;
        defaultFixedMinutes: number;
    };
}

/** models.json 中 apiKey 非空的 provider 才能通过 credential 层注入轮询 key。
 *  返回 readable=false 表示文件不可读（与「可读但无合格 provider」是两种语义：
 *  前者 PUT 需 fail-closed 防误清空，后者应照常执行陈旧清理）。解析失败容错。 */
function listRotationCapableProviders(
    readProviderConfigs?: Pick<ExtensionModelsDomain, "readProviderConfigs">["readProviderConfigs"],
): { providers: string[]; readable: boolean } {
    if (!readProviderConfigs) return { providers: [], readable: false };
    let snapshot: { readable: boolean; providers: Record<string, { authMode?: string; hasApiKey: boolean }> };
    try {
        snapshot = readProviderConfigs();
    } catch {
        return { providers: [], readable: false };
    }
    if (!snapshot.readable) return { providers: [], readable: false };
    const providerMap = snapshot.providers ?? {};
    return {
        providers: Object.keys(providerMap)
            .filter((id) => {
                // 含 / 或 ~ 的 id、原型成员名与保留字直接排除（与 config.ts 消毒层保持同一黑名单）。
                if (id.includes("/") || id.includes("~")) return false;
                if (id === "__proto__" || id === "constructor" || id === "prototype") return false;
                if (id === "selectedProvider") return false;
                const providerObj = providerMap[id];
                // 无鉴权（authMode === "none"）的 provider 不支持配置轮询 key。
                if (providerObj?.authMode === "none") return false;
                // 空串与纯数字索引 id（误写成数组的畸形配置）排除。
                if (id.length === 0 || /^\d+$/.test(id)) return false;
                return Boolean(providerObj?.hasApiKey);
            })
            .sort(compareProviderIds),
        readable: true,
    };
}

function formatRecoverTime(recoverAt: number): string {
    return new Date(recoverAt).toLocaleString();
}

/** key 摘要脱敏：仅长 key（>12 字符）保留首尾各 4 位，否则只保留首位。 */
function maskKey(key: string): string {
    if (key.length > 12) return `${key.slice(0, 4)}****${key.slice(-4)}`;
    if (key.length > 1) return `${key.slice(0, 1)}****`;
    return "****";
}

function buildPayload(
    readProviderConfigs?: Pick<ExtensionModelsDomain, "readProviderConfigs">["readProviderConfigs"],
): KeyRotatorSettingsPayload {
    const { providers: providerIds, readable } = listRotationCapableProviders(readProviderConfigs);
    const runtime = getKeyRotatorRuntime();
    // The explicit corrupted flag is a display-only error state, never used for rotation or save.
    let shape: KeyRotatorConfigShape;
    try { shape = runtime.config.get(); } catch { shape = { providers: {} }; }
    const corrupted = runtime.config.isCorrupted();

    const providers: ProviderSettingsEntry[] = providerIds.map((providerId) => {
        const providerConfig = getProviderConfig(shape.providers, providerId);
        const policy = providerConfig?.autoDisable;
        const keyStatuses: KeyStatusSummary[] = (providerConfig?.keys ?? []).map((entry) => {
            const masked = maskKey(entry.key);
            const statusText = entry.disabled
                ? `${masked}（${entry.recoverAt !== null ? `禁用，恢复于 ${formatRecoverTime(entry.recoverAt)}` : "手动禁用，无自动恢复时间"}）`
                : `${masked}（启用中）`;
            return {
                masked,
                disabled: entry.disabled,
                recoverAt: entry.recoverAt,
                statusText,
            };
        });
        return {
            id: providerId,
            // 有意明文回显：按 key 值合并保留禁用状态的保存语义依赖完整 key。
            keys: providerConfig?.keys.map((entry) => entry.key).join(",") ?? "",
            strategy: providerConfig?.strategy ?? "round-robin",
            matchText: policy?.matchText ?? "",
            recover: policy?.recover ?? "until-midnight",
            fixedMinutes: policy?.fixedMinutes ?? DEFAULT_FIXED_MINUTES,
            keyStatuses,
        };
    });

    return {
        corrupted,
        modelsReadable: readable,
        providers,
        limits: {
            maxProviders: MAX_PROVIDERS,
            maxKeysPerProvider: MAX_KEYS_PER_PROVIDER,
            maxKeyLength: MAX_KEY_LENGTH,
            maxMatchTextLength: MAX_MATCH_TEXT_LENGTH,
            minFixedMinutes: MIN_FIXED_MINUTES,
            maxFixedMinutes: MAX_FIXED_MINUTES,
            defaultFixedMinutes: DEFAULT_FIXED_MINUTES,
        },
    };
}

export function createKeyRotatorSettingsRoutes(
    readProviderConfigs?: Pick<ExtensionModelsDomain, "readProviderConfigs">["readProviderConfigs"],
): Hono {
    const app = new Hono();

    app.get("/settings", (c: Context) => {
        return reply(c, buildPayload(readProviderConfigs));
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        const submittedProviders = parsed.body.providers;
        if (!submittedProviders || typeof submittedProviders !== "object" || Array.isArray(submittedProviders)) {
            return fail(c, "providers 必须是对象", 400);
        }

        const runtime = getKeyRotatorRuntime();
        let currentShape: KeyRotatorConfigShape;
        try { currentShape = runtime.config.get(); } catch {
            return fail(
                c,
                "当前 <DATA_DIR>/extension-data/key-rotator/key-rotator.json 配置文件损坏或无法读取，为保护已有 API Key 已拒绝覆盖保存，请先手动修复配置文件",
                409,
            );
        }

        const shape: KeyRotatorConfigShape = { providers: { ...currentShape.providers } };
        const { providers: knownProviders, readable } = listRotationCapableProviders(readProviderConfigs);
        // models.json 不可读时一律拒绝保存（fail-closed）
        if (!readable) {
            return fail(c, "无法读取 models.json 中的提供商列表，已拒绝保存", 409);
        }

        // 清理陈旧 entry：provider 已从 models.json 移除（或切换为 authMode:"none" / 清空 apiKey）后清理旧配置。
        for (const existingId of Object.keys(shape.providers)) {
            if (!knownProviders.includes(existingId)) delete shape.providers[existingId];
        }

        for (const [providerId, raw] of Object.entries(submittedProviders as Record<string, unknown>)) {
            if (!knownProviders.includes(providerId)) continue;
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                return fail(c, `${providerId} 的配置必须是对象`, 400);
            }
            const card = raw as Record<string, unknown>;

            if (typeof card.keys !== "string") {
                return fail(c, `${providerId} 的 keys 必须是逗号分隔的字符串`, 400);
            }
            const keys = [
                ...new Set(
                    card.keys
                        .split(/[,;，；\s]+/)
                        .map((key) => stripInvisibleChars(key.trim()))
                        .filter((key) => key.length > 0),
                ),
            ];
            if (keys.length > MAX_KEYS_PER_PROVIDER) {
                return fail(c, `${providerId} 的 keys 最多 ${MAX_KEYS_PER_PROVIDER} 个`, 400);
            }
            if (keys.some((key) => key.length > MAX_KEY_LENGTH)) {
                return fail(c, `${providerId} 存在超过 ${MAX_KEY_LENGTH} 字符的 key`, 400);
            }

            if (keys.length === 0) {
                delete shape.providers[providerId];
                continue;
            }
            const commandStyle = keys.find((key) => key.startsWith("!"));
            if (commandStyle) {
                return fail(c, `${providerId} 的 key 不支持 "!" 开头的命令式写法：${maskKey(commandStyle)}`, 400);
            }

            const previous = getProviderConfig(shape.providers, providerId);
            const rawStrategy = card.strategy;
            if (rawStrategy !== undefined && rawStrategy !== "round-robin" && rawStrategy !== "random") {
                return fail(c, `${providerId} 的 strategy 必须是 round-robin 或 random`, 400);
            }
            const strategy = rawStrategy ?? "round-robin";

            let autoDisable: AutoDisableConfig | undefined;
            const matchText = card.matchText == null ? "" : stripInvisibleChars(String(card.matchText).trim());
            if (matchText.length > MAX_MATCH_TEXT_LENGTH) {
                return fail(c, `${providerId} 的 matchText 不能超过 ${MAX_MATCH_TEXT_LENGTH} 字符`, 400);
            }
            if (matchText.length > 0) {
                const rawRecover = card.recover;
                if (rawRecover !== undefined && rawRecover !== "fixed" && rawRecover !== "until-midnight") {
                    return fail(c, `${providerId} 的 recover 必须是 fixed 或 until-midnight`, 400);
                }
                const recover = rawRecover ?? "until-midnight";
                const rawMinutes = card.fixedMinutes;
                const text = Array.isArray(rawMinutes) ? "" : String(rawMinutes ?? "").trim();
                const parsedMinutes = typeof rawMinutes === "number" ? rawMinutes : Number(text);
                const invalid =
                    text === "" ||
                    !Number.isFinite(parsedMinutes) ||
                    parsedMinutes < MIN_FIXED_MINUTES ||
                    parsedMinutes > MAX_FIXED_MINUTES;
                if (recover === "fixed" && invalid) {
                    return fail(
                        c,
                        `${providerId} 的 fixedMinutes 必须是 ${MIN_FIXED_MINUTES}～${MAX_FIXED_MINUTES} 之间的数字`,
                        400,
                    );
                }
                autoDisable = {
                    matchText,
                    recover,
                    fixedMinutes: invalid ? DEFAULT_FIXED_MINUTES : parsedMinutes,
                };
            }

            const next: ProviderRotationConfig = {
                strategy,
                keys: [],
                ...(autoDisable ? { autoDisable } : {}),
            };
            // 按 key 值合并：保留已有 key 的禁用状态，顺序跟随新输入。
            next.keys = keys.map((key) => {
                const existing = previous?.keys.find((entry) => entry.key === key);
                return existing ?? { key, disabled: false, recoverAt: null };
            });
            shape.providers[providerId] = next;
        }

        try {
            if (Object.keys(shape.providers).length > MAX_PROVIDERS) {
                return fail(c, `最多支持 ${MAX_PROVIDERS} 个提供商的轮询配置`, 400);
            }
            runtime.config.save(shape);
        } catch (error) {
            return fail(c, "凭据存储不可用，未确认保存成功", 503);
        }

        return reply(c, buildPayload(readProviderConfigs));
    });

    return app;
}
