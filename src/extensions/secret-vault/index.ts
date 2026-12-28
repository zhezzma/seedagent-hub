// src/extensions/secret-vault/index.ts
//
// 密钥永不离开扩展的执行作用域。
//
// 架构：占位符 {{secret:NAME}} 留在 args/slot/checkpoint/事件流里（客户端看到的是
// 占位符，不是真实值）；真实值只在 wrapTool 装饰的 execute 内部注入，执行完即丢弃。
// 不需要在核心 SSE 投影/重放处打脱敏补丁——因为真实值根本不进入事件流。
//
// 防线映射：
// - 防线 0（装载密钥）→ 模块级 vault 单例 + mtime 指纹懒重载（每次生成/ shell
//   执行前比对目录指纹，变更自动重扫，无需重启）。凭据存于磁盘目录
//   <DATA_DIR>/extension-data/secret-vault/credentials/，并经扩展 HTTP 路由提供增删改查。
//   指纹扫描有 1 秒短冷却（热路径免扫盘）；写路由保存后调用 invalidateCredentialsCache()
//   立即归零冷却时间戳与指纹缓存（方案 B：保存即生效），另两处穿透冷却强制重扫：
//   shell 命中未知占位符（磁盘直接修改场景）与 /secrets 命令；
// - 防线 1（systemPrompt 注入 vault 说明）→ section；
// - 防线 2（shell 占位符注入 + 凭证文件保护）→ wrapTool 装饰 bash/powershell execute；
//   read 凭证文件保护 → beforeTool block（纯决策，不变换参数）；
// - 防线 3（工具输出脱敏）→ afterTool（output 内容块全量脱敏——read 等非 shell 工具
//   的唯一脱敏点；shell 工具跨块边界密钥的必要兜底）；
//   shell 的 structuredOutput 脱敏在 wrapper 内完成（redactStructuredOutput）；
// - 防线 4（LLM 上下文脱敏）→ GenerationTask.beforeRequest（瞬态不落盘）；
// - /secrets 命令 → commands 声明式导出。
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readdir, stat } from "node:fs/promises";
import {
    defineExtension,
    GenerationTask,
    hook,
    section,
    ToolTask,
    wrapTool,
    type Extension,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolPark,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { createBashTool, createPowerShellTool } from "@earendil-works/pi-durable/tools";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
    isToolPark,
    type ExtensionActivation,
    type ExtensionCommandDeclaration,
    type ExtensionContext,
} from "@seedagent/sdk";
import { SecretVault } from "./vault.js";
import { clearLoaderFileCache, loadCredentials, readInvalidationEpoch } from "./loader.js";
import { configureCredentialsDir, credentialsDir, credentialsStore, credentialRelativePath } from "./paths.js";
import { createSecretVaultRoutes } from "./server-routes.js";

/** 判断路径是否指向 credentials 目录下的 credential.json */
function isCredentialFile(filePath: string): boolean {
    const credRoot = resolve(credentialsDir());
    const abs = resolve(filePath);
    const rel = relative(credRoot, abs);
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) {
        return false;
    }
    const base = basename(abs);
    return process.platform === "win32"
        ? base.toLowerCase() === "credential.json"
        : base === "credential.json";
}

/** 判断 bash 命令是否引用了 credentials 目录下的 credential.json */
function isCredentialCommand(command: string): boolean {
    const credDirNorm = credentialsDir().replace(/\\/g, "/");
    const cmdNorm = command.replace(/\\/g, "/");
    return cmdNorm.includes(credDirNorm) && cmdNorm.includes("credential.json");
}

// ─── 模块级 vault 单例（多会话共享；mtime 指纹懒重载 + 原子替换） ──────
let vault = new SecretVault();
let credentialsLoad: Promise<void> | undefined;
/** 在飞装载期间收到多个 force:true 调用时合并到同一份后继重扫 Promise，避免 N 次串行扫盘。 */
let pendingForceFollowUp: Promise<void> | undefined;
/** 上次装载时的目录指纹；undefined = 从未装载或已被写接口主动失效。 */
let loadedFingerprint: string | undefined;
/** 上次成功完成指纹扫描的时间戳（ms）；用于高频调用的短冷却合并。 */
let lastFingerprintScanAt = 0;
/** 目录指纹扫描短冷却（ms）：连续高频触发（如一轮多条 bash / hook 脱敏）复用已装载态。 */
const FINGERPRINT_SCAN_COOLDOWN_MS = 1000;
/** 单次装载内应对并发写入失效的最大重扫轮数，防止极端高频写导致无限循环。 */
const MAX_RELOAD_PASSES = 5;

let seenInvalidationEpoch = 0;
let activeWarn: (message: string) => void = (message) => console.warn(message);

function syncInvalidationEpoch(): void {
    const current = readInvalidationEpoch();
    if (seenInvalidationEpoch !== current) {
        seenInvalidationEpoch = current;
        lastFingerprintScanAt = 0;
        loadedFingerprint = undefined;
        clearLoaderFileCache(credentialsDir());
    }
}

/** 测试缝：清除装载记忆与 vault 状态。 */
export function resetCredentialsLoadForTest(): void {
    credentialsLoad = undefined;
    pendingForceFollowUp = undefined;
    loadedFingerprint = undefined;
    lastFingerprintScanAt = 0;
    seenInvalidationEpoch = readInvalidationEpoch();
    clearLoaderFileCache();
    vault = new SecretVault();
}

/**
 * 扫描 credentials 目录构建变更指纹：各服务 credential.json/manifest.json 的 mtime。
 * 只做 stat 不读文件内容；目录不存在返回空串（与 loader 的降级语义一致）。
 *
 * 已知局限：mtime 依赖内核粗粒度时钟（ext4 ~4ms/jiffy），「同一 jiffy 内写入后
 * 立即触发」会漏检且需再次变更 mtime 才自愈。生产场景写入与下轮生成间隔
 * 远超 jiffy，不触发；不引入 mtime+size 双键（需连带改 loader 缓存键，收益不抵复杂度）。
 */
async function scanFingerprint(): Promise<string> {
    const dir = credentialsDir();
    let services: string[];
    try {
        const dirents = await readdir(dir, { withFileTypes: true });
        services = dirents.filter((d) => d.isDirectory()).map((d) => d.name).sort();
    } catch {
        return "";
    }
    const probes = services.flatMap((service) =>
        (["credential.json", "manifest.json"] as const).map(async (file) => {
            try {
                const s = await stat(join(dir, service, file));
                return `${service}/${file}:${s.mtimeMs}`;
            } catch {
                // 缺文件不进指纹——loader 会静默跳过该服务
                return undefined;
            }
        }),
    );
    const parts = (await Promise.all(probes)).filter((part): part is string => part !== undefined);
    return parts.join("|");
}

/**
 * 幂等装载 + 热生效：每次调用先比对目录指纹（短冷却内复用已装载态），变化即清空重扫。
 * credentials 新增/修改后，冷却过后下一次 section 渲染或 shell 执行自动生效，无需重启；
 * `force: true` 穿透冷却立即走指纹扫描（未知占位符 / /secrets 场景）。
 * credentialsLoad 只用于合并在飞并发，完成即失忆；装载失败不推进冷却计时，下次调用自动重试。
 */
export function ensureCredentialsLoaded(options?: { force?: boolean }): Promise<void> {
    syncInvalidationEpoch();
    const force = options?.force === true;
    if (!force) {
        const elapsed = Date.now() - lastFingerprintScanAt;
        if (loadedFingerprint !== undefined && elapsed >= 0 && elapsed < FINGERPRINT_SCAN_COOLDOWN_MS) {
            return Promise.resolve();
        }
    }
    if (!credentialsLoad) {
        credentialsLoad = (async () => {
            try {
                for (let pass = 0; pass < MAX_RELOAD_PASSES; pass++) {
                    const startEpoch = readInvalidationEpoch();
                    if (seenInvalidationEpoch !== startEpoch) {
                        seenInvalidationEpoch = startEpoch;
                        lastFingerprintScanAt = 0;
                        loadedFingerprint = undefined;
                        clearLoaderFileCache(credentialsDir());
                    }
                    const fingerprint = await scanFingerprint();
                    if (startEpoch !== readInvalidationEpoch()) {
                        // 扫描期间发生写接口失效：立即进入下一轮重扫，确保发起方与等待方均看到写入后的新表
                        continue;
                    }
                    if (force || fingerprint !== loadedFingerprint) {
                        // 原子构建 + 替换：绝不先清空在线 vault 再 await I/O，
                        // 避免并发流式脱敏（api.output / afterTool / beforeRequest）在 I/O 窗口内漏脱敏。
                        const nextVault = new SecretVault();
                        await loadCredentials(nextVault, credentialsDir(), credentialsStore(), activeWarn);
                        if (startEpoch !== readInvalidationEpoch()) {
                            continue;
                        }
                        vault = nextVault;
                        loadedFingerprint = fingerprint;
                    }
                    // 仅在扫描与装载全部成功且期间无新写入失效时推进冷却计时；失败不冷却，确保下次立即重试
                    if (startEpoch === readInvalidationEpoch()) {
                        seenInvalidationEpoch = startEpoch;
                        lastFingerprintScanAt = Date.now();
                        return;
                    }
                }
                throw new Error("[secret-vault] Credential reload interrupted by concurrent updates");
            } finally {
                credentialsLoad = undefined;
            }
        })().catch(() => {
            // Failure cannot become an empty vault or successful reload.
            // Keep previous known values for redacting in-flight output only.
            loadedFingerprint = undefined;
            lastFingerprintScanAt = 0;
            activeWarn("[secret-vault] credential storage unavailable");
            throw new Error("[secret-vault] credential storage unavailable");
        });
        return credentialsLoad;
    }
    // force 撞上在飞装载：在飞扫描可能早于本次外部磁盘变更，将并发 force 合并到单份后继重扫
    if (force) {
        if (!pendingForceFollowUp) {
            pendingForceFollowUp = credentialsLoad.finally(() => { pendingForceFollowUp = undefined; }).then(() => ensureCredentialsLoaded({ force: true }));
        }
        return pendingForceFollowUp;
    }
    return credentialsLoad;
}

// 无状态脱敏器（dispose 后仍可安全调用：仅依赖已配置的目录路径、日志回调与内存 vault）。
async function redactText(text: string): Promise<string> {
    await ensureCredentialsLoaded().catch(() => { /* redact already known values only */ });
    return vault.redact(text);
}

/** 纯文本块脱敏映射（泛型保留原块类型）：返回 [替换后内容, 是否有修改]。 */
function redactContentBlocks<T extends { type?: unknown; text?: unknown }>(content: readonly T[], redactor = vault): [T[], boolean] {
    let modified = false;
    const redacted = content.map((item) => {
        const block = item as { type?: unknown; text?: unknown };
        if (block?.type !== "text" || typeof block.text !== "string") return item;
        const redactedText = redactor.redact(block.text);
        if (redactedText === block.text) return item;
        modified = true;
        return { ...item, text: redactedText } as T;
    });
    return [redacted, modified];
}

const BLOCK_REASON = "[secret-vault] 禁止直接读取 credential.json。请使用 {{secret:SECRET_NAME}} 占位符语法引用密钥。";

// ─── bash 命令预处理（纯函数，可单测） ──────────────────────────────
export type BashPrepareDecision =
    | { kind: "block"; reason: string }
    | { kind: "unknown"; message: string }
    | { kind: "exec"; command: string };

/**
 * shell 命令预处理决策：凭证文件保护 → 占位符注入 → 未知密钥拦截。
 * 纯函数，不执行命令，不接触 api——仅决定 wrapper execute 的走向。
 * bash/powershell 共用——逻辑仅依赖命令字符串，与 shell 类型无关。
 */
export function prepareBashCommand(command: string, v: SecretVault): BashPrepareDecision {
    if (isCredentialCommand(command)) {
        return { kind: "block", reason: BLOCK_REASON };
    }
    if (!v.hasPlaceholder(command)) {
        return { kind: "exec", command };
    }
    const { result, unknowns } = v.inject(command);
    if (unknowns.length > 0) {
        const available = v.list().map(({ name }) => name).join(", ");
        return {
            kind: "unknown",
            message: [
                `[secret-vault] 未知密钥: ${unknowns.join(", ")}`,
                `可用密钥: ${available || "（无，请检查 credentials 目录）"}`,
                `语法: {{secret:SECRET_NAME}}`,
            ].join("\n"),
        };
    }
    return { kind: "exec", command: result };
}

/**
 * structuredOutput.output 兜底脱敏。
 * afterTool 只补 output 文本块；bash 的 structuredOutput.output（retained tail）
 * 虽然已由 api.output 包装逐块脱敏，但块边界可能截断密钥——这里对完整文本再过一遍。
 */
function redactStructuredOutput(result: ToolExecutionResult | ToolPark, redactor = vault): ToolExecutionResult | ToolPark {
    // park 原样直通（对象身份保留）：wrapper 契约要求原样返回 base 的 park（BASE_PARKS
    // 身份校验）。判别用共享守卫 agent/contracts/tool-park（与 then-run.ts 同一处实现，
    // 判别知识集中单点）。park 无 structuredOutput，无事可做。
    if (isToolPark(result)) return result;
    const so = result.structuredOutput;
    if (so !== null && typeof so === "object" && typeof (so as { output?: unknown }).output === "string") {
        const original = (so as { output: string }).output;
        const redacted = redactor.redact(original);
        if (redacted !== original) {
            return { ...result, structuredOutput: { ...so, output: redacted } };
        }
    }
    return result;
}

/** systemPrompt 的 vault 说明块。 */
function buildVaultSystemBlock(services: ReturnType<SecretVault["listServices"]>): string {
    const parts: string[] = ["", "## 🔐 Secret Vault", ""];
    parts.push(`凭据目录: \`${credentialsDir()}\``);
    parts.push("");

    const hasSecrets = services.some(s => s.secrets.length > 0);
    if (hasSecrets) {
        parts.push("执行需要凭证的命令时，**必须**使用占位符语法 `{{secret:SECRET_NAME}}`，**禁止**硬编码密钥真实值。");
        parts.push("");
    }

    parts.push("**已加载服务:**");
    for (const svc of services) {
        parts.push(`- **${svc.name}** (\`${svc.dir}/\`): ${svc.description}`);
        if (svc.secrets.length > 0) {
            parts.push(`  - 密钥: ${svc.secrets.map(s => `\`${s.name}\``).join(", ")}`);
        }
        if (svc.params.length > 0) {
            parts.push(`  - 参数: ${svc.params.map(p => `\`${p.name}\` = \`${p.value}\``).join(", ")}`);
        }
    }
    parts.push("");
    parts.push(`详细信息请读取对应服务的 \`manifest.json\`（位于 \`${credentialsDir()}/<服务目录>/manifest.json\`，如 \`${credentialsDir()}/github/manifest.json\`）。`);
    parts.push("");
    return parts.join("\n");
}

/** shell 工具（bash/powershell）密钥装饰器：占位符注入 + 凭证保护 + 流式输出脱敏。 */
const shellSecretDecorator = <T extends ToolRegistration>(tool: T): T => ({
    ...tool,
    execute: async (args, api: ToolExecutionApi, context) => {
        const command = (args as { command?: unknown }).command;
        // Before injecting any value, force a protected host read even if the
        // file fingerprint is unchanged (host key/marker might be unavailable).
        await ensureCredentialsLoaded({ force: typeof command === "string" && vault.hasPlaceholder(command) });
        if (typeof command !== "string") return tool.execute(args, api, context);

        const executionVault = vault;
        const decision = prepareBashCommand(command, executionVault);
        if (decision.kind === "block") {
            return { output: [{ type: "text", text: decision.reason }], isError: true } as ToolExecutionResult;
        }
        if (decision.kind === "unknown") {
            return { output: [{ type: "text", text: decision.message }], isError: true } as ToolExecutionResult;
        }

        // 流式输出脱敏：包装 api.output，逐块 redact。
        // 文档要求：替换 output 且变换文本时必须同时置 outputWindow 为 undefined，
        // 否则被跳过的文本可绕过变换。
        const secApi: ToolExecutionApi = {
            ...api,
            output: (chunk: string | Uint8Array, skipped?: unknown) =>
                api.output(typeof chunk === "string" ? executionVault.redact(chunk) : chunk, skipped as never),
            outputWindow: undefined,
        };

        const rawResult = await tool.execute({ ...(args as Record<string, unknown>), command: decision.command } as never, secApi, context);
        if (isToolPark(rawResult)) return rawResult;
        const [output, modified] = redactContentBlocks(rawResult.output ?? [], executionVault);
        return redactStructuredOutput(modified ? { ...rawResult, output } : rawResult, executionVault);
    },
} as T);

/**
 * durable 装配函数。
 *
 * bash/powershell 经 wrapTool 装饰：slot/checkpoint 存占位符 args，真实值只在
 * execute 内部注入。流式输出经 api.output 包装逐块脱敏，structuredOutput 兜底全量脱敏。
 */
export const extension: Extension = defineExtension({
    name: "secret-vault",
    hooks: [
        hook(ToolTask, {
            // read 凭证文件保护（纯路径判定，不读 vault，无需触发扫盘）。
            // shell 的凭证保护 + 注入已移至 wrapTool 装饰器——beforeTool 不再碰 bash/powershell。
            beforeTool: (call: ToolCall) => {
                if (call.name === "read") {
                    const pathArg = call.arguments.path;
                    if (typeof pathArg === "string" && isCredentialFile(pathArg)) {
                        return { block: BLOCK_REASON };
                    }
                }
                return undefined;
            },

            // 防线 3：afterTool —— 所有工具 output 内容块脱敏。
            // read 等非 shell 工具：唯一脱敏点（read .env 等）；
            // shell 工具：wrapper 逐块脱敏 + redactStructuredOutput 兜底 structuredOutput，
            //   但跨块边界密钥（被拆到两个 chunk）逐块脱敏漏过——afterTool 对 harness 从
            //   retained output 构建的 output 内容块做最终全量脱敏，是 shell 的必要兜底。
            afterTool: async (call: ToolCall, result: ToolExecutionResult) => {
                void call;
                const output = result.output;
                if (!output?.length) return undefined;
                if (loadedFingerprint === undefined || seenInvalidationEpoch !== readInvalidationEpoch()) {
                    await ensureCredentialsLoaded().catch(() => { /* keep redacting known values */ });
                }

                const [redactedOutput, modified] = redactContentBlocks(output);
                return modified ? { ...result, output: redactedOutput } : undefined;
            },
        }),

        // 防线 4：beforeRequest —— 全量消息文本块脱敏（防历史残留真实值；瞬态不落盘）。
        // 冷态（如崩溃恢复直接进 GenerationTask.beforeRequest）或写后失效态先补装凭据，避免旧表/空表放行明文。
        hook(GenerationTask, {
            beforeRequest: async (request) => {
                if (loadedFingerprint === undefined || seenInvalidationEpoch !== readInvalidationEpoch()) {
                    await ensureCredentialsLoaded().catch(() => { /* keep redacting known values */ });
                }
                let modified = false;
                const cleanMessages = request.messages.map((message) => {
                    const content = (message as { content?: unknown }).content;
                    if (!Array.isArray(content)) return message;
                    const [cleanContent, changed] = redactContentBlocks(content);
                    if (!changed) return message;
                    modified = true;
                    return { ...message, content: cleanContent };
                });
                return modified ? { messages: cleanMessages } : undefined;
            },
        }),
    ],
    wraps: [
        // 防线 2：shell 占位符注入 + 凭证保护 + 流式输出脱敏。
        // wrapTool 装饰「胜出的同名工具」（内置或被别扩展覆盖的 bash/powershell），
        // 不关心安装顺序——装饰器在 execute 执行时才注入，slot/checkpoint 存占位符。
        wrapTool(createBashTool(), shellSecretDecorator),
        wrapTool(createPowerShellTool(), shellSecretDecorator),
    ],
    sections: [
        // 防线 1：systemPrompt 注入密钥说明。
        section(
            "secret-vault",
            async () => {
                await ensureCredentialsLoaded();
                const services = vault.listServices();
                return services.length === 0 ? undefined : buildVaultSystemBlock(services);
            },
            { tag: false },
        ),
    ],
});

export function activate(ctx: ExtensionContext): ExtensionActivation {
    ctx.host.credentials.declareFiles([credentialRelativePath("*")]);
    configureCredentialsDir(ctx.paths.dataDir, ctx.host.credentials);
    activeWarn = (message) => {
        try {
            ctx.log.warn(message);
        } catch {
            console.warn(message);
        }
    };

    const commands: ExtensionCommandDeclaration[] = [
        {
            name: "secrets",
            description: "列出所有可用的密钥名（不含真实值）",
            handler: async (sessionId) => {
                // 用户主动查状态：穿透短冷却强制重扫，磁盘刚加的密钥立即可见
                await ensureCredentialsLoaded({ force: true });
                const list = vault.list();
                const secretsList = list.length > 0
                    ? list.map(({ name, description }) => `- \`${name}\`: ${description}`).join("\n")
                    : "- (无已加载的密钥，请检查 credentials 目录)";

                const statusText = [
                    `**🔐 Secret Vault 状态**`,
                    ``,
                    `已加载密钥: ${list.length} 个`,
                    ``,
                    `**可用密钥:**`,
                    secretsList,
                ].join("\n");

                try {
                    const session = (await ctx.sessions.ensure(sessionId)) as {
                        postCustomMessage(kind: string, data: unknown): Promise<void>;
                    };
                    await session.postCustomMessage("secrets-status", statusText);
                } catch (error) {
                    activeWarn(`[secret-vault] secrets 状态卡投递失败: ${error instanceof Error ? error.message : String(error)}`);
                }
                return { handled: true };
            },
        },
    ];

    return {
        extension,
        commands,
        contributions: {
            displayableKinds: ["secrets-status"],
            textRedactor: redactText,
        },
        server: {
            mountRoutes: (app, basePath) => {
                app.route(basePath, createSecretVaultRoutes());
            },
        },
    };
}
