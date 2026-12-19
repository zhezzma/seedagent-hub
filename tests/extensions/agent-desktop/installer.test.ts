// tests/extensions/agent-desktop/installer.test.ts
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CORRUPT_TGZ_BUFFER, makeTgzBuffer, tgzResponse } from "../../helpers/tgz-fixture.js";

const { killProcessTreeOverride } = vi.hoisted(() => ({
    killProcessTreeOverride: { impl: null as ((pid: number, opts?: any) => Promise<void>) | null },
}));

vi.mock("@/shared/process-tree.js", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/shared/process-tree.js")>();
    return {
        ...actual,
        killProcessTree: (pid: number, opts?: any) => {
            if (killProcessTreeOverride.impl) return killProcessTreeOverride.impl(pid, opts);
            return actual.killProcessTree(pid, opts);
        },
    };
});

import {
    fetchAgentDesktopLatestVersion,
    installAgentDesktopCli,
    readAgentDesktopInstallStatus,
} from "@/extensions/agent-desktop/installer.js";

const BASE = "https://registry.test";
const AD_VERSION = "1.1.0";

let validTgzBuf!: Buffer;
beforeAll(async () => {
    validTgzBuf = await makeTgzBuffer({
        "package/package.json": JSON.stringify({ name: "agent-desktop", version: "0.0.0-fake" }),
        "package/bin/agent-desktop": "#!/usr/bin/env node\n// fake launcher",
        "package/bin/agent-desktop-win32-x64.exe": "fake exe",
        "package/scripts/postinstall.js": "// fake postinstall",
    });
});

function jsonResponse(body: unknown) {
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

interface PackageStub {
    versions: string[];
    latest?: string;
    integrity?: Record<string, string>;
    missingTarball?: string[];
    corruptTarball?: boolean;
}

function fakeFetch(stub: PackageStub) {
    const calls: string[] = [];
    const impl = (async (url: string) => {
        calls.push(url);
        if (url.endsWith(".tgz")) {
            return tgzResponse(stub.corruptTarball ? CORRUPT_TGZ_BUFFER : validTgzBuf);
        }
        const segments = url.slice(BASE.length + 1).split("/");
        if (segments.length === 1) {
            return jsonResponse({
                "dist-tags": { latest: stub.latest ?? stub.versions[stub.versions.length - 1] },
                versions: Object.fromEntries(stub.versions.map((v) => [v, {}])),
            });
        }
        const version = segments[1];
        if (stub.missingTarball?.includes(version)) {
            return jsonResponse({ dist: {} });
        }
        return jsonResponse({
            dist: {
                tarball: `${BASE}/agent-desktop-${version}.tgz`,
                ...(stub.integrity?.[version] ? { integrity: stub.integrity[version] } : {}),
            },
        });
    }) as unknown as typeof fetch;
    return { impl, calls };
}

function defaultStub(): PackageStub {
    return { versions: [AD_VERSION], latest: AD_VERSION };
}

function fakeSpawn(opts: {
    postinstallExit?: number;
    postinstallHang?: boolean;
    postinstallPid?: number;
    postinstallStderrChunks?: string[];
} = {}) {
    const calls: Array<{ cmd: string; args: string[]; options?: Record<string, unknown> }> = [];
    const killedSignals: Array<string | number | undefined> = [];
    const impl = ((_cmd: string, args: string[], spawnOpts?: Record<string, unknown>) => {
        calls.push({ cmd: _cmd, args: [...args], options: spawnOpts });
        const exitCode = opts.postinstallExit ?? 0;
        const child = new EventEmitter() as EventEmitter & {
            pid?: number;
            stderr: EventEmitter;
            kill: (sig?: string | number) => boolean;
        };
        if (opts.postinstallPid !== undefined) {
            child.pid = opts.postinstallPid;
        }
        child.stderr = new EventEmitter();
        child.kill = vi.fn((sig?: string | number) => {
            killedSignals.push(sig);
            return true;
        });
        if (opts.postinstallStderrChunks) {
            setImmediate(() => {
                for (const chunk of opts.postinstallStderrChunks!) {
                    child.stderr.emit("data", Buffer.from(chunk));
                }
                if (!opts.postinstallHang) child.emit("close", exitCode);
            });
        } else if (!opts.postinstallHang) {
            setImmediate(() => child.emit("close", exitCode));
        }
        return child;
    }) as unknown as typeof import("node:child_process").spawn & {
        calls: Array<{ cmd: string; args: string[]; options?: Record<string, unknown> }>;
        killedSignals: Array<string | number | undefined>;
    };
    impl.calls = calls;
    impl.killedSignals = killedSignals;
    return impl;
}

function seedOldPayload(installDir: string) {
    mkdirSync(join(installDir, "node_modules", "agent-desktop"), { recursive: true });
    writeFileSync(join(installDir, "node_modules", "agent-desktop", "package.json"), JSON.stringify({ name: "agent-desktop", version: "0.9.0" }), "utf8");
}

describe("fetchAgentDesktopLatestVersion", () => {
    it("解析 dist-tags.latest；缺失时抛错", async () => {
        const { impl } = fakeFetch(defaultStub());
        await expect(fetchAgentDesktopLatestVersion(impl, BASE)).resolves.toBe(AD_VERSION);
        const badFetch = (async () => jsonResponse({ versions: {} })) as unknown as typeof fetch;
        await expect(fetchAgentDesktopLatestVersion(badFetch, BASE)).rejects.toThrow();
    });
});

describe("installAgentDesktopCli", () => {
    it("正常安装（无 integrity 亦可）：零闭包请求序列 + 解压后跑 postinstall 实体化平台助手", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const { impl, calls } = fakeFetch(defaultStub());
        const spawn = fakeSpawn();
        const result = await installAgentDesktopCli({ fetchImpl: impl, spawnImpl: spawn, installDir, registryBase: BASE });
        expect(result).toEqual({ version: AD_VERSION, installDir });
        expect(calls).toEqual([`${BASE}/agent-desktop`, `${BASE}/agent-desktop/${AD_VERSION}`, `${BASE}/agent-desktop-${AD_VERSION}.tgz`]);
        // 解压已改纯 JS tar-stream，仅 spawn 宿主 Node 跑包内 postinstall
        expect(spawn.calls).toHaveLength(1);
        expect(spawn.calls[0].cmd).toBe(process.execPath);
        expect(spawn.calls[0].args).toHaveLength(1);
        expect(spawn.calls[0].args[0].endsWith(join("node_modules", "agent-desktop", "scripts", "postinstall.js"))).toBe(true);
        expect(existsSync(join(installDir, "node_modules", "agent-desktop", "package.json"))).toBe(true);
        expect(existsSync(join(installDir, "node_modules", "agent-desktop", "bin", "agent-desktop"))).toBe(true);
        expect(existsSync(join(installDir, "node_modules", "agent-desktop", "bin", "agent-desktop-win32-x64.exe"))).toBe(true);
    });

    it("SRI 下发且匹配时正常安装", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const matching = `sha512-${createHash("sha512").update(validTgzBuf).digest("base64")}`;
        const { impl } = fakeFetch({ ...defaultStub(), integrity: { [AD_VERSION]: matching } });
        await expect(installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE })).resolves.toBeTruthy();
    });

    it("SRI 不匹配中止安装且旧载荷原样保留", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        seedOldPayload(installDir);
        const { impl } = fakeFetch({
            ...defaultStub(),
            integrity: { [AD_VERSION]: "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" },
        });
        await expect(installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE })).rejects.toThrow(/SRI|校验/);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "agent-desktop", "package.json"), "utf8")).version).toBe("0.9.0");
    });

    it("解压失败（半残风险）→ 原子顶替保住旧载荷且 staging 清扫", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        seedOldPayload(installDir);
        const { impl } = fakeFetch({ ...defaultStub(), corruptTarball: true });
        await expect(installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE })).rejects.toThrow(/tar 解压失败/);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "agent-desktop", "package.json"), "utf8")).version).toBe("0.9.0");
        expect(readdirSync(installDir).some((e) => e.startsWith(".staging-"))).toBe(false);
    });

    it("postinstall 失败（macOS/Linux 助手缺失=半残）→ 视为安装失败，旧载荷保留且 staging 清扫", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        seedOldPayload(installDir);
        const { impl } = fakeFetch(defaultStub());
        await expect(installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn({ postinstallExit: 3 }), installDir, registryBase: BASE })).rejects.toThrow(/postinstall/);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "agent-desktop", "package.json"), "utf8")).version).toBe("0.9.0");
        expect(readdirSync(installDir).some((e) => e.startsWith(".staging-"))).toBe(false);
    });

    it("postinstall 挂死超时 → 强杀子进程并报超时错误，旧载荷保留且 staging 清扫", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        seedOldPayload(installDir);
        const { impl } = fakeFetch(defaultStub());
        const spawn = fakeSpawn({ postinstallHang: true });
        await expect(
            installAgentDesktopCli({
                fetchImpl: impl,
                spawnImpl: spawn,
                installDir,
                registryBase: BASE,
                postinstallTimeoutMs: 40,
            }),
        ).rejects.toThrow(/postinstall 脚本执行超时（40ms）/);
        expect(spawn.killedSignals).toEqual(["SIGKILL"]);
        expect(JSON.parse(readFileSync(join(installDir, "node_modules", "agent-desktop", "package.json"), "utf8")).version).toBe("0.9.0");
        expect(readdirSync(installDir).some((e) => e.startsWith(".staging-"))).toBe(false);
    });

    it("回归：带 pid 的 postinstall 超时必须 await killProcessTree 完成再 reject（防 Windows staging 竞态）并传递 POSIX detachedGroup", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        seedOldPayload(installDir);
        const { impl } = fakeFetch(defaultStub());
        const spawn = fakeSpawn({ postinstallHang: true, postinstallPid: 42424 });

        let releaseKill!: () => void;
        let killStarted!: () => void;
        const killStartedPromise = new Promise<void>((r) => {
            killStarted = r;
        });
        const killMock = vi.fn((_pid: number, _opts?: any) => {
            killStarted();
            return new Promise<void>((r) => {
                releaseKill = r;
            });
        });
        killProcessTreeOverride.impl = killMock;
        try {
            let rejected = false;
            const pending = installAgentDesktopCli({
                fetchImpl: impl,
                spawnImpl: spawn,
                installDir,
                registryBase: BASE,
                postinstallTimeoutMs: 30,
            }).catch((err) => {
                rejected = true;
                return err;
            });

            await killStartedPromise;
            await new Promise((r) => setTimeout(r, 20));
            expect(rejected).toBe(false);
            expect(killMock).toHaveBeenCalledWith(
                42424,
                expect.objectContaining({
                    detachedGroup: process.platform !== "win32",
                    onFallback: expect.any(Function),
                }),
            );
            expect(spawn.calls[0]?.options?.detached).toBe(process.platform !== "win32");

            releaseKill();
            const err = await pending;
            expect(err).toBeInstanceOf(Error);
            expect((err as Error).message).toMatch(/postinstall 脚本执行超时（30ms）/);
            expect(readdirSync(installDir).some((e) => e.startsWith(".staging-"))).toBe(false);
        } finally {
            killProcessTreeOverride.impl = null;
        }
    });

    it("postinstall 超长 stderr 仅保留尾部诊断信息（防内存无界增长）", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const { impl } = fakeFetch(defaultStub());
        const hugePrefix = "X".repeat(20_000);
        const tailMarker = "TAIL_DIAG_MARKER_END";
        const spawn = fakeSpawn({
            postinstallExit: 1,
            postinstallStderrChunks: [hugePrefix, "Y".repeat(10_000), tailMarker],
        });
        await expect(
            installAgentDesktopCli({ fetchImpl: impl, spawnImpl: spawn, installDir, registryBase: BASE }),
        ).rejects.toThrow(/TAIL_DIAG_MARKER_END/);
    });

    it("AGENT_DESKTOP_INSTALL_DIR 环境变量覆盖安装位", async () => {
        const envDir = mkdtempSync(join(tmpdir(), "agent-desktop-env-"));
        process.env.AGENT_DESKTOP_INSTALL_DIR = envDir;
        try {
            const { impl } = fakeFetch(defaultStub());
            const result = await installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), registryBase: BASE });
            expect(result.installDir).toBe(envDir);
            expect(existsSync(join(envDir, "node_modules", "agent-desktop", "package.json"))).toBe(true);
        } finally {
            delete process.env.AGENT_DESKTOP_INSTALL_DIR;
        }
    });

    it("deps.version 覆盖包版本（不查 packument）", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const stub = defaultStub();
        stub.versions = ["1.0.0", AD_VERSION];
        const { impl, calls } = fakeFetch(stub);
        const result = await installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE, version: "1.0.0" });
        expect(result.version).toBe("1.0.0");
        expect(calls).toEqual([`${BASE}/agent-desktop/1.0.0`, `${BASE}/agent-desktop-1.0.0.tgz`]);
    });

    it("元数据缺少 dist.tarball 抛错", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const { impl } = fakeFetch({ ...defaultStub(), missingTarball: [AD_VERSION] });
        await expect(installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE })).rejects.toThrow(/dist\.tarball/);
    });
});

describe("readAgentDesktopInstallStatus", () => {
    it("已安装返回版本", async () => {
        const installDir = mkdtempSync(join(tmpdir(), "agent-desktop-test-"));
        const { impl } = fakeFetch(defaultStub());
        await installAgentDesktopCli({ fetchImpl: impl, spawnImpl: fakeSpawn(), installDir, registryBase: BASE });
        expect(readAgentDesktopInstallStatus(installDir)).toEqual({ installed: true, version: "0.0.0-fake" });
    });
    it("空目录 / package.json 损坏 → 未安装", () => {
        const empty = mkdtempSync(join(tmpdir(), "agent-desktop-empty-"));
        expect(readAgentDesktopInstallStatus(empty)).toEqual({ installed: false });
        const corrupt = mkdtempSync(join(tmpdir(), "agent-desktop-corrupt-"));
        mkdirSync(join(corrupt, "node_modules", "agent-desktop"), { recursive: true });
        writeFileSync(join(corrupt, "node_modules", "agent-desktop", "package.json"), "{not json", "utf8");
        expect(readAgentDesktopInstallStatus(corrupt)).toEqual({ installed: false });
    });
});

afterEach(() => {
    delete process.env.AGENT_DESKTOP_INSTALL_DIR;
    delete process.env.AGENT_DESKTOP_PACKAGE_VERSION;
});
