/**
 * open-code-review 扩展设置 REST 路由：
 * - GET  /vendor/status, POST /vendor/install, POST /vendor/check-update（复用 vendor-status-routes）
 * - GET  /settings
 * - PUT  /settings
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionModelsDomain } from "@seedagent/sdk";
import {
    listAuthorizedModelGroups,
    parseJsonBody,
    validateModelSelection,
    type ModelGroupOption,
} from "../../shared/model-selection.js";
import { parseModelRef } from "../../shared/model-ref.js";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatNpmVendorStatusText,
} from "../../shared/vendor-status-routes.js";
import {
    BATCH_DEFAULT_VALUE,
    BATCH_STRATEGIES,
    DEFAULT_CONCURRENCY,
    DEFAULT_TIMEOUT_MINUTES,
    MAX_CONCURRENCY,
    MAX_TIMEOUT_MINUTES,
    loadConfig,
    saveConfig,
    type OpenCodeReviewSaveInput,
} from "./config.js";
import {
    fetchOcrLatestVersion,
    installOcr,
    readOcrInstallStatus,
    type OcrInstallStatus,
} from "./installer.js";

export interface SettingsRoutesDeps {
    readonly installOcr?: () => Promise<{ version: string }>;
    readonly readStatus?: () => OcrInstallStatus;
    readonly fetchLatest?: () => Promise<string>;
    readonly saveConfigImpl?: (next: OpenCodeReviewSaveInput) => void;
    readonly models?: Pick<ExtensionModelsDomain, "listAuthorizedCatalog" | "listCatalog">;
}

const ocrStatusText = formatNpmVendorStatusText(
    "ocr 运行时",
    "ocr 运行时未安装到数据目录：点击下方「安装 / 更新依赖」从 npm registry 下载（约 55MB，需联网）。（若已设置 OCR_BIN，code_review 不受影响）",
);

const OCR_INSTALLING_TEXT =
    "ocr 运行时正在下载安装中（约 55MB，需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";

function parseOptionalPositiveInt(raw: unknown): number | undefined {
    if (raw === undefined || raw === null || raw === "") return undefined;
    const text = typeof raw === "string" ? raw.trim() : raw;
    if (text === "") return undefined;
    const n = typeof text === "number" ? text : typeof text === "string" ? Number(text) : Number.NaN;
    return Number.isInteger(n) && n >= 1 ? n : Number.NaN;
}

function parseOptionalText(raw: unknown): string {
    return typeof raw === "string" ? raw.trim() : "";
}

export interface OpenCodeReviewSettingsPayload {
    timeoutMinutes: number;
    useSessionModel: boolean;
    reviewModel: string;
    modelGroups: ModelGroupOption[];
    concurrency: number;
    maxGitProcs: string;
    maxTokens: string;
    maxTokensBudget: string;
    maxTools: string;
    budgetMinutes: string;
    exclude: string;
    ruleFile: string;
    noFilter: boolean;
    batch: string;
    noPlan: boolean;
    noDedup: boolean;
    noSummary: boolean;
    limits: {
        defaultTimeoutMinutes: number;
        maxTimeoutMinutes: number;
        defaultConcurrency: number;
        maxConcurrency: number;
    };
}

export function createOpenCodeReviewSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const app = new Hono();
    const readStatus = deps.readStatus ?? readOcrInstallStatus;
    const fetchLatest = deps.fetchLatest ?? (() => fetchOcrLatestVersion());
    const persist = deps.saveConfigImpl ?? saveConfig;
    const models = deps.models;

    const controller = createVendorInstallController<OcrInstallStatus, { version: string }>({
        title: "OpenCodeReview 运行时（ocr CLI）",
        readStatus,
        install: deps.installOcr ?? installOcr,
        fetchLatest,
        statusText: ocrStatusText,
        installingText: OCR_INSTALLING_TEXT,
        failPrefix: "ocr 安装失败",
        checkFailPrefix: "ocr 版本检查失败",
    });

    app.route("/", createVendorInstallRoutes(controller, "/vendor"));

    const buildPayload = async (): Promise<OpenCodeReviewSettingsPayload> => {
        const current = loadConfig();
        const prevRef = parseModelRef(current.reviewModel);
        const modelGroups = await listAuthorizedModelGroups(models, { type: "chat" });
        return {
            timeoutMinutes: current.timeoutMinutes,
            useSessionModel: !prevRef,
            reviewModel: prevRef ? `${prevRef.provider}/${prevRef.model}` : "",
            modelGroups,
            concurrency: current.concurrency,
            maxGitProcs: current.maxGitProcs !== undefined ? String(current.maxGitProcs) : "",
            maxTokens: current.maxTokens !== undefined ? String(current.maxTokens) : "",
            maxTokensBudget: current.maxTokensBudget !== undefined ? String(current.maxTokensBudget) : "",
            maxTools: current.maxTools !== undefined ? String(current.maxTools) : "",
            budgetMinutes: current.budgetMinutes !== undefined ? String(current.budgetMinutes) : "",
            exclude: current.exclude ?? "",
            ruleFile: current.ruleFile ?? "",
            noFilter: current.noFilter === true,
            batch: current.batch ?? BATCH_DEFAULT_VALUE,
            noPlan: current.noPlan === true,
            noDedup: current.noDedup === true,
            noSummary: current.noSummary === true,
            limits: {
                defaultTimeoutMinutes: DEFAULT_TIMEOUT_MINUTES,
                maxTimeoutMinutes: MAX_TIMEOUT_MINUTES,
                defaultConcurrency: DEFAULT_CONCURRENCY,
                maxConcurrency: MAX_CONCURRENCY,
            },
        };
    };

    app.get("/settings", async (c: Context) => {
        return reply(c, await buildPayload());
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const timeoutRaw = body.timeoutMinutes;
        const timeoutText = typeof timeoutRaw === "string" ? timeoutRaw.trim() : timeoutRaw;
        const timeoutMinutes =
            typeof timeoutText === "number"
                ? timeoutText
                : typeof timeoutText === "string" && timeoutText !== ""
                    ? Number(timeoutText)
                    : Number.NaN;
        if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1) {
            return fail(c, "超时（分钟）必须是正整数。", 400);
        }
        if (timeoutMinutes > MAX_TIMEOUT_MINUTES) {
            return fail(c, `超时（分钟）不能超过 ${MAX_TIMEOUT_MINUTES}。`, 400);
        }

        const boolFields = ["useSessionModel", "noFilter", "noPlan", "noDedup", "noSummary"] as const;
        for (const field of boolFields) {
            if (typeof body[field] !== "boolean") {
                return fail(c, `${field} 必须是布尔值`, 400);
            }
        }

        let reviewModel: string | null;
        if (!body.useSessionModel) {
            const selection = await validateModelSelection(
                body.reviewModel as string,
                parseModelRef(loadConfig().reviewModel),
                models,
                { type: "chat" },
            );
            if (!selection.ok) return fail(c, selection.message, 400);
            reviewModel = `${selection.provider}/${selection.model}`;
        } else {
            reviewModel = null;
        }

        const concurrency = parseOptionalPositiveInt(body.concurrency);
        if (Number.isNaN(concurrency)) {
            return fail(c, "并发数必须是正整数。", 400);
        }
        if (concurrency !== undefined && concurrency > MAX_CONCURRENCY) {
            return fail(c, `并发数不能超过 ${MAX_CONCURRENCY}。`, 400);
        }

        const optionalInts = [
            { key: "maxGitProcs" as const, raw: body.maxGitProcs, label: "Git 并发进程数" },
            { key: "maxTokens" as const, raw: body.maxTokens, label: "单组 token 上限" },
            { key: "maxTokensBudget" as const, raw: body.maxTokensBudget, label: "总 token 预算" },
            { key: "maxTools" as const, raw: body.maxTools, label: "工具轮数上限" },
            { key: "budgetMinutes" as const, raw: body.budgetMinutes, label: "审查预算（分钟）" },
        ];
        const intValues = {} as Record<(typeof optionalInts)[number]["key"], number | null>;
        for (const { key, raw, label } of optionalInts) {
            const parsedInt = parseOptionalPositiveInt(raw);
            if (Number.isNaN(parsedInt)) {
                return fail(c, `${label}必须是正整数，或留空使用默认。`, 400);
            }
            intValues[key] = parsedInt ?? null;
        }

        if (intValues.budgetMinutes != null && intValues.budgetMinutes > timeoutMinutes) {
            return fail(
                c,
                "审查预算（分钟）不能超过上方兑底超时，否则部分结果会在产出前被工具层终止。",
                400,
            );
        }

        const exclude = parseOptionalText(body.exclude);
        const ruleFile = parseOptionalText(body.ruleFile);

        const batchRaw = body.batch;
        let batch: string | null;
        if (batchRaw === undefined || batchRaw === null || batchRaw === "" || batchRaw === BATCH_DEFAULT_VALUE) {
            batch = null;
        } else if (typeof batchRaw === "string" && (BATCH_STRATEGIES as readonly string[]).includes(batchRaw)) {
            batch = batchRaw;
        } else {
            return fail(c, "批处理策略不合法。", 400);
        }

        try {
            persist({
                timeoutMinutes,
                reviewModel,
                concurrency: concurrency ?? DEFAULT_CONCURRENCY,
                maxGitProcs: intValues.maxGitProcs,
                maxTokens: intValues.maxTokens,
                maxTokensBudget: intValues.maxTokensBudget,
                maxTools: intValues.maxTools,
                budgetMinutes: intValues.budgetMinutes,
                exclude: exclude || null,
                ruleFile: ruleFile || null,
                noFilter: body.noFilter as boolean,
                batch,
                noPlan: body.noPlan as boolean,
                noDedup: body.noDedup as boolean,
                noSummary: body.noSummary as boolean,
            });
            return reply(c, await buildPayload());
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return fail(c, `写入配置失败: ${reason}`, 500);
        }
    });

    return app;
}
