import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatCommitVendorStatusText,
    SKILL_PACK_INSTALLING_TEXT,
} from "../../shared/vendor-status-routes.js";
import {
    fetchDiagramDesignLatestCommit,
    installDiagramDesign,
    readDiagramDesignInstallStatus,
    type DiagramDesignInstallStatus,
} from "./vendor-installer.js";

const diagramDesignStatusText = formatCommitVendorStatusText(
    "技能包未安装：图表设计技能与提示词模板（/export-diagram /import-mermaid /import-excalidraw /profile /doctor）处于禁用状态。点击下方「安装 / 更新依赖」从 GitHub 下载 tarball（约 20MB，需联网；仅保留 skills + prompts 子树约 5MB）。",
);

export interface SettingsRoutesDeps {
    /** 默认读 <DATA_DIR>/vendor/diagram-design 的真实安装状态（测试注入）。 */
    readonly readStatus?: () => DiagramDesignInstallStatus;
    /** 默认为真实安装器（测试注入）。 */
    readonly install?: () => Promise<{ commit: string }>;
    /** 默认解析远程最新 commit（测试注入）。 */
    readonly fetchLatest?: () => Promise<string>;
    /** 安装成功后的资源快照失效（默认 ctx.agents.invalidateResources；测试注入）。 */
    readonly invalidate?: () => void;
}

export function createDiagramDesignSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<DiagramDesignInstallStatus, { commit: string }>({
        title: "Diagram Design 图表设计（44 种编辑级图表技能 + 提示词模板）",
        statusText: diagramDesignStatusText,
        installingText: SKILL_PACK_INSTALLING_TEXT,
        failPrefix: "技能包安装失败",
        checkFailPrefix: "技能包版本检查失败",
        readStatus: deps.readStatus ?? readDiagramDesignInstallStatus,
        install: deps.install ?? installDiagramDesign,
        fetchLatest: deps.fetchLatest ?? (() => fetchDiagramDesignLatestCommit()),
        onInstalled: deps.invalidate,
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
