// src/extensions/open-code-review/installer.ts
// ocr 按需安装器：从 npm registry 解析最新版 launcher，再下载 launcher + 平台二进制
// tarball，校验 SRI 后解压到数据目录（paths.vendorRoot/open-code-review）。桌面/服务器两种发布形态均
// 不再随包携带 @alibaba-group/*（~55MB 二进制死重），由扩展设置面板的「安装」
// 按钮触发。下载/解压/staging 原子顶替等通用机制在 utils/vendor-install.ts，
// 这里只保留 ocr 特有知识（registry 元数据、平台包映射、布局契约）。
//
// 版本策略（2026-10 老板拍板）：永远装 dist-tags.latest——不钉版本。上游坏了就修
// （老板原话）。安装后状态行可对比 已装版本 vs 远程最新（fetchOcrLatestVersion）。
//
// 迁移说明（2026-09 vendor 统一化）：安装位从 <DATA_DIR>/ocr 直迁
// <DATA_DIR>/vendor/open-code-review，不做旧位迁移/兼容——升级后旧
// <DATA_DIR>/ocr 成为孤儿目录（无害残留），用户需在设置面板重装一次。
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    DEFAULT_NPM_REGISTRY,
    downloadTarballToFile,
    extractTarball,
    fetchNpmLatestVersion,
    fetchNpmVersionMeta,
    installVendorPayload,
} from "../../shared/vendor-install.js";

let configuredVendorDir: string | undefined;

export function configureOcrInstaller(opts: { vendorDir: string }): void {
    configuredVendorDir = opts.vendorDir;
}

/** ocr launcher 包名（平台二进制包名从其 optionalDependencies 动态取）。 */
export const OCR_LAUNCHER_PACKAGE = "@alibaba-group/open-code-review";

/** npm registry（可注入以便测试）。 */
const DEFAULT_REGISTRY = DEFAULT_NPM_REGISTRY;

/**
 * ocr 安装位：<DATA_DIR>/vendor/open-code-review（ctx.paths.vendorDir()）。
 * 可用 OCR_INSTALL_DIR 环境变量覆盖（测试逃生门，与 runner 的 OCR_BIN 同风格）。
 */
export function ocrInstallDir(): string {
    if (process.env.OCR_INSTALL_DIR) return process.env.OCR_INSTALL_DIR;
    if (!configuredVendorDir) throw new Error("[open-code-review] installer vendorDir not configured");
    return configuredVendorDir;
}

/** 安装位置内 launcher 包目录（布局契约单点：runner 与状态探测共用，防漂移）。 */
export function ocrLauncherPackageDir(installDir = ocrInstallDir()): string {
    return join(installDir, "node_modules", "@alibaba-group", "open-code-review");
}

/** 安装位置内 launcher 启动器路径（runner 解析链的直接命中目标）。 */
export function ocrLauncherPath(installDir = ocrInstallDir()): string {
    return join(ocrLauncherPackageDir(installDir), "bin", "ocr.js");
}

// 与 ocr 包 scripts/platform.js 的 PLATFORM_PKG 映射同源（不能 require 它——
// 安装前包根本不在盘），平台包名若上游变化需同步此表。
const OCR_PLATFORM_PKGS: Record<string, string> = {
    "darwin-arm64": "@alibaba-group/ocr-darwin-arm64",
    "darwin-x64": "@alibaba-group/ocr-darwin-x64",
    "linux-arm64": "@alibaba-group/ocr-linux-arm64",
    "linux-x64": "@alibaba-group/ocr-linux-x64",
    "win32-arm64": "@alibaba-group/ocr-win32-arm64",
    "win32-x64": "@alibaba-group/ocr-win32-x64",
};

export interface OcrInstallStatus {
    readonly installed: boolean;
    readonly version?: string;
}

/** 探测安装状态：读安装位置内 launcher 包的 package.json。 */
export function readOcrInstallStatus(installDir = ocrInstallDir()): OcrInstallStatus {
    try {
        const pkgPath = join(ocrLauncherPackageDir(installDir), "package.json");
        if (!existsSync(pkgPath)) return { installed: false };
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
        return { installed: true, version: typeof pkg.version === "string" ? pkg.version : undefined };
    } catch {
        return { installed: false };
    }
}

export interface OcrInstallDeps {
    readonly fetchImpl?: typeof fetch;
    readonly spawnImpl?: typeof spawn;
    readonly installDir?: string;
    readonly registryBase?: string;
    /** 覆盖“最新版本”解析结果（测试注入）。 */
    readonly version?: string;
}

export interface OcrInstallResult {
    readonly version: string;
    readonly installDir: string;
}

interface RegistryMeta {
    dist?: { tarball?: unknown; integrity?: unknown };
    optionalDependencies?: Record<string, string>;
}

async function fetchRegistryMeta(fetchImpl: typeof fetch, registryBase: string, pkgName: string, version: string): Promise<RegistryMeta> {
    return (await fetchNpmVersionMeta(fetchImpl, registryBase, pkgName, version)) as RegistryMeta;
}

/** 解析 launcher 的远程最新稳定版本（dist-tags.latest）。 */
export async function fetchOcrLatestVersion(
    fetchImpl: typeof fetch = fetch,
    registryBase: string = DEFAULT_REGISTRY,
): Promise<string> {
    return fetchNpmLatestVersion(fetchImpl, registryBase, OCR_LAUNCHER_PACKAGE);
}

/**
 * 安装（或重装/更新到最新）：解析 dist-tags.latest → launcher 包 + 当前平台二进制包。
 * 载荷 = installDir/node_modules（标准 node_modules 兄弟目录布局——launcher 的
 * scripts/platform.js 靠 require.resolve 向上找平台二进制包，布局不能变）。
 * 原子顶替与 staging 清理由 installVendorPayload 承担：中途失败不会留下
 * 「launcher 在、二进制缺」的半残安装（状态探测只看 launcher package.json，
 * 半残会被误判为健康）。
 * 幂等：已有安装会被整体替换。无网络/平台不支持/校验失败时抛错（调用方转 rpc error）。
 */
export async function installOcr(deps: OcrInstallDeps = {}): Promise<OcrInstallResult> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const registryBase = deps.registryBase ?? DEFAULT_REGISTRY;
    const installDir = deps.installDir ?? ocrInstallDir();

    const platformPkg = OCR_PLATFORM_PKGS[`${process.platform}-${process.arch}`];
    if (!platformPkg) {
        throw new Error(`当前平台（${process.platform}-${process.arch}）没有对应的 ocr 二进制包，无法安装。`);
    }

    // 安装目标版本：默认解析 latest（可注入覆盖）；平台包钉版从 launcher 的
    // optionalDependencies 动态取（正常与 launcher 同版本）。
    const version = deps.version ?? (await fetchOcrLatestVersion(fetchImpl, registryBase));
    const launcherMeta = await fetchRegistryMeta(fetchImpl, registryBase, OCR_LAUNCHER_PACKAGE, version);
    const launcherTarball = launcherMeta.dist?.tarball;
    if (typeof launcherTarball !== "string" || !launcherTarball) {
        throw new Error(`${OCR_LAUNCHER_PACKAGE}@${version} 元数据缺少 dist.tarball`);
    }
    const launcherIntegrity = launcherMeta.dist?.integrity;
    if (typeof launcherIntegrity !== "string" || !launcherIntegrity) {
        throw new Error(`${OCR_LAUNCHER_PACKAGE}@${version} 元数据缺少 dist.integrity，已中止安装`);
    }
    const pinnedPlatform = launcherMeta.optionalDependencies?.[platformPkg] ?? version;
    const platformMeta = await fetchRegistryMeta(fetchImpl, registryBase, platformPkg, pinnedPlatform);
    const platformTarball = platformMeta.dist?.tarball;
    if (typeof platformTarball !== "string" || !platformTarball) {
        throw new Error(`${platformPkg}@${pinnedPlatform} 元数据缺少 dist.tarball`);
    }
    const platformIntegrity = platformMeta.dist?.integrity;
    if (typeof platformIntegrity !== "string" || !platformIntegrity) {
        throw new Error(`${platformPkg}@${pinnedPlatform} 元数据缺少 dist.integrity，已中止安装`);
    }

    await installVendorPayload({
        installDir,
        payloadName: "node_modules",
        build: async (payload, scratch) => {
            await downloadTarballToFile(fetchImpl, launcherTarball, join(scratch, "launcher.tgz"), launcherIntegrity, "launcher 包");
            await downloadTarballToFile(fetchImpl, platformTarball, join(scratch, "platform.tgz"), platformIntegrity, "平台二进制包");
            for (const [name, tgz] of [
                ["open-code-review", join(scratch, "launcher.tgz")],
                [platformPkg.split("/")[1], join(scratch, "platform.tgz")],
            ] as const) {
                // tar 不会自建目标目录（测试哨兵：fake tar 对不存在的 dest 直接失败）
                const dest = join(payload, "@alibaba-group", name);
                mkdirSync(dest, { recursive: true });
                await extractTarball(tgz, dest);
            }
        },
    });

    return { version, installDir };
}
