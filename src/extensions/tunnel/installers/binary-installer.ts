// src/extensions/tunnel/installers/binary-installer.ts
// tunnel 二进制安装器骨架：cloudflared / devbridge 等平台二进制的共用底座——
//   - tunnelBinDir()：<DATA_DIR>/vendor/tunnel/bin（cloudflared 落位处）；
//   - cloudflaredAssetName()：OS×arch → 官方资产文件名（表驱动，win32 带 .exe）；
//   - installBinary()：下载 → sha256 强校验 → installVendorPayload staging 原子顶替；
//   - spawnCapture()：子进程输出捕获（超时兜底、永不 reject），--version 探测用。
// 单文件二进制载荷，顶替单位是 bin/ 目录（与 node_modules 同层互不干扰）。
import { spawn } from "node:child_process";
import { chmod, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { downloadToBuffer, hexToIntegrity, installVendorPayload } from "../../../shared/vendor-install.js";
import { tunnelVendorDir } from "../runtime.js";

/** cloudflared 落位目录（也是 installVendorPayload 的顶替单位「bin 载荷」）。 */
export function tunnelBinDir(): string {
    return tunnelVendorDir("bin");
}

/**
 * cloudflared 官方资产名表（{platform}:{arch} → 文件名，win32 带 .exe）。
 * 注意：上游 darwin 资产是 .tgz 打包形态（需要解压通道），当前按需安装场景是
 * 服务器 linux / 桌面 win32，暂不收录；需要时在表里补一行并接解压。
 * Node 的 process.arch（x64/ia32）与 cloudflared 命名（amd64/386）不同，见
 * normalizeArch。
 */
const CLOUDFLARED_ASSET_TABLE: Record<string, string> = {
    "linux:amd64": "cloudflared-linux-amd64",
    "linux:arm64": "cloudflared-linux-arm64",
    "linux:arm": "cloudflared-linux-arm",
    "linux:386": "cloudflared-linux-386",
    "win32:amd64": "cloudflared-windows-amd64.exe",
    "win32:arm64": "cloudflared-windows-arm64.exe",
    "win32:386": "cloudflared-windows-386.exe",
};

/** Node process.arch → cloudflared 资产命名（其余架构名两边一致，原样透传）。 */
function normalizeArch(arch: string): string {
    if (arch === "x64") return "amd64";
    if (arch === "ia32") return "386";
    return arch;
}

/** OS×arch → cloudflared 官方资产文件名；不支持的平台:arch 组合明确抛错（不猜文件名）。 */
export function cloudflaredAssetName(platform: NodeJS.Platform, arch: string): string {
    const name = CLOUDFLARED_ASSET_TABLE[`${platform}:${normalizeArch(arch)}`];
    if (!name) {
        throw new Error(
            `cloudflared 资产不支持的平台:架构组合 ${platform}:${arch}（已支持: ${Object.keys(CLOUDFLARED_ASSET_TABLE).join(", ")}）`,
        );
    }
    return name;
}

export interface BinaryInstallOptions {
    fetchImpl: typeof fetch;
    /** 原子顶替根（staging 亦在此目录内，保证同卷 rename 原子）。 */
    installDir: string;
    /** 顶替单位（载荷目录名）。cloudflared 用 "bin"。 */
    payloadName: string;
    /** 载荷内的二进制文件名（win32 需带 .exe）。 */
    fileName: string;
    /** 下载 URL。 */
    url: string;
    /** 期望 sha256（64 位 hex）。强校验：拿不到或不匹配绝不落位。 */
    sha256Hex: string;
    /** 报错/日志里的人类可读标签。 */
    label: string;
    /** 平台分支（POSIX 置可执行位；win32 不需要）。 */
    platform: NodeJS.Platform;
}

/**
 * 通用二进制安装：下载 → sha256 校验 → 写入 staging 载荷 → 原子顶替。
 * 校验失败抛错且旧载荷原样保留（半残/被调包的二进制比缺失更危险）。
 * 返回二进制最终路径。
 */
export async function installBinary(opts: BinaryInstallOptions): Promise<string> {
    if (!/^[0-9a-fA-F]{64}$/.test(opts.sha256Hex)) {
        // 格式防线：非法 hex 若放行，会以「base64 包装后的垃圾值」参与比对，
        // 错误信息不可读；这里前置拦截
        throw new Error(`${opts.label} 的 sha256 期望值格式非法（需 64 位 hex）`);
    }
    const finalPayload = await installVendorPayload({
        installDir: opts.installDir,
        payloadName: opts.payloadName,
        build: async (payloadDir) => {
            const buf = await downloadToBuffer(opts.fetchImpl, opts.url, {
                // hex → SRI 转换后复用 vendor-install 的统一校验路径
                integrity: hexToIntegrity("sha256", opts.sha256Hex),
                label: opts.label,
            });
            const dest = join(payloadDir, opts.fileName);
            await writeFile(dest, buf);
            // win32 无 POSIX 执行位概念（spawn 时由系统按扩展名解析）
            if (opts.platform !== "win32") await chmod(dest, 0o755);
        },
    });
    return join(finalPayload, opts.fileName);
}

/** 子进程句柄最小形状：只依赖 stdout/stderr/on/kill，测试里用普通对象 mock。 */
interface ChildProcessLike {
    stdout?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    stderr?: { on(event: "data", listener: (chunk: Buffer) => void): unknown } | null;
    on(event: "close", listener: (code: number | null) => void): unknown;
    on(event: "error", listener: (error: Error) => void): unknown;
    /** 超时兜底时强杀子进程用；测试 mock 可省略。 */
    kill?(): void;
}

export interface SpawnCaptureResult {
    /** exit 0 且无 spawn error / 超时。 */
    ok: boolean;
    code: number | null;
    stdout: string;
    stderr: string;
}

/**
 * 子进程输出捕获：windowsHide 不弹窗；超时强杀按失败处理；任何异常（spawn
 * error / 启动抛错）都不 reject——状态探测语义是「拿不到就当不可用」，
 * 由调用方检查 ok 自行决定报错还是降级。
 */
export function spawnCapture(
    spawnImpl: typeof spawn,
    command: string,
    args: string[],
    timeoutMs = 5_000,
    opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<SpawnCaptureResult> {
    return new Promise((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const settle = (result: SpawnCaptureResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        try {
            const child: ChildProcessLike = spawnImpl(command, args, {
                windowsHide: true,
                ...(opts.env ? { env: opts.env } : {}),
            });
            timer = setTimeout(() => {
                // 版本探测类命令正常毫秒级返回，超时大概率是进程挂起，强杀止损
                child.kill?.();
                settle({ ok: false, code: null, stdout, stderr });
            }, timeoutMs);
            timer.unref?.();
            child.stdout?.on("data", (chunk) => {
                stdout += chunk.toString("utf8");
            });
            child.stderr?.on("data", (chunk) => {
                stderr += chunk.toString("utf8");
            });
            child.on("close", (code) => settle({ ok: code === 0, code, stdout, stderr }));
            child.on("error", (error) => settle({ ok: false, code: null, stdout, stderr: `${stderr}${String(error)}` }));
        } catch (error) {
            settle({ ok: false, code: null, stdout, stderr: String(error) });
        }
    });
}
