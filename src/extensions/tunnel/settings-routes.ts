/**
 * tunnel 扩展设置与依赖管理 REST 路由：
 * - GET  /settings
 * - PUT  /settings
 * - GET/POST /vendor/devbridge/{status,install,check-update}
 * - GET/POST /vendor/cloudflare/{status,install,check-update}
 *
 * 保存语义：
 * - 一次 PUT 单次写入三份 provider 切片（writeTunnelProvidersConfig）；
 * - 先写配置再 stop 对应 provider（per-provider 保存即断开）；
 *   - ssh: host / port / remotePort / adminUsername / adminPassword 变化才 stop
 *   - devbridge: apiKey 变化才 stop（tunnelName 变化不断开，下次启动生效）
 *   - cloudflare: token / publicUrl 变化才 stop
 *   - autostart 变化不断开任何 provider
 */
import { Hono } from "hono";
import { fail, reply } from "@seedagent/sdk";
import {
    maskSecret,
    parseJsonBody,
    resolveMaskedSecret,
} from "../../shared/model-selection.js";
import { META_TIMEOUT_MS } from "../../shared/vendor-install.js";
import {
    createVendorInstallController,
    createVendorInstallRoutes,
} from "../../shared/vendor-status-routes.js";
import { readTunnelProvidersConfig, writeTunnelProvidersConfig } from "./config.js";
import { resolveLocalServerPort } from "./local-port.js";
import { sshProvider } from "./providers/ssh.js";
import { devbridgeProvider } from "./providers/devbridge.js";
import { cloudflareProvider } from "./providers/cloudflare.js";
import { installDevbridge, readDevbridgeStatus } from "./installers/devbridge-installer.js";
import {
    CLOUDFLARED_LATEST_API,
    installCloudflared,
    readCloudflaredStatus,
} from "./installers/cloudflared-installer.js";
import { getTunnelLog } from "./runtime.js";

/** 安装器状态的公共形状（devbridge / cloudflared：installed + version(+ok)）。 */
export interface InstallerStatus {
    readonly installed: boolean;
    readonly version?: string;
    /** devbridge 特有：版本是否满足 ≥0.2 语义（0.2+ 或任意 1.0+）。 */
    readonly ok?: boolean;
}

/** 单个 provider 安装器的依赖注入面（测试全 mock：不探测真实二进制、不联网）。 */
export interface ProviderInstallerDeps {
    readonly readStatus?: () => InstallerStatus | Promise<InstallerStatus>;
    readonly install?: () => Promise<{ version: string }>;
    readonly fetchLatest?: () => Promise<string>;
}

export interface TunnelSettingsRoutesDeps {
    readonly devbridge?: ProviderInstallerDeps;
    readonly cloudflared?: ProviderInstallerDeps;
}

export interface TunnelSettingsPayload {
    serverPort: number;
    ssh: {
        host: string;
        port: number;
        remotePort: number;
        adminUsername: string;
        adminPassword: string;
        autostart: boolean;
    };
    devbridge: {
        apiKey: string;
        tunnelName: string;
        autostart: boolean;
    };
    cloudflare: {
        token: string;
        publicUrl: string;
        autostart: boolean;
    };
}

const PUBLIC_URL_PATTERN = /^https?:\/\/\S+$/i;
const DEVBRIDGE_DEFAULT_TUNNEL_NAME = "seedagent";
const DEVBRIDGE_LATEST_MARKER = "latest";

const DEVBRIDGE_INSTALLING_TEXT =
    "DevBridge CLI 正在执行华为云官方安装脚本（需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";
const CLOUDFLARED_INSTALLING_TEXT =
    "cloudflared 正在从 GitHub Releases 下载安装（含 sha256 校验，需联网）：关闭本窗口不影响安装，完成后状态行自动刷新。";

function parsePortInput(value: unknown, fallback: number): number {
    const port = typeof value === "number"
        ? value
        : typeof value === "string" && value.trim() !== ""
            ? Number(value.trim())
            : NaN;
    return Number.isInteger(port) && port > 0 && port <= 65535 ? port : fallback;
}

function devbridgeStatusText(status: InstallerStatus, latest?: string): string {
    if (!status.installed) {
        return "DevBridge CLI 未安装：DevBridge 隧道在安装前不可用。点击下方「安装 / 更新依赖」执行华为云官方安装脚本（需联网，POSIX 落位 ~/.huawei/bin）。";
    }
    const installed = status.version ?? "unknown";
    if (status.ok === false) {
        return `DevBridge CLI 已安装 v${installed} 但版本过旧（需 ≥ 0.2）——点击「安装 / 更新依赖」重跑官方脚本升级。`;
    }
    if (installed === "unknown") {
        return "DevBridge CLI 已安装但版本未知——建议点击「安装 / 更新依赖」重跑官方脚本。";
    }
    if (latest === DEVBRIDGE_LATEST_MARKER) {
        return `DevBridge CLI 已安装（v${installed}）。官方脚本通道永远安装最新版，升级请再次点击「安装 / 更新依赖」重跑脚本。`;
    }
    if (latest) {
        return installed === latest
            ? `DevBridge CLI 已是最新（v${installed}）。`
            : `DevBridge CLI 已安装 v${installed}，远程最新 v${latest}——点击「安装 / 更新依赖」升级。`;
    }
    return `DevBridge CLI 已安装（v${installed}）。`;
}

function cloudflaredStatusText(status: InstallerStatus, latest?: string): string {
    if (!status.installed) {
        return "cloudflared 未安装：Cloudflare Tunnel 在安装前不可用。点击下方「安装 / 更新依赖」从 GitHub Releases 下载官方二进制（含 sha256 强校验，需联网）。";
    }
    const installed = status.version ?? "unknown";
    if (latest) {
        if (installed === "unknown") {
            return "cloudflared 已安装但版本未知（--version 探测失败）——建议点击「安装 / 更新依赖」重装。";
        }
        return installed === latest
            ? `cloudflared 已是最新（v${installed}）。`
            : `cloudflared 已安装 v${installed}，远程最新 v${latest}——点击「安装 / 更新依赖」升级。`;
    }
    return `cloudflared 已安装（v${installed}）。点击「检查更新」可对比远程最新版本。`;
}

async function fetchCloudflaredLatest(): Promise<string> {
    const res = await fetch(CLOUDFLARED_LATEST_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(META_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`查询 cloudflared releases 元数据失败：HTTP ${res.status}`);
    const tag = ((await res.json()) as { tag_name?: unknown }).tag_name;
    if (typeof tag !== "string" || !tag.replace(/^v/, "")) {
        throw new Error("cloudflared releases 元数据缺少 tag_name");
    }
    return tag.replace(/^v/, "");
}

function toSettingsPayload(): TunnelSettingsPayload {
    const config = readTunnelProvidersConfig();
    return {
        serverPort: resolveLocalServerPort(),
        ssh: {
            host: config.ssh.host,
            port: config.ssh.port,
            remotePort: config.ssh.remotePort,
            adminUsername: config.ssh.adminUsername,
            adminPassword: maskSecret(config.ssh.adminPassword),
            autostart: config.ssh.autostart,
        },
        devbridge: {
            apiKey: maskSecret(config.devbridge.apiKey),
            tunnelName: config.devbridge.tunnelName,
            autostart: config.devbridge.autostart,
        },
        cloudflare: {
            token: maskSecret(config.cloudflare.token),
            publicUrl: config.cloudflare.publicUrl,
            autostart: config.cloudflare.autostart,
        },
    };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === "object" && !Array.isArray(value);
}

export function createTunnelSettingsRoutes(deps: TunnelSettingsRoutesDeps = {}): Hono {
    const app = new Hono();

    // ── 两份独立的 vendor 安装 / 更新控制器（ssh2 已内置打包） ──
    const devbridgeController = createVendorInstallController<InstallerStatus, { version: string }>({
        title: "DevBridge CLI",
        readStatus: deps.devbridge?.readStatus ?? (() => readDevbridgeStatus()),
        install: deps.devbridge?.install ?? installDevbridge,
        fetchLatest: deps.devbridge?.fetchLatest ?? (async () => DEVBRIDGE_LATEST_MARKER),
        statusText: devbridgeStatusText,
        installingText: DEVBRIDGE_INSTALLING_TEXT,
        failPrefix: "DevBridge 安装失败",
    });

    const cloudflaredController = createVendorInstallController<InstallerStatus, { version: string }>({
        title: "cloudflared",
        readStatus: deps.cloudflared?.readStatus ?? (() => readCloudflaredStatus()),
        install: deps.cloudflared?.install ?? installCloudflared,
        fetchLatest: deps.cloudflared?.fetchLatest ?? fetchCloudflaredLatest,
        statusText: cloudflaredStatusText,
        installingText: CLOUDFLARED_INSTALLING_TEXT,
        failPrefix: "cloudflared 安装失败",
    });

    app.route("/", createVendorInstallRoutes(devbridgeController, "/vendor/devbridge"));
    app.route("/", createVendorInstallRoutes(cloudflaredController, "/vendor/cloudflare"));

    app.get("/settings", (c) => {
        try {
            return reply(c, toSettingsPayload());
        } catch (error) {
            getTunnelLog().error(
                `[tunnel] 设置读取失败: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
            return fail(c, "读取隧道配置失败，请检查服务端日志（扩展配置可能损坏）", 500);
        }
    });

    app.put("/settings", async (c) => {
        const parsed = await parseJsonBody(c);
        if (!parsed.ok) return parsed.response;

        if (!isPlainObject(parsed.body.ssh)) {
            return fail(c, "ssh 配置必须是对象", 400);
        }
        if (!isPlainObject(parsed.body.devbridge)) {
            return fail(c, "devbridge 配置必须是对象", 400);
        }
        if (!isPlainObject(parsed.body.cloudflare)) {
            return fail(c, "cloudflare 配置必须是对象", 400);
        }
        const sshRaw = parsed.body.ssh;
        const devbridgeRaw = parsed.body.devbridge;
        const cloudflareRaw = parsed.body.cloudflare;

        // ── 三页校验（任一失败整体拒绝：不写切片、不停 provider）──
        if (typeof sshRaw.adminPassword !== "string") {
            return fail(c, "ssh.adminPassword 必须是字符串", 400);
        }
        if (typeof devbridgeRaw.apiKey !== "string") {
            return fail(c, "devbridge.apiKey 必须是字符串", 400);
        }
        if (typeof cloudflareRaw.token !== "string") {
            return fail(c, "cloudflare.token 必须是字符串", 400);
        }

        const host = typeof sshRaw.host === "string" ? sshRaw.host.trim() : "";
        const adminUsername = typeof sshRaw.adminUsername === "string" && sshRaw.adminUsername.trim()
            ? sshRaw.adminUsername.trim()
            : "root";
        const port = parsePortInput(sshRaw.port, NaN);
        const remotePort = parsePortInput(sshRaw.remotePort, NaN);
        if (!Number.isInteger(port)) return fail(c, "SSH 端口必须是 1-65535 的整数", 400);
        if (!Number.isInteger(remotePort)) return fail(c, "公网监听端口必须是 1-65535 的整数", 400);

        const tunnelName = typeof devbridgeRaw.tunnelName === "string" && devbridgeRaw.tunnelName.trim()
            ? devbridgeRaw.tunnelName.trim()
            : DEVBRIDGE_DEFAULT_TUNNEL_NAME;

        const publicUrl = typeof cloudflareRaw.publicUrl === "string" ? cloudflareRaw.publicUrl.trim() : "";
        if (publicUrl && !PUBLIC_URL_PATTERN.test(publicUrl)) {
            return fail(c, "公网地址必须以 http:// 或 https:// 开头的完整 URL", 400);
        }

        try {
            const current = readTunnelProvidersConfig();
            const adminPassword = resolveMaskedSecret(sshRaw.adminPassword, current.ssh.adminPassword, { trim: false });
            const apiKey = resolveMaskedSecret(devbridgeRaw.apiKey, current.devbridge.apiKey);
            const token = resolveMaskedSecret(cloudflareRaw.token, current.cloudflare.token);

            // ── 先一次性写三切片（整体重建时旧扁平死键消失）──
            writeTunnelProvidersConfig({
                ssh: {
                    ...current.ssh,
                    host,
                    port,
                    remotePort,
                    adminUsername,
                    adminPassword,
                    autostart: sshRaw.autostart === true,
                },
                devbridge: {
                    apiKey,
                    tunnelName,
                    autostart: devbridgeRaw.autostart === true,
                },
                cloudflare: {
                    token,
                    publicUrl,
                    autostart: cloudflareRaw.autostart === true,
                },
            });

            // ── 后停：per-provider 保存即断开 ──
            const sshConnectionChanged = host !== current.ssh.host
                || port !== current.ssh.port
                || remotePort !== current.ssh.remotePort
                || adminUsername !== current.ssh.adminUsername
                || adminPassword !== current.ssh.adminPassword;
            if (sshConnectionChanged) {
                sshProvider.stop();
            }
            if (apiKey !== current.devbridge.apiKey) {
                devbridgeProvider.stop();
            }
            if (token !== current.cloudflare.token || publicUrl !== current.cloudflare.publicUrl) {
                cloudflareProvider.stop();
            }

            return reply(c, toSettingsPayload());
        } catch (error) {
            getTunnelLog().error(
                `[tunnel] 设置保存失败: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
            );
            return fail(c, "保存失败：写入扩展配置时发生意外错误，详见服务端日志", 500);
        }
    });

    return app;
}
