// src/extensions/open-code-review/index.ts
import { Type } from "typebox";
import { defineExtension, defineTool, type Extension, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { dirname } from "node:path";
import type { Api, AuthResult, Model } from "@earendil-works/pi-ai";
import {
    definePlugin,
    type ExtensionActivation,
    type ExtensionContext,
    type ExtensionModelsDomain,
} from "@seedagent/sdk";
import { configureVendorInstall } from "../../shared/vendor-install.js";
import { configureOcrConfig, loadConfig } from "./config.js";
import { OcrModelError, resolveOcrAuth, type OcrAuth } from "./auth.js";
import { configureOcrInstaller } from "./installer.js";
import { OcrRunError, resolveOcrLauncher, runOcr, type OcrLauncher, type SpawnImpl } from "./runner.js";
import { formatOcrOutput } from "./output.js";
import { createOpenCodeReviewSettingsRoutes } from "./settings-routes.js";

let configuredModels: Pick<ExtensionModelsDomain, "getModel" | "getAuth"> | undefined;

/**
 * open-code-review 扩展（pi-durable 官方形态，T11-B 复活）。
 *
 * code_review 工具官方 defineTool 直出（execute(args, api, context)）；会话闭包
 * 语义（契约基准 = 迁移前实现）全部 execute 期延迟解析：
 *   - 审查模型默认 = 当前会话模型：api.agent(context) 的 model ref → ModelBridge
 *     解析（每次执行现取，运行中 /model 切换即时生效，与 agent 同一模型零配置）；
 *     扩展设置面板可显式指定 reviewModel（"provider/model"）覆盖会话模型；
 *   - 凭据 = ModelBridge.models.getAuth（resolveOcrAuth 直消费）；
 *   - 审查力度 effort 自动跟随会话思考程度（api.agent().thinkingLevel）；
 *   - cwd = params.path（必填，schema 校验非空白，不再回退会话工作目录）；
 *   - signal = context.abortSignal；流式进度 = api.output / api.details。
 *
 * deps 参数为扩展内部测试缝（launcher/spawnImpl/模型解析注入），生产零参调用。
 *
 * 技能注册：技能在 <ext>/skills/<name>/SKILL.md，由 ResourceLayer 扩展技能层
 * 静态发现（旧 appendSkillPaths 的 durable 对位）。不放扩展根目录的原因见
 * 迁移前注释：UI 技能面板只扫扩展根直接子项，根 SKILL.md 会作为 extension-skill
 * 出现在面板且开关直接映射 disabledExtensions——误关技能等于关整个扩展。
 */
export interface CodeReviewToolDeps {
    /** 覆盖审查模型解析（测试注入；缺省 = 配置 reviewModel 优先，否则 api.agent + ModelBridge）。 */
    readonly resolveModel?: () => Promise<Model<Api> | undefined>;
    /** 覆盖凭据解析（测试注入；缺省 ModelBridge.models.getAuth）。 */
    readonly resolveAuth?: (model: Model<Api>) => Promise<AuthResult | undefined>;
    /** 覆盖会话思考程度读取（测试注入；缺省 api.agent().thinkingLevel）。 */
    readonly resolveThinkingLevel?: () => Promise<string | undefined>;
    readonly launcher?: OcrLauncher;
    /** 覆盖 launcher 解析函数：返回 undefined 表示「找不到 ocr」，让缺失分支可确定性触发（不依赖真实安装状态）。 */
    readonly launcherResolver?: () => OcrLauncher | undefined;
    readonly spawnImpl?: SpawnImpl;
}

/** 工具层错误返回：isError 形态沿用 subagents 模式（宿主 interactive-turn 依 isError 判定等待态；
 *  UI 错误样式只在 execute throw 时产生，这里靠文本语义传达，两形态并存是有意取舍）。 */
function errorResult(
    text: string,
    details: Record<string, unknown> = {},
) {
    return {
        output: [{ type: "text" as const, text }],
        details: details as never,
        isError: true,
    };
}

/** 进度滚动窗口大小：执行期间已见进度行只保留最近 N 条（对齐 subagents 流式 update 瘦身原则）。 */
const PROGRESS_TAIL_MAX = 20;

/** code_review 参数 schema：只暴露「确定审查内容」的参数（范围/提交/业务上下文）；
 *  审查力度（effort）自动跟随会话思考程度，性能调优类参数用 ocr 自身默认。 */
const codeReviewParams = Type.Object({
    mode: Type.Union([Type.Literal("review"), Type.Literal("scan")], {
        description: "review=审查未提交改动（git diff）；scan=全量/整目录审计",
    }),
    path: Type.String({
        minLength: 1,
        pattern: "\\S",
        description: "目标 git 仓库目录（必填，建议仓库根）。",
    }),
    scanPath: Type.Optional(
        Type.String({
            description:
                '仅 scan 生效：仓库内相对路径清单（逗号分隔，如 "src,lib"），透传 --path 限定范围；不填扫整个仓库。',
        }),
    ),
    commit: Type.Optional(
        Type.String({
            description:
                '仅 review 生效：单个 commit hash/tag（如 "HEAD" 审核最后一个提交），透传 --commit，审该提交与父提交差异；与 from/to 互斥。',
        }),
    ),
    from: Type.Optional(
        Type.String({ description: '仅 review 生效：范围起点 ref（如 "main"），需与 to 成对；与 commit 互斥。' }),
    ),
    to: Type.Optional(
        Type.String({ description: '仅 review 生效：范围终点 ref（如 "feature-x"），需与 from 成对；与 commit 互斥。' }),
    ),
    background: Type.Optional(
        Type.String({
            description:
                "需求/业务上下文文本，引导审查关注点（如“本次改动是给登录接口加限流”）。有明确业务背景时建议提供。",
        }),
    ),
});

/**
 * 会话思考程度 → ocr 审查力度：agent 思考越深，审查越深入。
 * ocr effort 只有 low|medium|high 三档；off/未知不传（用 ocr 默认 medium）。
 * 参数放宽为 string：会话各层的 thinkingLevel 类型宽窄不一（有的含 "off"）。
 */
export function effortFromThinkingLevel(level: string | undefined): "low" | "medium" | "high" | undefined {
    switch (level) {
        case "minimal":
        case "low":
            return "low";
        case "medium":
            return "medium";
        case "high":
        case "xhigh":
        case "max":
            return "high";
        default:
            return undefined;
    }
}

/**
 * code_review 工具（官方 defineTool 直出）：deps 为测试注入缝，生产零参调用。
 */
export function createCodeReviewTool(deps: CodeReviewToolDeps = {}): ToolRegistration<typeof codeReviewParams> {
    return defineTool({
        name: "code_review",
        deferred: true,
        description:
            "AI 代码审查工具。所有代码审核场景一律优先使用：主人要求审查或检查代码时、改动交付前自查时。可审查工作区未提交改动、指定提交、分支区间差异，也可审计整个代码库。",
        parameters: codeReviewParams,
        // 1.11.0 subject 声明：codemode 嵌套调用 details.calls 显示作用对象（审查模式 + 目标仓库）
        subject: (args: { mode: string; path: string }) => ({
            mode: args.mode,
            path: args.path,
        }),
        async execute(params, api: ToolExecutionApi<never>, context: Context) {
            const signal = context.abortSignal;

            // 会话解析面：模型 / 思考档位（deps 覆盖 = 测试缝；缺省 api.agent + ModelBridge）
            let agentState: Awaited<ReturnType<typeof api.agent>> | undefined;
            const readAgent = async () => {
                agentState ??= await api.agent(context);
                return agentState;
            };
            // 配置永远可选（只含兜底超时 + 可选审查模型），未配置/非法一律回退默认
            const config = loadConfig();
            const resolveModel = deps.resolveModel
                ? deps.resolveModel
                : async () => {
                    // 配置显式指定 reviewModel → 注册表解析（找不到返回 undefined，
                    // 由下方错误分支显式报错，不静默回退会话模型）；未配置 → 会话模型
                    if (config.reviewModel) {
                        const slash = config.reviewModel.indexOf("/");
                        return configuredModels?.getModel(
                            config.reviewModel.slice(0, slash),
                            config.reviewModel.slice(slash + 1),
                        );
                    }
                    const ref = (await readAgent()).model;
                    return ref ? configuredModels?.getModel(ref.provider, ref.modelId) : undefined;
                };
            const resolveThinkingLevel = deps.resolveThinkingLevel
                ? deps.resolveThinkingLevel
                : async () => (await readAgent()).thinkingLevel as string;

            // 审查模型：默认用当前会话的模型（每次执行现取，模型切换即时生效），
            // 配置 reviewModel 时用显式指定模型（显式指定后找不到 = 报错，不静默回退）
            const model = await resolveModel();
            if (!model) {
                return errorResult(
                    config.reviewModel
                        ? `配置的审查模型 "${config.reviewModel}" 不在模型注册表中，无法执行 code_review；请在扩展设置面板重新选择审查模型，或恢复「使用当前 session 模型」。`
                        : "当前会话没有可用模型，无法执行 code_review；请确认会话已配置模型后重试。",
                    { reason: config.reviewModel ? "model_not_found" : "no_model" },
                );
            }

            let auth: OcrAuth;
            try {
                const authSource = deps.resolveAuth
                    ? { getAuth: deps.resolveAuth }
                    : { getAuth: (m: Model<Api>) => configuredModels?.getAuth(m) as Promise<AuthResult | undefined> };
                auth = await resolveOcrAuth(authSource, model);
            } catch (error) {
                if (error instanceof OcrModelError) {
                    return errorResult(`code_review 模型解析失败：${error.message}`, { reason: "model_error" });
                }
                throw error;
            }

            const launcher = deps.launcher ?? (deps.launcherResolver ?? resolveOcrLauncher)();
            if (!launcher) {
                return errorResult(
                    "找不到 ocr 可执行文件：请在扩展设置面板点击「安装」安装 ocr（首次使用需联网），或设置 OCR_BIN 指向本地构建产物。",
                    { reason: "launcher_missing" },
                );
            }

            // path 必填且经 schema 校验非空白（minLength/pattern），无需回退会话 cwd
            const cwd = params.path.trim();

            // ── 实时进度（官方流式面：api.output 滚动文本 + api.details 滚动窗口）──
            // 审查可跑十几分钟，启动消息 + ocr stderr 进度行滚动窗口让执行期可见；
            // 窗口放 details，防高频推送膨胀
            const progressTail: string[] = [];
            api.output(`⏳ 正在启动 ocr ${params.mode === "scan" ? "全库扫描" : "审查"}（${params.mode}，${cwd}）…`);
            void api.details({ cwd, mode: params.mode, progressTail: [] } as never, context).catch(() => { /* best effort */ });

            try {
                // effort 自动跟随会话思考程度（不作为工具参数）：agent 思考越深，审查越深入
                const effort =
                    params.mode === "review"
                        ? effortFromThinkingLevel(await resolveThinkingLevel())
                        : undefined;
                const output = await runOcr(
                    {
                        cwd,
                        mode: params.mode,
                        auth,
                        model: model.id,
                        timeoutMs: config.timeoutMinutes * 60_000,
                        signal,
                        onProgress: (lines) => {
                            progressTail.push(...lines);
                            if (progressTail.length > PROGRESS_TAIL_MAX) {
                                progressTail.splice(0, progressTail.length - PROGRESS_TAIL_MAX);
                            }
                            api.output(lines[lines.length - 1]);
                            void api.details(
                                {
                                    cwd,
                                    mode: params.mode,
                                    progressTail: [...progressTail],
                                } as never,
                                context,
                            ).catch(() => { /* best effort */ });
                        },
                        // scanPath 仅 scan 有意义；review 下统一不传，避免 ocr 忽略行为不一致
                        scanPath: params.mode === "scan" ? params.scanPath : undefined,
                        // commit/from/to 仅 review；commit 与 from/to 互斥（schema 描述已声明，同给时由 ocr 自行裁决）
                        commit: params.mode === "review" ? params.commit : undefined,
                        from: params.mode === "review" ? params.from : undefined,
                        to: params.mode === "review" ? params.to : undefined,
                        effort,
                        background: params.background,
                        // 设置面板持久化的调优参数（scan/review 专属项由 buildOcrArgs 按 mode 分组透传）；
                        // 未配置字段 = undefined = 用 ocr 自身默认
                        concurrency: config.concurrency,
                        maxGitProcs: config.maxGitProcs,
                        maxTokens: config.maxTokens,
                        maxTokensBudget: config.maxTokensBudget,
                        maxTools: config.maxTools,
                        budgetMinutes: config.budgetMinutes,
                        exclude: config.exclude,
                        ruleFile: config.ruleFile,
                        noFilter: config.noFilter,
                        batch: config.batch,
                        noPlan: config.noPlan,
                        noDedup: config.noDedup,
                        noSummary: config.noSummary,
                    },
                    { spawnImpl: deps.spawnImpl, launcher },
                );
                return {
                    output: [{ type: "text", text: formatOcrOutput(output) }],
                    details: {
                        sessionId: output.sessionId,
                        findings: output.findings.length,
                        totalTokens: output.summary?.totalTokens,
                        cwd,
                        mode: params.mode,
                    } as never,
                };
            } catch (error) {
                if (error instanceof OcrRunError) {
                    const tail = error.stderrTail ? `\nstderr 尾部：\n${error.stderrTail}` : "";
                    return errorResult(`code_review 执行失败：${error.message}${tail}`, {
                        reason: "run_error",
                        exitCode: error.exitCode ?? null,
                    });
                }
                throw error;
            }
        },
    });
}

// ─── pi-durable 官方形态装配（registry-assembly 经 `export const extension` 发现）──
export const extension: Extension = defineExtension({
    name: "open-code-review",
    tools: [createCodeReviewTool()],
});

export const activate = definePlugin((ctx: ExtensionContext): ExtensionActivation => {
    const vendorDir = ctx.paths.vendorDir();
    configureVendorInstall({
        vendorRoot: dirname(vendorDir),
        warn: (msg) => ctx.log.warn(msg),
    });
    configureOcrConfig(ctx.config);
    configureOcrInstaller({ vendorDir });
    configuredModels = ctx.models;

    return {
        extension,
        server: {
            mountRoutes: (app, basePath) => {
                app.route(
                    basePath,
                    createOpenCodeReviewSettingsRoutes({ models: ctx.models }),
                );
            },
        },
    };
});
