// src/extensions/rea/installer.ts
// rea 运行时按需安装器：rea-agents（morluto/rea 的 npm 发行包）有 30+ 真实运行时
// 依赖（zod/pino/playwright-core/@modelcontextprotocol/* 等），不能走 vendor-install
// 的"单 tarball 解压"路径（那只处理包本体，不解析 node_modules）——改用 npm
// `install --prefix` 落到数据目录 vendor 位，依赖解析交给 npm。
//
// 版本策略沿用 ocr 先例（老板拍板）：永远装 dist-tags.latest，不钉版本；上游坏了
// 就修。安装位 <DATA_DIR>/vendor/rea（vendor 统一目录），REA_INSTALL_DIR 环境变量
// 可覆盖（测试逃生门，与 OCR_INSTALL_DIR 同风格）。
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

import {
    DEFAULT_NPM_REGISTRY,
    buildNpmInstallSpec,
    fetchNpmDistTagLatest,
    isWinCommandNotFound,
    runProcessWithTimeout,
} from "../../shared/npm-spawn.js";
import { installVendorPayload } from "../../shared/vendor-install.js";

let configuredVendorDir: string | undefined;

export function configureReaInstaller(opts: { vendorDir: string }): void {
    configuredVendorDir = opts.vendorDir;
}

/** rea 运行时包名（MCP 服务器入口 `rea mcp` 即该包 bin）。 */
export const REA_PACKAGE = "rea-agents";

/** npm registry（可注入以便测试）。 */
const DEFAULT_REGISTRY = DEFAULT_NPM_REGISTRY;

/** npm 安装超时：rea-agents 本体 ~8MB + 依赖树（playwright-core 等），放宽到 10 分钟。 */
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** node 版本探测超时。 */
const NODE_PROBE_TIMEOUT_MS = 10_000;

/** rea 上游声明的 Node 支持区间（package.json engines，2026-10 核对）。 */
const ENGINES_TEXT = "^22.19.0 || ^24.11.0 || >=26.0.0";

/** 安装位：<DATA_DIR>/vendor/rea。 */
export function reaInstallDir(): string {
    if (process.env.REA_INSTALL_DIR) return process.env.REA_INSTALL_DIR;
    if (!configuredVendorDir) throw new Error("[rea] installer vendorDir not configured");
    return configuredVendorDir;
}

/** 安装位置内 rea-agents 包目录（布局契约单点：runner 与状态探测共用，防漂移）。 */
export function reaPackageDir(installDir = reaInstallDir()): string {
    return join(installDir, "node_modules", REA_PACKAGE);
}

/** MCP 服务器启动文件（bin.rea → scripts/rea.mjs，相对包目录解析）。 */
export function reaEntryPath(installDir = reaInstallDir()): string | undefined {
    const pkgDir = reaPackageDir(installDir);
    try {
        const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
            bin?: Record<string, string> | string;
        };
        const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["rea"];
        if (typeof bin !== "string" || bin === "") return undefined;
        return join(pkgDir, bin);
    } catch {
        return undefined;
    }
}

export interface ReaInstallStatus {
    readonly installed: boolean;
    readonly version?: string;
    /** MCP 启动文件绝对路径（缺失说明包损坏，设置面板提示重装）。 */
    readonly entryPath?: string;
}

/** 探测安装状态：读安装位置内 rea-agents 包的 package.json + bin 解析。 */
export function readReaInstallStatus(installDir = reaInstallDir()): ReaInstallStatus {
    try {
        const pkgPath = join(reaPackageDir(installDir), "package.json");
        if (!existsSync(pkgPath)) return { installed: false };
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        const entryPath = reaEntryPath(installDir);
        if (typeof pkg.version !== "string") return { installed: false };
        return { installed: true, version: pkg.version, ...(entryPath ? { entryPath } : {}) };
    } catch {
        return { installed: false };
    }
}

export interface ReaInstallDeps {
    /** spawn 注入（测试）；缺省 node:child_process.spawn。 */
    readonly spawnImpl?: typeof spawn;
    /** 安装位注入（测试）。 */
    readonly installDir?: string;
    /** registry 基址注入（测试）。 */
    readonly registryBase?: string;
    /** 安装版本注入（测试）；缺省 dist-tags.latest。 */
    readonly version?: string;
    /** 平台注入（测试）；缺省 process.platform。 */
    readonly platform?: NodeJS.Platform;
    /** 安装超时注入（测试）；缺省 10 分钟。 */
    readonly timeoutMs?: number;
}

export interface ReaInstallResult {
    readonly version: string;
    readonly installDir: string;
}

/**
 * 安装 / 更新 rea 运行时：`npm install --prefix <installDir> rea-agents@<version>`。
 * 幂等（npm 覆盖同版本目录）；失败以 ReaInstallError 抛出，stderr 尾部随错误携带。
 * POSIX 直接参数数组 spawn（npm bin 有 shebang，无需 shell——顺带消除命令串拼接面）；
 * win32 保留 shell（npm.cmd）+ windowsHide + 超时 taskkill /T 杀进程树（不用 detached——
 * 它会让子进程拥有自己的控制台窗口，GUI 父进程下弹窗），
 * 避免 SIGKILL 只杀 cmd 不杀 npm 后并发写同一 --prefix 的 node_modules。
 */
export class ReaInstallError extends Error {
    constructor(
        message: string,
        readonly stderrTail?: string,
    ) {
        super(message);
        this.name = "ReaInstallError";
    }
}

export async function installRea(deps: ReaInstallDeps = {}): Promise<ReaInstallResult> {
    const installDir = deps.installDir ?? reaInstallDir();
    const registryBase = deps.registryBase ?? DEFAULT_REGISTRY;
    const version = deps.version ?? "latest";
    const spawnImpl = deps.spawnImpl ?? spawn;
    const isWin32 = (deps.platform ?? process.platform) === "win32";
    const timeoutMs = deps.timeoutMs ?? INSTALL_TIMEOUT_MS;

    await installVendorPayload({
        installDir,
        payloadName: "node_modules",
        build: async (_payloadDir, scratchDir) => {
            const specResult = buildNpmInstallSpec({
                installDir: scratchDir,
                packageSpec: `${REA_PACKAGE}@${version}`,
                registryBase,
                label: "rea 安装",
                enoentHint: "请确认本机已安装 Node.js / npm 并在 PATH 中可用",
                isWin32,
            });
            if (!specResult.ok) {
                throw new ReaInstallError(specResult.message);
            }
            const run = await runProcessWithTimeout(specResult.spec, spawnImpl, isWin32, timeoutMs);
            if (!run.ok) {
                if (run.kind === "timeout") {
                    throw new ReaInstallError(`rea 安装超时（${Math.round(timeoutMs / 60_000)} 分钟）`, run.tail);
                }
                throw new ReaInstallError(`npm 进程启动失败：${run.message}`);
            }
            if (run.code !== 0) {
                if (isWinCommandNotFound(isWin32, run.code, run.tail)) {
                    throw new ReaInstallError("未找到 npm 命令（请确认已安装 Node.js / npm）", run.tail || undefined);
                }
                throw new ReaInstallError(`npm install 退出码 ${run.code}`, run.tail || undefined);
            }
            // 安装后回读 staging 内实际落盘版本，损坏载荷拒绝原子顶替旧安装
            const status = readReaInstallStatus(scratchDir);
            if (!status.installed || !status.version) {
                throw new ReaInstallError(
                    `npm install 退出码 0 但安装位缺少 ${REA_PACKAGE} 包（布局漂移？）：${reaPackageDir(scratchDir)}`,
                );
            }
        },
    });

    const finalStatus = readReaInstallStatus(installDir);
    if (!finalStatus.installed || !finalStatus.version) {
        throw new ReaInstallError(
            `npm install 退出码 0 但安装位缺少 ${REA_PACKAGE} 包（布局漂移？）：${reaPackageDir(installDir)}`,
        );
    }
    return { version: finalStatus.version, installDir };
}

/** 查询 npm registry 上 rea-agents 的最新版本（设置面板"检查更新"用）。 */
export async function fetchReaLatestVersion(
    registryBase = DEFAULT_REGISTRY,
    fetchImpl: typeof fetch = fetch,
): Promise<string> {
    const result = await fetchNpmDistTagLatest(REA_PACKAGE, registryBase, fetchImpl);
    if (!result.ok) {
        throw new Error(result.reason);
    }
    return result.version;
}

// ─── node 版本探测（engines 区间外给出非致命警告） ────────────────────────

export interface NodeVersionCheck {
    readonly ok: boolean;
    /** 探测到的版本（解析失败为 undefined）。 */
    readonly version?: string;
    /** 人读结论（设置面板状态行直接用）。 */
    readonly message: string;
}

/** 把 engines 区间 ^22.19.0 || ^24.11.0 || >=26.0.0 落成显式判定（不引 semver 依赖）。 */
export function isNodeVersionSupported(version: string): boolean {
    // node --version 输出带 v 前缀（v22.19.0）
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
    if (!m) return false;
    const [major, minor] = [Number(m[1]), Number(m[2])];
    if (major >= 26) return true;
    if (major === 24) return minor >= 11;
    if (major === 22) return minor >= 19;
    return false;
}

function formatNodeVersionCheck(version: string): NodeVersionCheck {
    if (isNodeVersionSupported(version)) {
        return { ok: true, version, message: `node ${version} 满足 rea 要求（${ENGINES_TEXT}）。` };
    }
    return {
        ok: false,
        version,
        message:
            `node ${version} 不在 rea 支持区间（${ENGINES_TEXT}）内，工具可能运行异常——` +
            `安装受支持版本后在下方「node 可执行文件路径」指向它。`,
    };
}

/** 探测指定 node 可执行文件的版本并对照 engines 区间；失败/超时不致命，只影响状态文案。 */
export async function checkNodeVersion(nodePath: string, spawnImpl: typeof spawn = spawn): Promise<NodeVersionCheck> {
    if (spawnImpl === spawn && resolvePath(nodePath) === resolvePath(process.execPath)) {
        return formatNodeVersionCheck(process.version);
    }
    try {
        const output = await new Promise<string>((resolve, reject) => {
            // windowsHide：设置面板每次渲染都会跑版本探测，GUI 父进程下不能闪控制台窗；
            // 参数数组直接 spawn（node 为二进制可执行文件，禁 shell:true 阻断路径注入）
            const child = spawnImpl(nodePath, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
            let stdout = "";
            child.stdout?.on("data", (chunk: Buffer) => {
                stdout = `${stdout}${chunk}`;
            });
            const timer = setTimeout(() => {
                child.kill("SIGKILL");
                reject(new Error("版本探测超时"));
            }, NODE_PROBE_TIMEOUT_MS);
            child.on("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                if (code !== 0) reject(new Error(`退出码 ${code}`));
                else resolve(stdout.trim());
            });
        });
        return formatNodeVersionCheck(output);
    } catch (error) {
        return {
            ok: false,
            message: `node 版本探测失败（${error instanceof Error ? error.message : String(error)}）：` +
                `请检查「node 可执行文件路径」是否有效。`,
        };
    }
}
