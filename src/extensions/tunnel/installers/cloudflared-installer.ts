// src/extensions/tunnel/installers/cloudflared-installer.ts
// cloudflared 按需安装器：GitHub releases latest 元数据 → 平台资产 → sha256 强校验
// → staging 原子顶替到 <DATA_DIR>/vendor/tunnel/bin（复用 vendor-install 与
// binary-installer 骨架）。
//
// 校验和来源（裁定顺序）：
//   1. releases 元数据资产自带 digest 字段（"sha256:<hex>"）优先；
//   2. 缺失时回退下载旁文件 <资产 URL>.sha256；
//   3. 两者都拿不到 → 报错，强校验不落位（官方 checksums 文件 cloudflared-builtinSHA.txt
//      是内置证书指纹不含哈希，不可用）。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { META_TIMEOUT_MS } from "../../../shared/vendor-install.js";
import {
    cloudflaredAssetName,
    installBinary,
    spawnCapture,
    tunnelBinDir,
} from "./binary-installer.js";

/** cloudflared latest release 元数据 API（Accept header 为 GitHub API 规范要求）。 */
export const CLOUDFLARED_LATEST_API = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";

/** --version 探测超时。 */
const VERSION_TIMEOUT_MS = 5_000;

/** 安装器依赖注入面（统一约定 + 本安装器所需的平台/架构/超时覆盖，测试全 mock）。 */
export interface CloudflaredDeps {
    fetchImpl?: typeof fetch;
    spawnImpl?: typeof spawn;
    /** 原子顶替根，默认 <DATA_DIR>/vendor/tunnel（bin 载荷的父目录）。 */
    installDir?: string;
    /** 平台覆盖（默认 process.platform），POSIX 上测 win32 分支用。 */
    platform?: NodeJS.Platform;
    /** 架构覆盖（默认 process.arch），测试注入 arm64 等。 */
    arch?: string;
    /** --version 探测超时毫秒（默认 5000）。 */
    timeoutMs?: number;
}

export interface CloudflaredInstallResult {
    readonly version: string;
    readonly path: string;
}

export interface CloudflaredStatus {
    readonly installed: boolean;
    readonly version?: string;
}

interface GithubAsset {
    name?: unknown;
    browser_download_url?: unknown;
    digest?: unknown;
}

interface GithubReleaseMeta {
    tag_name?: unknown;
    assets?: GithubAsset[];
}

/** 查询 latest release 元数据（资产清单 + tag）。 */
async function fetchLatestRelease(fetchImpl: typeof fetch): Promise<GithubReleaseMeta> {
    const res = await fetchImpl(CLOUDFLARED_LATEST_API, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(META_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`查询 cloudflared releases 元数据失败：HTTP ${res.status}`);
    return (await res.json()) as GithubReleaseMeta;
}

/**
 * 解析资产 sha256（hex）：digest 字段优先，回退旁文件 <资产 URL>.sha256；
 * 旁文件拉取失败（网络/404）视为缺失而非报错——只有两条路都走不通才由调用方
 * 统一抛「强校验不落位」。旁文件内容形如 "<hex>  <文件名>"，取首个 64 位 hex。
 */
async function resolveSha256(fetchImpl: typeof fetch, asset: { url: string; digest?: string }): Promise<string | undefined> {
    const digestMatch = /^sha256:([0-9a-fA-F]{64})$/.exec(asset.digest ?? "");
    if (digestMatch) return digestMatch[1].toLowerCase();
    try {
        const res = await fetchImpl(`${asset.url}.sha256`, { signal: AbortSignal.timeout(META_TIMEOUT_MS) });
        if (!res.ok) return undefined;
        const m = /[0-9a-fA-F]{64}/.exec(await res.text());
        return m ? m[0].toLowerCase() : undefined;
    } catch {
        return undefined;
    }
}

/** cloudflared 二进制路径（bin 载荷内，win32 带 .exe）。 */
export function cloudflaredBinaryPath(installDir = dirname(tunnelBinDir()), platform: NodeJS.Platform = process.platform): string {
    return join(installDir, "bin", platform === "win32" ? "cloudflared.exe" : "cloudflared");
}

/**
 * 安装（或重装/更新到）最新版 cloudflared。幂等：整体顶替已有 bin 载荷。
 * 任何一步失败（元数据/资产缺失/校验失败）抛错且不落位。
 */
export async function installCloudflared(deps: CloudflaredDeps = {}): Promise<CloudflaredInstallResult> {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const platform = deps.platform ?? process.platform;
    const arch = deps.arch ?? process.arch;
    const installDir = deps.installDir ?? dirname(tunnelBinDir());

    const assetName = cloudflaredAssetName(platform, arch);
    const release = await fetchLatestRelease(fetchImpl);
    const tag = typeof release.tag_name === "string" ? release.tag_name.replace(/^v/, "") : "";
    if (!tag) throw new Error("cloudflared releases 元数据缺少 tag_name");

    const rawAsset = (release.assets ?? []).find((a) => a.name === assetName);
    const url = typeof rawAsset?.browser_download_url === "string" ? rawAsset.browser_download_url : undefined;
    if (!rawAsset || !url) throw new Error(`cloudflared 资产 ${assetName} 不在 latest release（${tag}）的资产清单中`);
    const digest = typeof rawAsset.digest === "string" ? rawAsset.digest : undefined;

    const sha256Hex = await resolveSha256(fetchImpl, { url, digest });
    if (!sha256Hex) {
        // 强校验不落位：无哈希的下载等于放弃供应链防线
        throw new Error(`cloudflared ${assetName} 拿不到 sha256（digest 字段与旁文件 .sha256 均缺失），已中止安装`);
    }

    // 落位文件名与 readCloudflaredStatus/cloudflaredBinaryPath 的探测契约保持一致
    // （bin/cloudflared(.exe)），不按资产原名落位（否则装完探测不到，C1）。
    const fileName = platform === "win32" ? "cloudflared.exe" : "cloudflared";
    const path = await installBinary({
        fetchImpl,
        installDir,
        payloadName: "bin",
        fileName,
        url,
        sha256Hex,
        label: `cloudflared ${assetName}@${tag}`,
        platform,
    });
    return { version: tag, path };
}

/**
 * 探测安装状态：bin 载荷存在即 installed；version 靠 spawn `<bin>/cloudflared(.exe)
 * --version` 解析（"cloudflared version 2026.x.y ..."）。探测失败不影响 installed
 * 判断（文件在就是装了），只是 version 缺失。永不 throw。
 */
export async function readCloudflaredStatus(deps: CloudflaredDeps = {}): Promise<CloudflaredStatus> {
    const spawnImpl = deps.spawnImpl ?? spawn;
    const platform = deps.platform ?? process.platform;
    const installDir = deps.installDir ?? dirname(tunnelBinDir());
    const binPath = cloudflaredBinaryPath(installDir, platform);
    if (!existsSync(binPath)) return { installed: false };
    const result = await spawnCapture(spawnImpl, binPath, ["--version"], deps.timeoutMs ?? VERSION_TIMEOUT_MS);
    const m = /cloudflared version (\d+\.\d+\.\d+)/.exec(result.stdout);
    return { installed: true, version: m?.[1] };
}
