import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatNpmVendorStatusText,
} from "../../shared/vendor-status-routes.js";
import {
    fetchAgentDesktopLatestVersion,
    installAgentDesktopCli,
    readAgentDesktopInstallStatus,
    type AgentDesktopInstallStatus,
} from "./installer.js";

export interface SettingsRoutesDeps {
    /** 安装状态探测（测试注入；缺省读 vendor 安装位）。 */
    readonly readStatus?: () => AgentDesktopInstallStatus;
    /** 安装实现（测试注入；缺省 installAgentDesktopCli）。 */
    readonly install?: () => Promise<{ version: string; installDir: string }>;
    /** 远程最新版解析（测试注入；缺省查 npm registry）。 */
    readonly fetchLatest?: () => Promise<string>;
}

const agentDesktopStatusText = formatNpmVendorStatusText(
    "agent-desktop CLI",
    "agent-desktop CLI 未安装到数据目录：点击下方「安装 / 更新依赖」从 npm registry 下载（tarball 约 30MB，自带全平台二进制，需联网）。AI 首次执行命令报入口缺失时也会用 npm 自动下载到同一目录。",
);

export function createAgentDesktopSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<AgentDesktopInstallStatus, { version: string; installDir: string }>({
        title: "Agent Desktop 桌面自动化（观察与操作桌面 GUI）",
        statusText: agentDesktopStatusText,
        installingText:
            "agent-desktop CLI 正在下载安装中（tarball 约 30MB，需联网）：关闭本窗口不影响安装，完成后状态行自动刷新，重新打开亦可查看结果。",
        failPrefix: "agent-desktop CLI 安装失败",
        checkFailPrefix: "agent-desktop CLI 版本检查失败",
        readStatus: deps.readStatus ?? readAgentDesktopInstallStatus,
        install: deps.install ?? (async () => installAgentDesktopCli()),
        fetchLatest: deps.fetchLatest ?? (async () => fetchAgentDesktopLatestVersion()),
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
