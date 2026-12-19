import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatCommitVendorStatusText,
    SKILL_PACK_INSTALLING_TEXT,
} from "../../shared/vendor-status-routes.js";
import {
    fetchSuperpowersLatestCommit,
    installSuperpowers,
    readSuperpowersInstallStatus,
    type SuperpowersInstallStatus,
} from "./vendor-installer.js";

const superpowersStatusText = formatCommitVendorStatusText(
    "技能包未安装：设计方法论注入与全部超级技能处于禁用状态。点击下方「安装 / 更新依赖」从 GitHub 下载（约 0.5MB，需联网）。",
);

export interface SettingsRoutesDeps {
    /** 默认读 <DATA_DIR>/vendor/superpowers 的真实安装状态（测试注入）。 */
    readonly readStatus?: () => SuperpowersInstallStatus;
    /** 默认为真实安装器（测试注入）。 */
    readonly install?: () => Promise<{ commit: string }>;
    /** 默认解析远程最新 commit（测试注入）。 */
    readonly fetchLatest?: () => Promise<string>;
    /** 安装成功后的资源快照失效（默认 ctx.agents.invalidateResources；测试注入）。 */
    readonly invalidate?: () => void;
}

export function createSuperpowersSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<SuperpowersInstallStatus, { commit: string }>({
        title: "Superpowers 超能力（开发工作流方法论注入 + 技能库）",
        statusText: superpowersStatusText,
        installingText: SKILL_PACK_INSTALLING_TEXT,
        failPrefix: "技能包安装失败",
        checkFailPrefix: "技能包版本检查失败",
        readStatus: deps.readStatus ?? readSuperpowersInstallStatus,
        install: deps.install ?? installSuperpowers,
        fetchLatest: deps.fetchLatest ?? (() => fetchSuperpowersLatestCommit()),
        onInstalled: deps.invalidate,
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
