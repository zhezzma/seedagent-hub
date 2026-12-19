/**
 * rea 设置与 vendor 安装 REST 路由（替换原 A2UI settings-form.ts）：
 * - GET  /settings：返回 agents / nodePath / maxResponseBytes + node 版本探测 + MCP 条目状态
 * - PUT  /settings：校验并保存（agents 支持 "*" 或 string[]；maxResponseBytes 正整数或留空；联动 upsertReaEntry）
 * - GET  /vendor/status
 * - POST /vendor/install（运行时 → 技能包 → 资源快照失效 → MCP 条目注册，顺序与原逻辑严格一致）
 * - POST /vendor/check-update
 */
import { Hono, type Context } from "hono";
import { fail, reply, type ExtensionContext } from "@seedagent/sdk";
import { parseJsonBody } from "../../shared/model-selection.js";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatNpmVendorStatusText,
} from "../../shared/vendor-status-routes.js";
import { loadConfig, REA_SERVER_ID, saveConfig } from "./config.js";
import { hasForeignEntry, hasManagedEntry, upsertReaEntry } from "./mcp-entry.js";
import {
    checkNodeVersion,
    fetchReaLatestVersion,
    installRea,
    readReaInstallStatus,
    type ReaInstallStatus,
} from "./installer.js";
import {
    fetchReaLatestCommit,
    installReaSkills,
    readReaSkillInstallStatus,
    type ReaSkillInstallStatus,
} from "./vendor-installer.js";

/** 组合状态：运行时 + 技能包（安装按钮一次装齐，状态行分开报告）。 */
export interface ReaCombinedStatus {
    readonly runtime: ReaInstallStatus;
    readonly skill: ReaSkillInstallStatus;
}

export interface ReaEntryState {
    readonly registered: boolean;
    readonly foreign: boolean;
}

export interface ReaSettingsDeps {
    readonly installRuntime?: () => Promise<{ version: string }>;
    readonly installSkills?: () => Promise<{ commit: string }>;
    readonly readStatus?: () => ReaCombinedStatus;
    readonly fetchLatest?: () => Promise<string>;
    readonly checkNode?: (nodePath: string) => Promise<{ ok: boolean; message: string }>;
    readonly saveConfigImpl?: (next: { agents?: unknown; nodePath?: string; maxResponseBytes?: number }) => unknown;
    readonly upsertEntry?: () => Promise<{ registered: boolean; reason?: string }> | { registered: boolean; reason?: string };
    readonly entryState?: () => ReaEntryState;
    readonly listAgents?: () => string[];
    readonly warn?: (msg: string) => void;
    readonly invalidate?: () => void;
}

export interface ReaSettingsPayload {
    serverId: string;
    agentIds: string[];
    agents: string[] | "*";
    nodePath: string;
    maxResponseBytes: number | null;
    node: { ok: boolean; message: string };
    entryState: ReaEntryState;
    entryText: string;
}

const INSTALLING_TEXT =
    "rea 正在下载安装中（运行时含依赖树 + workflow 技能包，需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";
const NODE_CHECKING_TEXT = "正在探测 node 版本…";

function encodeLatest(runtimeVersion: string, commit: string): string {
    return `${runtimeVersion}|${commit}`;
}

function decodeLatest(latest: string | undefined): { runtimeVersion?: string; commit?: string } {
    if (!latest) return {};
    const [runtimeVersion, commit] = latest.split("|");
    return {
        ...(runtimeVersion ? { runtimeVersion } : {}),
        ...(commit ? { commit } : {}),
    };
}

function defaultCombinedStatus(): ReaCombinedStatus {
    try {
        return { runtime: readReaInstallStatus(), skill: readReaSkillInstallStatus() };
    } catch {
        return { runtime: { installed: false }, skill: { installed: false } };
    }
}

const formatBaseRuntimeStatus = formatNpmVendorStatusText(
    "rea 运行时",
    "rea 运行时未安装到数据目录：点击下方「安装 / 更新依赖」从 npm registry 下载（rea-agents 及其依赖树，需联网）。",
);

function runtimeText(status: ReaInstallStatus, runtimeVersion?: string): string {
    const base = formatBaseRuntimeStatus(status, runtimeVersion);
    if (!status.installed || runtimeVersion || status.entryPath) return base;
    return `${base} ⚠️ 包存在但找不到 MCP 启动入口（布局漂移？）——建议重装。`;
}

function skillText(status: ReaSkillInstallStatus, commit?: string): string {
    if (!status.installed) {
        return "workflow 技能包未安装：reverse-engineer-anything 方法论缺失（工具仍可用，但缺调查流程指导）。安装依赖时一并下载。";
    }
    const installed = status.commit?.slice(0, 7) ?? "unknown";
    if (commit && installed !== "unknown" && installed !== commit.slice(0, 7)) {
        return `技能包已安装 commit ${installed}，远程最新 commit ${commit.slice(0, 7)}——点击「安装 / 更新依赖」升级。`;
    }
    if (commit && installed === commit.slice(0, 7)) {
        return `技能包已是最新（commit ${installed}）。`;
    }
    return `技能包已安装（commit ${installed}）。`;
}

function mcpEntryText(state: ReaEntryState): string {
    if (state.foreign) {
        return `⚠️ MCP 管理页已存在同名 "${REA_SERVER_ID}" 但非本扩展管理的条目——为免覆盖你的手工配置，扩展不会注册托管条目；请删除或改名该条目后重新保存设置。`;
    }
    if (state.registered) {
        return `MCP 托管条目已注册（id=${REA_SERVER_ID}），工具名前缀 mcp__${REA_SERVER_ID}__；连接状态见 MCP 管理页。`;
    }
    return "MCP 托管条目未注册（运行时未安装时属正常状态，安装完成后自动注册；已安装时可重新保存设置补注册）。";
}

function combinedStatusText(
    status: ReaCombinedStatus,
    latest: string | undefined,
    entryState: ReaEntryState,
): string {
    const { runtimeVersion, commit } = decodeLatest(latest);
    return [
        runtimeText(status.runtime, runtimeVersion),
        skillText(status.skill, commit),
        mcpEntryText(entryState),
    ].join(" ");
}

function parseSubmittedAgents(raw: unknown): { ok: true; agents: string[] | "*" } | { ok: false; message: string } {
    if (raw === "*") return { ok: true, agents: "*" };
    if (Array.isArray(raw) && raw.every((item): item is string => typeof item === "string")) {
        const cleaned = [...new Set(raw.map((item) => item.trim()).filter(Boolean))];
        return { ok: true, agents: cleaned.includes("*") ? "*" : cleaned };
    }
    return { ok: false, message: 'agents 必须是 "*" 或字符串数组' };
}

export function createReaSettingsRoutes(
    deps: ReaSettingsDeps = {},
    ctx?: Pick<ExtensionContext, "agents" | "log">,
): Hono {
    const app = new Hono();
    const listAgents = deps.listAgents ?? (() => ctx?.agents.list() ?? []);
    const warn = deps.warn ?? ((msg: string) => (ctx?.log.warn ?? console.warn)(msg));
    const readStatus = deps.readStatus ?? defaultCombinedStatus;
    const fetchLatest =
        deps.fetchLatest ??
        (async () => {
            const [version, commit] = await Promise.all([fetchReaLatestVersion(), fetchReaLatestCommit()]);
            return encodeLatest(version, commit);
        });
    const persist = deps.saveConfigImpl ?? saveConfig;
    const checkNode = deps.checkNode ?? checkNodeVersion;
    const upsertEntry = deps.upsertEntry ?? upsertReaEntry;
    // vendor 技能位不在 scanFingerprint 观测面内：装完必须显式失效快照
    const invalidate = deps.invalidate ?? (() => ctx?.agents.invalidateResources());
    const entryState =
        deps.entryState ??
        (() => {
            try {
                return { registered: hasManagedEntry(), foreign: hasForeignEntry() };
            } catch {
                return { registered: false, foreign: false };
            }
        });

    let installingFlag = false;
    const vendorController = createVendorInstallController<
        ReaCombinedStatus & { installed: boolean },
        { version: string; commit: string }
    >({
        title: "REA 运行时与工作流技能包",
        readStatus: () => {
            const status = readStatus();
            return {
                ...status,
                installed: status.runtime.installed && status.skill.installed,
            };
        },
        install: async () => {
            installingFlag = true;
            try {
                const runtime = deps.installRuntime ? await deps.installRuntime() : await installRea();
                const skill = deps.installSkills ? await deps.installSkills() : await installReaSkills();
                // 失效必须先于 upsertEntry：注册失败被捕获不该阻断失效。
                invalidate();
                try {
                    await upsertEntry();
                } catch (error) {
                    warn(`rea 安装后注册 MCP 条目失败：${error instanceof Error ? error.message : String(error)}`);
                }
                return { version: runtime.version, commit: skill.commit };
            } finally {
                installingFlag = false;
            }
        },
        fetchLatest,
        statusText: (status, latest) => combinedStatusText(status, latest, entryState()),
        installingText: INSTALLING_TEXT,
        failPrefix: "rea 安装失败",
        checkFailPrefix: "rea 版本检查失败",
    });

    async function buildSettingsPayload(): Promise<ReaSettingsPayload> {
        const current = loadConfig();
        const node = installingFlag
            ? { ok: true, message: NODE_CHECKING_TEXT }
            : await checkNode(current.nodePath).catch((error: unknown) => ({
                  ok: false,
                  message: `node 版本探测异常：${error instanceof Error ? error.message : String(error)}`,
              }));
        const entry = entryState();
        return {
            serverId: REA_SERVER_ID,
            agentIds: listAgents(),
            agents: current.agents,
            nodePath: current.nodePath,
            maxResponseBytes: current.maxResponseBytes ?? null,
            node,
            entryState: entry,
            entryText: mcpEntryText(entry),
        };
    }

    app.get("/settings", async (c: Context) => {
        return reply(c, await buildSettingsPayload());
    });

    app.put("/settings", async (c: Context) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;
        const body = parsed.body;

        const maxRaw = body.maxResponseBytes;
        let maxResponseBytes: number | undefined;
        if (maxRaw !== undefined && maxRaw !== null && maxRaw !== "") {
            const num = typeof maxRaw === "number" ? maxRaw : Number(typeof maxRaw === "string" ? maxRaw : NaN);
            if (!Number.isInteger(num) || num < 1) {
                return fail(c, "响应体上限必须是正整数（字节），或留空。", 400);
            }
            maxResponseBytes = num;
        }

        const agentsResult = parseSubmittedAgents(body.agents);
        if (!agentsResult.ok) {
            return fail(c, agentsResult.message, 400);
        }

        const nodePath =
            typeof body.nodePath === "string" && body.nodePath.trim() !== ""
                ? body.nodePath.trim()
                : undefined;

        try {
            persist({
                agents: agentsResult.agents,
                nodePath,
                maxResponseBytes,
            });
            try {
                await upsertEntry();
            } catch (error) {
                warn(`rea 设置保存后刷新 MCP 条目失败：${error instanceof Error ? error.message : String(error)}`);
            }
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return fail(c, `写入配置失败: ${reason}`, 500);
        }

        return reply(c, await buildSettingsPayload());
    });

    app.route("/", createVendorInstallRoutes(vendorController, "/vendor"));
    return app;
}
