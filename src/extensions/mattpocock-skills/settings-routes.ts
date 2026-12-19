import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatCommitVendorStatusText,
    SKILL_PACK_INSTALLING_TEXT,
} from "../../shared/vendor-status-routes.js";
import {
    fetchMattpocockSkillsLatestCommit,
    installMattpocockSkills,
    readMattpocockSkillsInstallStatus,
    type MattpocockSkillsInstallStatus,
} from "./vendor-installer.js";

const mattpocockSkillsStatusText = formatCommitVendorStatusText(
    "技能包未安装：tdd / diagnosing-bugs / grilling 等工程技能不可用。点击下方「安装 / 更新依赖」从 GitHub 下载（约 0.3MB，需联网）。",
);

export interface SettingsRoutesDeps {
    /** 默认读 <DATA_DIR>/vendor/mattpocock-skills 的真实安装状态（测试注入）。 */
    readonly readStatus?: () => MattpocockSkillsInstallStatus;
    /** 默认为真实安装器（测试注入）。 */
    readonly install?: () => Promise<{ commit: string }>;
    /** 默认解析远程最新 commit（测试注入）。 */
    readonly fetchLatest?: () => Promise<string>;
    /** 安装成功后的资源快照失效（默认 ctx.agents.invalidateResources；测试注入）。 */
    readonly invalidate?: () => void;
}

export function createMattpocockSkillsSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<MattpocockSkillsInstallStatus, { commit: string }>({
        title: "Matt Pocock Skills（工程与效能技能库）",
        statusText: mattpocockSkillsStatusText,
        installingText: SKILL_PACK_INSTALLING_TEXT,
        failPrefix: "技能包安装失败",
        checkFailPrefix: "技能包版本检查失败",
        readStatus: deps.readStatus ?? readMattpocockSkillsInstallStatus,
        install: deps.install ?? installMattpocockSkills,
        fetchLatest: deps.fetchLatest ?? (() => fetchMattpocockSkillsLatestCommit()),
        onInstalled: deps.invalidate,
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
