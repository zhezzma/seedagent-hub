import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatCommitVendorStatusText,
    SKILL_PACK_INSTALLING_TEXT,
} from "../../shared/vendor-status-routes.js";
import {
    fetchHallmarkLatestCommit,
    installHallmark,
    readHallmarkInstallStatus,
    type HallmarkInstallStatus,
} from "./vendor-installer.js";

const hallmarkStatusText = formatCommitVendorStatusText(
    "技能包未安装：Hallmark 设计技能（七步设计流程 + 51 主题 + sloplint 检测器）处于禁用状态。点击下方「安装 / 更新依赖」从 GitHub 下载 tarball（约 61MB，需联网；仅保留 skills 子树约 7MB）。",
);

export interface SettingsRoutesDeps {
    /** 默认读 <DATA_DIR>/vendor/hallmark 的真实安装状态（测试注入）。 */
    readonly readStatus?: () => HallmarkInstallStatus;
    /** 默认为真实安装器（测试注入）。 */
    readonly install?: () => Promise<{ commit: string }>;
    /** 默认解析远程最新 commit（测试注入）。 */
    readonly fetchLatest?: () => Promise<string>;
    /** 安装成功后的资源快照失效（默认 ctx.agents.invalidateResources；测试注入）。 */
    readonly invalidate?: () => void;
}

export function createHallmarkSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<HallmarkInstallStatus, { commit: string }>({
        title: "Hallmark 设计底线（Together AI 上游技能包：七步流程 + 51 主题 + sloplint）",
        statusText: hallmarkStatusText,
        installingText: SKILL_PACK_INSTALLING_TEXT,
        failPrefix: "技能包安装失败",
        checkFailPrefix: "技能包版本检查失败",
        readStatus: deps.readStatus ?? readHallmarkInstallStatus,
        install: deps.install ?? installHallmark,
        fetchLatest: deps.fetchLatest ?? (() => fetchHallmarkLatestCommit()),
        onInstalled: deps.invalidate,
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
