/**
 * memory 扩展设置 REST 路由：
 * - GET  /vendor/status, POST /vendor/install, POST /vendor/check-update
 *   （复用 vendor-status-routes；install 前必须先调用 resetAllAgentCores() 释放 SQLite 句柄）
 * - GET  /settings
 * - PUT  /settings
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionModelsDomain } from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
    validateModelSelection,
    type ModelGroupOption,
} from "../../shared/model-selection.js";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatNpmVendorStatusText,
} from "../../shared/vendor-status-routes.js";
import {
    DEFAULT_EMBEDDING_DIMENSIONS,
    MAX_EVERY_N_CONVERSATIONS,
    MAX_IDLE_EVICT_MINUTES,
    MIN_EVERY_N_CONVERSATIONS,
    MIN_IDLE_EVICT_MINUTES,
    parseModelRef,
    readMemoryConfig,
    updateMemoryConfig,
    type MemoryRecallStrategy,
} from "./config.js";
import { getMemoryContext } from "./ctx.js";
import {
    fetchTdaiLatestVersion,
    installTdaiEngine,
    readTdaiInstallStatus,
    type TdaiInstallStatus,
} from "./installer.js";
import { resetAllAgentCores } from "./runtime.js";

export interface MemorySettingsRoutesDeps {
    readonly installEngine?: () => Promise<{ version: string }>;
    readonly readStatus?: () => TdaiInstallStatus;
    readonly fetchLatest?: () => Promise<string>;
    readonly onConfigSaved?: () => Promise<void> | void;
    readonly models?: Pick<ExtensionModelsDomain, "listAuthorizedCatalog" | "listCatalog">;
}

const baseStatusText = formatNpmVendorStatusText(
    "TencentDB Agent Memory",
    "记忆引擎未安装：当前仅启用白盒 Markdown 读写与本地降级检索。点击「安装 / 更新依赖」启用完整 L0/L1/L2/L3 自动沉淀与 FTS5/向量检索。",
);

function formatEngineStatus(status: TdaiInstallStatus, latest?: string): string {
    if (status.installed && status.healthy === false) {
        return "记忆引擎安装不完整或文件损坏——建议点击「安装 / 更新依赖」重新安装。";
    }
    return baseStatusText(status, latest);
}

const INSTALLING_TEXT =
    "正在安装 TencentDB Agent Memory 引擎依赖（含平台原生检索模块，需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";

function isValidHttpUrl(raw: string): boolean {
    if (!raw || /\s/.test(raw)) return false;
    try {
        const url = new URL(raw);
        return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
    } catch {
        return false;
    }
}

function parseIntField(
    raw: unknown,
    label: string,
    min: number,
    max: number,
): { ok: true; value: number } | { ok: false; message: string } {
    const val = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
    if (!Number.isFinite(val) || !Number.isInteger(val) || val < min || val > max) {
        return { ok: false, message: `${label}必须是 ${min}–${max} 的整数` };
    }
    return { ok: true, value: val };
}

export interface MemorySettingsPayload {
    enabled: boolean;
    injectContext: boolean;
    recallStrategy: MemoryRecallStrategy;
    everyNConversations: string;
    idleEvictMinutes: string;
    useSessionModel: boolean;
    memoryModel: string;
    modelGroups: ModelGroupOption[];
    embedding: {
        enabled: boolean;
        baseUrl: string;
        apiKey: string;
        model: string;
        dimensions: string;
        sendDimensions: boolean;
    };
    limits: {
        minEveryN: number;
        maxEveryN: number;
        minIdleEvict: number;
        maxIdleEvict: number;
        defaultEmbeddingDimensions: number;
    };
}

export function createMemorySettingsRoutes(deps: MemorySettingsRoutesDeps = {}): Hono {
    const app = new Hono();
    const readStatus = deps.readStatus ?? (() => readTdaiInstallStatus());
    const fetchLatest = deps.fetchLatest ?? (() => fetchTdaiLatestVersion());
    const onConfigSaved = deps.onConfigSaved ?? (() => resetAllAgentCores());
    const resolveModels = () => deps.models ?? getMemoryContext().models;

    const controller = createVendorInstallController<TdaiInstallStatus, { version: string }>({
        title: "记忆引擎（TencentDB Agent Memory）",
        readStatus,
        install: async () => {
            // 先释放运行中的 TdaiCore 句柄，再安装/重命名 node_modules（避免 Windows rename EPERM/EBUSY）
            await onConfigSaved();
            return (deps.installEngine ?? (() => installTdaiEngine()))();
        },
        fetchLatest,
        statusText: formatEngineStatus,
        installingText: INSTALLING_TEXT,
        failPrefix: "记忆引擎安装失败",
        checkFailPrefix: "记忆引擎版本检查失败",
    });

    app.route("/", createVendorInstallRoutes(controller, "/vendor"));

    const buildPayload = async (): Promise<MemorySettingsPayload> => {
        const config = readMemoryConfig();
        const ref = parseModelRef(config.memoryModel);
        const modelGroups = await listAuthorizedModelGroups(resolveModels(), { type: "chat" });
        return {
            enabled: config.enabled,
            injectContext: config.injectContext,
            recallStrategy: config.recallStrategy,
            everyNConversations: String(config.everyNConversations),
            idleEvictMinutes: String(config.idleEvictMinutes),
            useSessionModel: ref === undefined,
            memoryModel: ref ? `${ref.provider}/${ref.modelId}` : "",
            modelGroups,
            embedding: {
                enabled: config.embedding.enabled,
                baseUrl: config.embedding.baseUrl,
                apiKey: maskSecret(config.embedding.apiKey),
                model: config.embedding.model,
                dimensions: String(config.embedding.dimensions),
                sendDimensions: config.embedding.sendDimensions,
            },
            limits: {
                minEveryN: MIN_EVERY_N_CONVERSATIONS,
                maxEveryN: MAX_EVERY_N_CONVERSATIONS,
                minIdleEvict: MIN_IDLE_EVICT_MINUTES,
                maxIdleEvict: MAX_IDLE_EVICT_MINUTES,
                defaultEmbeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
            },
        };
    };

    app.get("/settings", async (c: Context) => {
        try {
            return reply(c, await buildPayload());
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            getMemoryContext().log.error(`[memory] 设置读取失败: ${msg}`);
            return fail(c, `读取记忆设置失败：${msg}`, 500);
        }
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        if (typeof body.enabled !== "boolean") {
            return fail(c, "enabled 必须是布尔值", 400);
        }
        if (typeof body.injectContext !== "boolean") {
            return fail(c, "injectContext 必须是布尔值", 400);
        }
        if (typeof body.useSessionModel !== "boolean") {
            return fail(c, "使用当前 session 模型必须是布尔值", 400);
        }

        if (typeof body.recallStrategy !== "string" || !body.recallStrategy.trim()) {
            return fail(c, "recallStrategy 必须是非空字符串", 400);
        }
        const effectiveStrategy = body.recallStrategy.trim();
        if (effectiveStrategy !== "keyword" && effectiveStrategy !== "hybrid" && effectiveStrategy !== "embedding") {
            return fail(c, `非法检索策略：${effectiveStrategy}`, 400);
        }
        const recallStrategy: MemoryRecallStrategy = effectiveStrategy;

        const everyNRes = parseIntField(
            body.everyNConversations,
            "L1 提炼触发间隔",
            MIN_EVERY_N_CONVERSATIONS,
            MAX_EVERY_N_CONVERSATIONS,
        );
        if (!everyNRes.ok) return fail(c, everyNRes.message, 400);

        const idleRes = parseIntField(
            body.idleEvictMinutes,
            "空闲内存回收时间",
            MIN_IDLE_EVICT_MINUTES,
            MAX_IDLE_EVICT_MINUTES,
        );
        if (!idleRes.ok) return fail(c, idleRes.message, 400);

        if (
            body.embedding === null
            || typeof body.embedding !== "object"
            || Array.isArray(body.embedding)
        ) {
            return fail(c, "embedding 配置必须是对象", 400);
        }
        const embBody = body.embedding as Record<string, unknown>;
        if (typeof embBody.enabled !== "boolean") {
            return fail(c, "embedding.enabled 必须是布尔值", 400);
        }
        const embeddingEnabled = embBody.enabled;

        if ((recallStrategy === "hybrid" || recallStrategy === "embedding") && !embeddingEnabled) {
            return fail(c, "选择混合或纯向量检索策略时，必须先启用并配置远程 Embedding 服务", 400);
        }

        try {
            let memoryModel = "";
            if (!body.useSessionModel) {
                const prevRef = parseModelRef(readMemoryConfig().memoryModel);
                const selection = await validateModelSelection(
                    body.memoryModel as string,
                    prevRef ? { provider: prevRef.provider, model: prevRef.modelId } : undefined,
                    resolveModels(),
                    { type: "chat" },
                );
                if (!selection.ok) return fail(c, selection.message, 400);
                memoryModel = `${selection.provider}/${selection.model}`;
            }

            // 关闭 Embedding 时仅置 enabled=false，保留已配置的凭据与维度（便于随时复开）
            let embeddingPatch: {
                enabled: boolean;
                baseUrl?: string;
                apiKey?: string;
                model?: string;
                dimensions?: number;
                sendDimensions?: boolean;
            } = { enabled: false };

            if (embeddingEnabled) {
                if (typeof embBody.apiKey !== "string") {
                    return fail(c, "embedding.apiKey 必须是字符串", 400);
                }
                if (typeof embBody.sendDimensions !== "boolean") {
                    return fail(c, "embedding.sendDimensions 必须是布尔值", 400);
                }
                const embeddingBaseUrl = typeof embBody.baseUrl === "string" ? embBody.baseUrl.trim() : "";
                const embeddingApiKey = resolveMaskedSecret(embBody.apiKey, readMemoryConfig().embedding.apiKey);
                const embeddingModel = typeof embBody.model === "string" ? embBody.model.trim() : "";
                const embeddingSendDimensions = embBody.sendDimensions;

                if (!embeddingBaseUrl || !embeddingApiKey || !embeddingModel) {
                    return fail(c, "启用远程 Embedding 时必须填写 Base URL、API Key 与模型名", 400);
                }
                if (!isValidHttpUrl(embeddingBaseUrl)) {
                    return fail(c, "Embedding Base URL 必须是以 http:// 或 https:// 开头的完整 URL", 400);
                }
                const dimRes = parseIntField(embBody.dimensions, "向量维度", 64, 8192);
                if (!dimRes.ok) return fail(c, dimRes.message, 400);

                embeddingPatch = {
                    enabled: true,
                    baseUrl: embeddingBaseUrl,
                    apiKey: embeddingApiKey,
                    model: embeddingModel,
                    dimensions: dimRes.value,
                    sendDimensions: embeddingSendDimensions,
                };
            }

            updateMemoryConfig({
                enabled: body.enabled,
                injectContext: body.injectContext,
                memoryModel,
                recallStrategy,
                everyNConversations: everyNRes.value,
                idleEvictMinutes: idleRes.value,
                embedding: embeddingPatch,
            });

            await onConfigSaved();
            return reply(c, await buildPayload());
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            getMemoryContext().log.error(`[memory] 设置保存失败: ${error instanceof Error ? (error.stack ?? msg) : msg}`);
            return fail(c, `保存记忆设置失败：${msg}`, 500);
        }
    });

    return app;
}
