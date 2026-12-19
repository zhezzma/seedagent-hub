// src/extensions/agent-desktop/installer.ts
// agent-desktop CLI 按需安装器：npm registry 解析 dist-tags.latest → 取该版本
// 元数据（tarball URL + SRI）→ 下载校验解压到数据目录 vendor 位
// （<DATA_DIR>/vendor/agent-desktop/node_modules/agent-desktop）。
// 与 skills-cli 安装器同源机制（vendor-install.ts 承担下载/解压/原子顶替），
// 但 agent-desktop 上游零 npm 依赖且 tarball 自带全平台二进制
// （bin/agent-desktop-<platform>-<arch>[.exe] + Node 启动器 bin/agent-desktop），
// 无需 BFS 依赖闭包与 caret 选版器——安装器退化成「单包直装」。
//
// 版本策略（对齐 ocr / skills-cli 拍板）：永远装 dist-tags.latest——不钉版本，
// 上游坏了就修。AGENT_DESKTOP_PACKAGE_VERSION 环境变量可显式覆写（测试逃生门）。
//
// 刻意不走 npx / spawn npm：桌面端可能无 npm、运行时网络不确定、版本漂移全被
// 排除；技能侧安装命令只由「入口不存在」失败触发（SKILL.md），面板按钮是兜底。
// --ignore-scripts + 解压后显式跑一次包内 postinstall：上游 postinstall 负责
// 把 bundled 平台助手实体化成运行时名（macOS agent-desktop-macos-helper /
// Linux agent-desktop-linux-clipboard-owner；Windows 无助手仅做直链优化），
// 缺助手 Linux X11 clipboard-set 会 PLATFORM_NOT_SUPPORTED——跳过不是无副作用。
// 不交给 npm 生命周期是为了不受 npm 脚本配置影响；bundled 副本自带 .sha256
// sidecar，postinstall 走 bundled 分支纯本地复制，不会触发 GitHub 下载
// （postinstall.js:327-337：helper 实体化在 alreadyInstalled 短路之前，无网路径）。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { killProcessTree } from "../../shared/process-tree.js";
import {
    META_TIMEOUT_MS,
    downloadTarballToFile,
    extractTarball,
    fetchNpmLatestVersion,
    installVendorPayload,
} from "../../shared/vendor-install.js";

let configuredInstallDir: (() => string) | undefined;

export function configureAgentDesktopInstallDir(getDir: () => string): void {
    configuredInstallDir = getDir;
}

/** agent-desktop CLI 的 npm 包名（bin: agent-desktop → Node 启动器 + 平台二进制）。 */
export const AGENT_DESKTOP_PACKAGE = "agent-desktop";

/** postinstall 子进程超时上限（毫秒）：纯本地复制 bundled 助手，防上游脚本挂死卡住安装流程。 */
export const POSTINSTALL_TIMEOUT_MS = 120_000;
/** postinstall stderr 尾部滚动缓存上限（字符）：防异常输出无界拼接耗尽内存。 */
const POSTINSTALL_STDERR_MAX_CHARS = 8_192;

/** npm registry（可注入以便测试）。 */
const DEFAULT_REGISTRY = "https://registry.npmjs.org";

/**
 * CLI 安装位：<DATA_DIR>/vendor/agent-desktop（vendor 统一目录，见 paths.vendorRoot）。
 * node_modules/agent-desktop 标准布局与技能侧 npm install --prefix 失败驱动安装路径
 * 收敛同一落点，谁先装都一样。可用 AGENT_DESKTOP_INSTALL_DIR 环境变量覆盖
 * （测试逃生门，与 SKILLS_CLI_INSTALL_DIR 同风格）。
 */
export function agentDesktopInstallDir(): string {
    if (process.env.AGENT_DESKTOP_INSTALL_DIR) return process.env.AGENT_DESKTOP_INSTALL_DIR;
    if (!configuredInstallDir) {
        throw new Error("agent-desktop: install directory is not configured");
    }
    return configuredInstallDir();
}

export interface AgentDesktopInstallStatus {
    readonly installed: boolean;
    readonly version?: string;
}

/** 探测安装状态：读安装位置内 agent-desktop 包的 package.json（损坏 → 未安装，对齐 skills-cli 同语义）。 */
export function readAgentDesktopInstallStatus(installDir = agentDesktopInstallDir()): AgentDesktopInstallStatus {
    try {
        const pkgPath = join(installDir, "node_modules", AGENT_DESKTOP_PACKAGE, "package.json");
        if (!existsSync(pkgPath)) return { installed: false };
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        return { installed: true, version: typeof pkg.version === "string" ? pkg.version : undefined };
    } catch {
        return { installed: false };
    }
}

export async function fetchAgentDesktopLatestVersion(
    fetchImpl: typeof fetch = fetch,
    registryBase: string = DEFAULT_REGISTRY,
): Promise<string> {
    return fetchNpmLatestVersion(fetchImpl, registryBase, AGENT_DESKTOP_PACKAGE);
}

export interface AgentDesktopInstallDeps {
    readonly fetchImpl?: typeof fetch;
    readonly spawnImpl?: typeof spawn;
    readonly installDir?: string;
    readonly registryBase?: string;
    /** 覆盖包版本（测试注入；缺省 dist-tags.latest，AGENT_DESKTOP_PACKAGE_VERSION 亦可在生产覆写）。 */
    readonly version?: string;
    /** 覆盖 postinstall 超时上限（毫秒，测试注入用；默认 POSTINSTALL_TIMEOUT_MS）。 */
    readonly postinstallTimeoutMs?: number;
}

export interface AgentDesktopInstallResult {
    readonly version: string;
    readonly installDir: string;
}

/**
 * 安装（或重装/更新到最新）：解析版本 → 取 version 元数据（dist.tarball + 可选
 * integrity）→ 下载（SRI 校验）解压到 payload/node_modules/agent-desktop（npm
 * tarball 根目录 package/ 前缀，--strip-components=1 摊平）。原子顶替与 staging
 * 清理由 installVendorPayload 承担：中途失败不会留下半残安装（状态探测只看
 * agent-desktop package.json，半残会被误判为健康——所以必须整体顶替）。
 * 幂等：已有安装整体替换。无网络/校验失败/解压失败/postinstall 失败时抛错
 * （调用方转 error 文案；postinstall 跑在解压之后，失败=半残，绝不入主位）。
 * 解压成功后跑一次包内 postinstall（宿主 Node 执行，实体化 macOS/Linux 平台
 * 助手 + 直链优化）。tarball 约 30MB（自带全平台二进制），下载超时走 10 分钟档。
 */
/** 用宿主 Node 跑一次包内脚本（上游 postinstall），非零退出或超时视为安装失败（半残安装会被状态探测误判为健康）。stderr 在成功路径可能是正常日志（上游 log() 走 stderr），滚动保留尾部防内存无界增长，只在失败时携带。 */
function runNodeScript(
    spawnImpl: typeof spawn,
    scriptPath: string,
    timeoutMs: number = POSTINSTALL_TIMEOUT_MS,
): Promise<void> {
    return new Promise((resolvePromise, reject) => {
        const isPosix = process.platform !== "win32";
        const child = spawnImpl(process.execPath, [scriptPath], {
            windowsHide: true,
            stdio: ["ignore", "ignore", "pipe"],
            // POSIX 下启用独立进程组，便于超时后经 -pid 强杀整棵进程树、避免遗留孙进程
            detached: isPosix,
        });
        let settled = false;
        let stderr = "";
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (cb: () => void) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            cb();
        };
        child.stderr?.on("data", (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString();
            if (text.length >= POSTINSTALL_STDERR_MAX_CHARS) {
                stderr = text.slice(-POSTINSTALL_STDERR_MAX_CHARS);
            } else {
                stderr += text;
                if (stderr.length > POSTINSTALL_STDERR_MAX_CHARS) {
                    stderr = stderr.slice(-POSTINSTALL_STDERR_MAX_CHARS);
                }
            }
        });
        timer = setTimeout(() => {
            finish(() => {
                const fallbackKill = () => {
                    try {
                        child.kill?.("SIGKILL");
                    } catch {
                        /* ignore */
                    }
                };
                const timeoutErr = new Error(`postinstall 脚本执行超时（${timeoutMs}ms）：${stderr.trim().slice(-500) || scriptPath}`);
                // 等待 killProcessTree 完成后再 reject，防 Windows 下 rmSync(staging) 与 taskkill 竞态占用句柄；
                // POSIX 同时开启 detachedGroup 强杀整棵进程组。
                if (typeof child.pid === "number" && child.pid > 0) {
                    void (async () => {
                        await killProcessTree(child.pid!, {
                            detachedGroup: isPosix,
                            onFallback: fallbackKill,
                        });
                        reject(timeoutErr);
                    })();
                } else {
                    fallbackKill();
                    reject(timeoutErr);
                }
            });
        }, timeoutMs);
        timer.unref?.();
        child.on("error", (err: Error) => {
            finish(() => reject(err));
        });
        child.on("close", (code: number | null) => {
            finish(() => {
                if (code === 0) resolvePromise();
                else reject(new Error(`postinstall 脚本退出码 ${code}：${stderr.trim().slice(-500) || scriptPath}`));
            });
        });
    });
}

export async function installAgentDesktopCli(deps: AgentDesktopInstallDeps = {}): Promise<AgentDesktopInstallResult> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const spawnImpl = deps.spawnImpl ?? spawn;
    const registryBase = deps.registryBase ?? DEFAULT_REGISTRY;
    const installDir = deps.installDir ?? agentDesktopInstallDir();
    const version = deps.version ?? process.env.AGENT_DESKTOP_PACKAGE_VERSION ?? (await fetchAgentDesktopLatestVersion(fetchImpl, registryBase));

    const res = await fetchImpl(`${registryBase}/${AGENT_DESKTOP_PACKAGE}/${version}`, { signal: AbortSignal.timeout(META_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`查询 ${AGENT_DESKTOP_PACKAGE}@${version} 元数据失败：HTTP ${res.status}`);
    const meta = (await res.json()) as { dist?: { tarball?: unknown; integrity?: unknown } };
    const tarball = typeof meta.dist?.tarball === "string" ? meta.dist.tarball : undefined;
    if (!tarball) {
        throw new Error(`${AGENT_DESKTOP_PACKAGE}@${version} 元数据缺少 dist.tarball`);
    }
    const integrity = typeof meta.dist?.integrity === "string" ? meta.dist.integrity : undefined;

    await installVendorPayload({
        installDir,
        payloadName: "node_modules",
        build: async (payload, scratch) => {
            // tar 不会自建目标目录（测试哨兵：fake tar 对不存在的 dest 直接失败）
            const dest = join(payload, AGENT_DESKTOP_PACKAGE);
            mkdirSync(dest, { recursive: true });
            const tgz = join(scratch, `${AGENT_DESKTOP_PACKAGE}-${version}.tgz`);
            await downloadTarballToFile(fetchImpl, tarball, tgz, integrity, `${AGENT_DESKTOP_PACKAGE}@${version} 包`);
            await extractTarball(tgz, dest);
            // 上游 postinstall：把 bundled 平台助手实体化成运行时名（macOS 助手 /
            // Linux clipboard-owner，Windows 无助手仅做直链优化）——缺助手 Linux
            // X11 clipboard-set 报 PLATFORM_NOT_SUPPORTED。bundled 副本带 .sha256
            // sidecar，此路径纯本地复制，不会触发 GitHub 下载（postinstall.js:327-337）。
            await runNodeScript(spawnImpl, join(dest, "scripts", "postinstall.js"), deps.postinstallTimeoutMs);
        },
    });

    return { version, installDir };
}
