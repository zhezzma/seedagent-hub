// src/extensions/tunnel/installers/devbridge-installer.ts
// DevBridge CLI 按需安装器：官方安装脚本通道（落位/PATH 均由官方脚本自管，
// 通常为 ~/.huawei/bin），与 vendor-install 的 npm/binary 通道不同——这里只负责
// 「拉官方脚本到暂存盘 → 执行 → 回读版本」。
//   - POSIX：下载 install.sh 到 installDir 暂存 → `bash <tmp> -s`（不用管道，
//     便于失败时拿到退出码与 stderr）；
//   - win32：下载官方 install.ps1（同源 latest 通道）→ powershell -File 执行；
//     脚本不存在（404）→ 报错并提示手动安装，不静默降级（裁定）。
//   - readDevbridgeStatus：spawn `devbridge version`（PATH 前插 ~/.huawei/bin），
//     解析首个 x.y.z，ok 判定 ≥0.2 语义（0.2+ 或任意 1.0+）。
import { spawn } from "node:child_process";
import { mkdirSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { DOWNLOAD_TIMEOUT_MS } from "../../../shared/vendor-install.js";
import { tunnelVendorDir } from "../runtime.js";
import { spawnCapture } from "./binary-installer.js";

/** 官方安装脚本源（仓库名 devbrige 为官方拼写，非笔误）。 */
export const DEVBRIDGE_INSTALL_SH_URL =
    "https://gitcode.com/CloudDeveloperDepartment/devbrige/releases/download/latest/install.sh";
export const DEVBRIDGE_INSTALL_PS1_URL =
    "https://gitcode.com/CloudDeveloperDepartment/devbrige/releases/download/latest/install.ps1";

/** 安装脚本执行超时（脚本内含下载，放宽到 5 分钟）。 */
const INSTALL_SCRIPT_TIMEOUT_MS = 5 * 60_000;
/** version 探测超时（裁定 5s）。 */
const VERSION_TIMEOUT_MS = 5_000;

/** 安装器依赖注入面（统一约定 + 平台/超时覆盖；测试全 mock，无网络）。 */
export interface DevbridgeDeps {
    fetchImpl?: typeof fetch;
    spawnImpl?: typeof spawn;
    /** 安装脚本下载暂存目录（官方脚本自管最终落位，此目录只是暂存盘）。 */
    installDir?: string;
    /** 平台覆盖（默认 process.platform），POSIX 上测 win32 分支用。 */
    platform?: NodeJS.Platform;
    /** 时间源覆盖（暂存文件名去重用），默认 Date.now。 */
    now?: () => number;
    /** version 探测超时毫秒（默认 5000）。 */
    timeoutMs?: number;
    /** 家目录覆盖（默认 os.homedir()），resolveDevbridgePath 的 ~/.huawei/bin 探测用。 */
    homeDir?: string;
}

export interface DevbridgeInstallResult {
    readonly version: string;
    readonly path: string;
}

export interface DevbridgeStatus {
    readonly installed: boolean;
    readonly version?: string;
    /** 版本是否满足要求（≥0.2 语义：0.2+ 或任意 1.0+）。 */
    readonly ok?: boolean;
}

/** 官方安装器在 POSIX 的落位目录（PATH 探测时前插）。homeDir 可注入（测试密封）。 */
function devbridgeBinDir(homeDir: string = homedir()): string {
    return join(homeDir, ".huawei", "bin");
}

/** 下载安装脚本文本；win32 的 ps1 不存在（404）按裁定报错并提示手动安装。 */
async function downloadInstallScript(
    fetchImpl: typeof fetch,
    url: string,
    platform: NodeJS.Platform,
): Promise<string> {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!res.ok) {
        if (platform === "win32") {
            // 不静默降级：明确告知源不可用与手动安装出路
            throw new Error(`DevBridge 官方 win32 安装脚本不可用（HTTP ${res.status}）：请手动安装，参考 ${url}`);
        }
        throw new Error(`下载 DevBridge 安装脚本失败（HTTP ${res.status}）: ${url}`);
    }
    return await res.text();
}

/**
 * 探测 devbridge 版本：spawn `devbridge version`，PATH 前插 ~/.huawei/bin（官方
 * 安装器落位点，当前 shell 的 PATH 可能尚未包含）。输出解析首个 x.y.z（容忍
 * "-release" 等后缀）。ok = ≥0.2（0.2+ 或任意 1.0+）：0.2.2-release → true、
 * 0.1.9 → false。探测失败（不在 PATH / 非零退出 / 输出无版本）→ {installed:false}，
 * 永不 throw。
 */
export async function readDevbridgeStatus(deps: DevbridgeDeps = {}): Promise<DevbridgeStatus> {
    const spawnImpl = deps.spawnImpl ?? spawn;
    // PATH 前插官方落位目录（~/.huawei/bin）：POSIX 安装器只写 shell rc，win32 官方
    // 脚本只写注册表 User PATH——都只对「之后新启动」的进程生效，长期运行的宿主
    // 进程 PATH 是安装前旧值，必须子 env 前插才能探测到（win32 libuv 按子 env
    // PATH 解析命令并自动补 .exe）
    const env = { ...process.env, PATH: `${devbridgeBinDir(deps.homeDir)}${delimiter}${process.env.PATH ?? ""}` };
    const result = await spawnCapture(spawnImpl, "devbridge", ["version"], deps.timeoutMs ?? VERSION_TIMEOUT_MS, { env });
    const m = /(\d+\.\d+\.\d+)/.exec(result.stdout);
    if (!result.ok || !m) return { installed: false };
    const [major, minor] = m[1].split(".").map(Number);
    return {
        installed: true,
        version: m[1],
        ok: major > 0 || (major === 0 && minor >= 2),
    };
}

/** 解析 devbridge 可执行路径：POSIX 沿 ~/.huawei/bin（缺省回退 PATH 名）；win32 用 where。 */
async function resolveDevbridgePath(
    spawnImpl: typeof spawn,
    platform: NodeJS.Platform,
    homeDir?: string,
): Promise<string> {
    // 优先官方落位目录（win32 带 .exe）；不在时 win32 走 where 兕底（子 env 前插
    // 同上，否则查的也是安装前旧 PATH），都拿不到回退裸名 PATH 解析
    const candidate = join(devbridgeBinDir(homeDir), platform === "win32" ? "devbridge.exe" : "devbridge");
    if (existsSync(candidate)) return candidate;
    if (platform !== "win32") return "devbridge";
    const env = { ...process.env, PATH: `${devbridgeBinDir(homeDir)}${delimiter}${process.env.PATH ?? ""}` };
    const result = await spawnCapture(spawnImpl, "where", ["devbridge"], VERSION_TIMEOUT_MS, { env });
    const first = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line !== "");
    return first ?? "devbridge";
}

/**
 * 安装（或重装）DevBridge CLI：官方脚本通道。脚本先经 fetch 下载到 installDir
 * 暂存再执行（避免管道：退出码/stderr 可靠，且不依赖系统 curl 的存在）。
 * 执行成功后回读状态确认可用，拿不到版本说明安装未生效，报错不产出假成功。
 */
export async function installDevbridge(deps: DevbridgeDeps = {}): Promise<DevbridgeInstallResult> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const spawnImpl = deps.spawnImpl ?? spawn;
    const platform = deps.platform ?? process.platform;
    const now = deps.now ?? Date.now;
    const stagingDir = deps.installDir ?? tunnelVendorDir();

    mkdirSync(stagingDir, { recursive: true });
    const scriptPath = join(stagingDir, `devbridge-install-${now()}.${platform === "win32" ? "ps1" : "sh"}`);
    try {
        const url = platform === "win32" ? DEVBRIDGE_INSTALL_PS1_URL : DEVBRIDGE_INSTALL_SH_URL;
        const scriptText = await downloadInstallScript(fetchImpl, url, platform);
        // powershell.exe（5.1）对无 BOM 文件按 ANSI/GBK 解读，官方脚本含中文注释时多字节
        // 错配会吞掉引号/花括号 → ParserError（MissingEndCurlyBrace）；补 UTF-8 BOM 让
        // 5.1 正确识别编码。POSIX bash 不受影响，不加
        writeFileSync(scriptPath, (platform === "win32" ? "\ufeff" : "") + scriptText, "utf8");

        const run =
            platform === "win32"
                ? await spawnCapture(
                      spawnImpl,
                      "powershell.exe",
                      // -File 执行暂存脚本（非 iex 管道）；ExecutionPolicy Bypass
                      // 是跑本地已下载脚本的常规放行，不改变系统策略
                      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
                      INSTALL_SCRIPT_TIMEOUT_MS,
                  )
                : await spawnCapture(spawnImpl, "bash", [scriptPath, "-s"], INSTALL_SCRIPT_TIMEOUT_MS);
        if (!run.ok) {
            throw new Error(`DevBridge 官方安装脚本执行失败（exit ${run.code}）: ${run.stderr.slice(-400).trim()}`);
        }

        const status = await readDevbridgeStatus({ spawnImpl, timeoutMs: deps.timeoutMs, homeDir: deps.homeDir });
        if (!status.installed || !status.version) {
            // 脚本成功但命令不可用：多半是 PATH 未刷新（新目录尚未进当前环境）
            throw new Error("DevBridge 安装脚本执行成功，但 devbridge 命令仍不可用（PATH 可能未刷新，重开终端后重试）");
        }
        return { version: status.version, path: await resolveDevbridgePath(spawnImpl, platform, deps.homeDir) };
    } finally {
        // 暂存脚本一次性，无论成败都清理
        rmSync(scriptPath, { force: true });
    }
}
