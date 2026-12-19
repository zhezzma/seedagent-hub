import type { Hono } from "hono";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
    formatNpmVendorStatusText,
} from "../../shared/vendor-status-routes.js";
import {
    fetchSkillsLatestVersion,
    installSkillsCli,
    readSkillsCliInstallStatus,
    type SkillsCliInstallStatus,
} from "./installer.js";

export interface SettingsRoutesDeps {
    /** 安装状态探测（测试注入；缺省读 vendor 安装位）。 */
    readonly readStatus?: () => SkillsCliInstallStatus;
    /** 安装实现（测试注入；缺省 installSkillsCli）。 */
    readonly install?: () => Promise<{ version: string; installDir: string }>;
    /** 远程最新版解析（测试注入；缺省查 npm registry）。 */
    readonly fetchLatest?: () => Promise<string>;
}

const skillsCliStatusText = formatNpmVendorStatusText(
    "skills CLI",
    "skills CLI 未安装到数据目录：点击下方「安装 / 更新依赖」从 npm registry 下载（约 1MB 级，需联网）。AI 首次执行安装命令报入口缺失时也会用 npm 自动下载到同一目录。",
);

export function createVercelLabsSkillsSettingsRoutes(deps: SettingsRoutesDeps = {}): Hono {
    const controller = createVendorInstallController<SkillsCliInstallStatus, { version: string; installDir: string }>({
        title: "Vercel Skills 技能市场（搜索/安装社区技能到三级技能目录）",
        statusText: skillsCliStatusText,
        installingText:
            "skills CLI 正在下载安装中（需联网）：关闭本窗口不影响安装，完成后状态行自动刷新，重新打开亦可查看结果。",
        failPrefix: "skills CLI 安装失败",
        checkFailPrefix: "skills CLI 版本检查失败",
        readStatus: deps.readStatus ?? readSkillsCliInstallStatus,
        install: deps.install ?? (async () => installSkillsCli()),
        fetchLatest: deps.fetchLatest ?? (async () => fetchSkillsLatestVersion()),
    });
    return createVendorInstallRoutes(controller, "/vendor");
}
