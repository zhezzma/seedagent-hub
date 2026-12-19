// tests/extensions/tunnel/installers/cloudflared-installer.test.ts
// cloudflared 安装器测试：GitHub releases latest API 元数据（Accept header + 资产
// browser_download_url）→ sha256 校验（digest 字段优先，旁文件 .sha256 回退，皆缺
// 报错不落位）→ staging 原子顶替 → readCloudflaredStatus 的 --version 解析。
// fetch/spawn 全 mock，无网络。
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { spawn as spawnType } from "node:child_process";

import {
    CLOUDFLARED_LATEST_API,
    installCloudflared,
    readCloudflaredStatus,
} from "@/extensions/tunnel/installers/cloudflared-installer.js";

const tmpDirs: string[] = [];
afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

const DOWNLOAD_BASE = "https://github.test/cloudflare/cloudflared/releases/download/2026.10.1";
const BINARY = Buffer.from("fake-cloudflared-2026.10.1\n");
const SHA = createHash("sha256").update(BINARY).digest("hex");

interface Asset {
    name: string;
    browser_download_url: string;
    digest?: string;
}

/**
 * mock fetch：API URL 回 releases JSON（可配资产与 tag），任一资产的 browser_download_url
 * 回二进制，对应 `<资产 URL>.sha256` 回旁文件文本（可配）。记录 (url, init) 供断言。
 */
function githubFetch(opts: { assets: Asset[]; sidecar?: string; tag?: string; sidecarStatus?: number } = { assets: [] }) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const linuxUrl = `${DOWNLOAD_BASE}/cloudflared-linux-amd64`;
    const impl = (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        if (url === CLOUDFLARED_LATEST_API) {
            return {
                ok: true,
                status: 200,
                json: async () => ({
                    tag_name: opts.tag ?? "2026.10.1",
                    assets: opts.assets.map((a) => ({
                        name: a.name,
                        browser_download_url: a.browser_download_url,
                        ...(a.digest ? { digest: a.digest } : {}),
                    })),
                }),
            } as unknown as Response;
        }
        if (opts.assets.some((a) => a.browser_download_url === url)) {
            return {
                ok: true,
                status: 200,
                arrayBuffer: async () => BINARY.buffer.slice(BINARY.byteOffset, BINARY.byteOffset + BINARY.byteLength),
            } as unknown as Response;
        }
        if (opts.assets.some((a) => `${a.browser_download_url}.sha256` === url)) {
            if (opts.sidecarStatus && opts.sidecarStatus !== 200) {
                return { ok: false, status: opts.sidecarStatus } as unknown as Response;
            }
            return { ok: true, status: 200, text: async () => opts.sidecar ?? "" } as unknown as Response;
        }
        return { ok: false, status: 404 } as unknown as Response;
    }) as unknown as typeof fetch;
    return { impl, calls, linuxUrl };
}

const linuxAsset = (digest?: string): Asset => ({
    name: "cloudflared-linux-amd64",
    browser_download_url: `${DOWNLOAD_BASE}/cloudflared-linux-amd64`,
    ...(digest ? { digest } : {}),
});

const win64Asset = (digest?: string): Asset => ({
    name: "cloudflared-windows-amd64.exe",
    browser_download_url: `${DOWNLOAD_BASE}/cloudflared-windows-amd64.exe`,
    ...(digest ? { digest } : {}),
});

/** spawn mock：匹配 (cmd, args) 回放 stdout / 退出码，并记录调用。 */
function spawnWith(results: Array<{ when: (cmd: string, args: string[]) => boolean; stdout?: string; code?: number }>) {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const impl = ((cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill(): void };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => undefined;
        const hit = results.find((r) => r.when(cmd, args));
        setImmediate(() => {
            if (hit?.stdout) child.stdout.emit("data", Buffer.from(hit.stdout));
            child.emit("close", hit?.code ?? 0);
        });
        return child;
    }) as unknown as typeof spawnType;
    return { impl, calls };
}

describe("installCloudflared", () => {
    it("digest 字段优先：API 取资产 URL → sha256 校验 → staging 顶替到 bin/", async () => {
        const installDir = makeTemp("cf-ok-");
        const { impl, calls, linuxUrl } = githubFetch({ assets: [linuxAsset(`sha256:${SHA}`)] });
        const result = await installCloudflared({
            fetchImpl: impl,
            installDir,
            platform: "linux",
            arch: "x64",
        });
        expect(result.version).toBe("2026.10.1");
        // 落位文件名与 status 探测契约一致：bin/cloudflared（非资产原名，C1）
        expect(result.path).toBe(join(installDir, "bin", "cloudflared"));
        expect(existsSync(result.path)).toBe(true);
        // releases 元数据请求必须带 GitHub API 的 Accept header（裁定要求）
        const apiCall = calls.find((c) => c.url === CLOUDFLARED_LATEST_API);
        expect((apiCall?.init?.headers as Record<string, string>).Accept).toBe("application/vnd.github+json");
        // digest 命中时不再请求旁文件
        expect(calls.some((c) => c.url === `${linuxUrl}.sha256`)).toBe(false);
    });

    it("digest 缺失 → 回退旁文件 <资产 URL>.sha256", async () => {
        const installDir = makeTemp("cf-sidecar-");
        const { impl, calls, linuxUrl } = githubFetch({
            assets: [linuxAsset()],
            sidecar: `${SHA}  cloudflared-linux-amd64\n`,
        });
        const result = await installCloudflared({ fetchImpl: impl, installDir, platform: "linux", arch: "x64" });
        expect(result.version).toBe("2026.10.1");
        expect(result.path).toBe(join(installDir, "bin", "cloudflared"));
        expect(existsSync(join(installDir, "bin", "cloudflared"))).toBe(true);
        expect(calls.some((c) => c.url === `${linuxUrl}.sha256`)).toBe(true);
    });

    it("digest 与旁文件都拿不到 → 报错且不落位（强校验不落位裁定）", async () => {
        const installDir = makeTemp("cf-nosha-");
        const { impl } = githubFetch({ assets: [linuxAsset()], sidecarStatus: 404 });
        await expect(
            installCloudflared({ fetchImpl: impl, installDir, platform: "linux", arch: "x64" }),
        ).rejects.toThrow(/sha256/);
        expect(existsSync(join(installDir, "bin"))).toBe(false);
    });

    it("校验和不匹配 → 报错且不落位", async () => {
        const installDir = makeTemp("cf-mismatch-");
        const { impl } = githubFetch({ assets: [linuxAsset(`sha256:${"0".repeat(64)}`)] });
        await expect(
            installCloudflared({ fetchImpl: impl, installDir, platform: "linux", arch: "x64" }),
        ).rejects.toThrow(/校验失败/);
        expect(existsSync(join(installDir, "bin"))).toBe(false);
    });

    it("当前平台资产不在 latest release → 明确报错", async () => {
        const installDir = makeTemp("cf-noasset-");
        const { impl } = githubFetch({ assets: [linuxAsset(`sha256:${SHA}`)] });
        await expect(
            installCloudflared({ fetchImpl: impl, installDir, platform: "win32", arch: "arm64" }),
        ).rejects.toThrow(/cloudflared-windows-arm64\.exe/);
    });

    it("releases API 失败 → 报错", async () => {
        const impl = (async () => ({ ok: false, status: 403 } as unknown as Response)) as unknown as typeof fetch;
        await expect(
            installCloudflared({ fetchImpl: impl, installDir: makeTemp("cf-api-"), platform: "linux", arch: "x64" }),
        ).rejects.toThrow(/HTTP 403/);
    });
});

describe("readCloudflaredStatus", () => {
    it("二进制不存在 → {installed:false}", async () => {
        const { impl } = spawnWith([]);
        expect(await readCloudflaredStatus({ spawnImpl: impl, installDir: makeTemp("cf-st-"), platform: "linux" })).toEqual({
            installed: false,
        });
    });

    it("--version 解析 cloudflared version 2026.x.y", async () => {
        const installDir = makeTemp("cf-ver-");
        mkdirSync(join(installDir, "bin"), { recursive: true });
        writeFileSync(join(installDir, "bin", "cloudflared"), "bin", "utf8");
        const { impl, calls } = spawnWith([
            { when: (cmd) => cmd.endsWith("cloudflared"), stdout: "cloudflared version 2026.10.1 (built 2026-10-01T00:00:00Z)\n" },
        ]);
        const status = await readCloudflaredStatus({ spawnImpl: impl, installDir, platform: "linux" });
        expect(status).toEqual({ installed: true, version: "2026.10.1" });
        expect(calls[0]?.args).toEqual(["--version"]);
    });

    it("win32：探测 bin/cloudflared.exe；输出不可解析 → installed:true 但 version 缺失", async () => {
        const installDir = makeTemp("cf-win-");
        mkdirSync(join(installDir, "bin"), { recursive: true });
        writeFileSync(join(installDir, "bin", "cloudflared.exe"), "bin", "utf8");
        const { impl, calls } = spawnWith([{ when: (cmd) => cmd.endsWith("cloudflared.exe"), stdout: "garbage output" }]);
        const status = await readCloudflaredStatus({ spawnImpl: impl, installDir, platform: "win32" });
        expect(status.installed).toBe(true);
        expect(status.version).toBeUndefined();
        expect(calls[0]?.cmd).toBe(join(installDir, "bin", "cloudflared.exe"));
    });
});

describe("installCloudflared → readCloudflaredStatus 往返（C1 落位名契约）", () => {
    it("POSIX：install 成功后同一 installDir 探测 installed:true 且 version 解析正确", async () => {
        const installDir = makeTemp("cf-rt-posix-");
        const { impl: fetchImpl } = githubFetch({ assets: [linuxAsset(`sha256:${SHA}`)] });
        const result = await installCloudflared({ fetchImpl, installDir, platform: "linux", arch: "x64" });
        expect(result.path).toBe(join(installDir, "bin", "cloudflared"));
        const { impl: spawnImpl, calls } = spawnWith([
            { when: (cmd) => cmd.endsWith("cloudflared"), stdout: "cloudflared version 2026.10.1 (built 2026-10-01T00:00:00Z)\n" },
        ]);
        const status = await readCloudflaredStatus({ spawnImpl, installDir, platform: "linux" });
        expect(status).toEqual({ installed: true, version: "2026.10.1" });
        expect(calls[0]?.cmd).toBe(join(installDir, "bin", "cloudflared"));
        expect(calls[0]?.args).toEqual(["--version"]);
    });

    it("win32：install 落位 cloudflared.exe，同一 installDir 探测 installed:true 且 version 解析正确", async () => {
        const installDir = makeTemp("cf-rt-win-");
        const { impl: fetchImpl } = githubFetch({ assets: [win64Asset(`sha256:${SHA}`)] });
        const result = await installCloudflared({ fetchImpl, installDir, platform: "win32", arch: "x64" });
        expect(result.path).toBe(join(installDir, "bin", "cloudflared.exe"));
        expect(existsSync(result.path)).toBe(true);
        const { impl: spawnImpl, calls } = spawnWith([
            { when: (cmd) => cmd.endsWith("cloudflared.exe"), stdout: "cloudflared version 2026.10.1\n" },
        ]);
        const status = await readCloudflaredStatus({ spawnImpl, installDir, platform: "win32" });
        expect(status).toEqual({ installed: true, version: "2026.10.1" });
        expect(calls[0]?.cmd).toBe(join(installDir, "bin", "cloudflared.exe"));
    });
});
