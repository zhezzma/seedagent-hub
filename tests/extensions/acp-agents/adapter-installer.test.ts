/**
 * adapter-installer：受管安装位 / 状态探测（受管位优先、回退 PATH、script 型标记）、
 * installAdapter 的 spawn 编排（npm 命令形态、退出码、ENOENT、超时、装完回读与自检、
 * script 型成功 / 失败 / win32 拒绝 / 版本探测）、fetchAdapterLatest。
 * 不走网络、不依赖本机装了什么：安装位全是临时目录，spawn / fetch / findExecutable 全部注入。
 */
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

const FAKE_VENDOR_ROOT = join(tmpdir(), "seedagent-acp-adapter-vendor");
setAcpContext({ paths: { vendorDir: (s = "") => (s ? join(FAKE_VENDOR_ROOT, s) : FAKE_VENDOR_ROOT) } } as any);
import type { AcpAgentPreset } from "@/extensions/acp-agents/presets.js";
import {
    ADAPTER_INSTALL_TIMEOUT_MS,
    DEFAULT_REGISTRY,
    AdapterInstallError,
    acpAgentsInstallDir,
    adapterInstallDir,
    fetchAdapterLatest,
    installAdapter,
    readAdapterStatus,
    restoreAdapterModulesBackup,
} from "@/extensions/acp-agents/installers/adapter-installer.js";

const IS_WIN32 = process.platform === "win32";
const tempDirs: string[] = [];
const tempDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
};

/** process.platform 是可配置的数据属性：win32 分支靠临时改它在 POSIX 上测，测完还原。 */
const PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, "platform")!;
const stubPlatform = (platform: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", { ...PLATFORM_DESCRIPTOR, value: platform, writable: true });
};
afterEach(() => {
    Object.defineProperty(process, "platform", PLATFORM_DESCRIPTOR);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("acpAgentsInstallDir", () => {
    it("defaults to ctx.paths.vendorDir() and honors ACP_AGENTS_INSTALL_DIR", () => {
        vi.stubEnv("ACP_AGENTS_INSTALL_DIR", "");
        expect(acpAgentsInstallDir()).toBe(FAKE_VENDOR_ROOT);
        vi.stubEnv("ACP_AGENTS_INSTALL_DIR", "  /tmp/acp-custom-dir  ");
        expect(acpAgentsInstallDir()).toBe("/tmp/acp-custom-dir");
    });
});

// ─── 夹具 ────────────────────────────────────────────────────────────────

const PKG = "@agentclientprotocol/claude-agent-acp";
const BIN = "claude-agent-acp";
const SCRIPT = "curl -fsSL https://antigravity.example/install.sh | bash";

const NPM_PRESET: AcpAgentPreset = {
    id: "claude",
    displayName: "Claude Code",
    command: BIN,
    args: [],
    install: `npm install -g ${PKG}`,
    source: { kind: "npm", package: PKG, bin: BIN },
};
const SCRIPT_PRESET: AcpAgentPreset = {
    id: "agy",
    displayName: "Antigravity",
    command: "agy",
    args: ["acp"],
    install: SCRIPT,
    login: "agy acp --login",
    source: { kind: "script", posix: SCRIPT, verifyBin: "agy" },
};

const pkgDirOf = (installDir: string, pkg = PKG) => join(installDir, "node_modules", ...pkg.split("/"));
const binPathOf = (installDir: string, bin = BIN) => join(installDir, "node_modules", ".bin", bin);
const markerPath = (installDir: string) => join(installDir, "installed.json");

/** 按真实 npm --prefix 布局摆一个包：node_modules/<package>/package.json + node_modules/.bin/<bin>。 */
function writeNpmLayout(installDir: string, options: { version?: string | null; bin?: boolean; pkg?: string } = {}): void {
    const pkgDir = pkgDirOf(installDir, options.pkg);
    mkdirSync(pkgDir, { recursive: true });
    const manifest: Record<string, unknown> = { name: options.pkg ?? PKG };
    if (options.version !== null) manifest.version = options.version ?? "0.115.1";
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify(manifest));
    if (options.bin !== false) {
        mkdirSync(join(installDir, "node_modules", ".bin"), { recursive: true });
        writeFileSync(binPathOf(installDir), "#!/bin/sh\n");
    }
}

/** 在临时目录放一个可执行文件，并把该目录设为进程 PATH（findExecutable 读 process.env.PATH）。返回绝对路径。 */
function putOnPath(dir: string, name: string): string {
    const full = join(dir, name);
    writeFileSync(full, "#!/bin/sh\n");
    chmodSync(full, 0o755);
    vi.stubEnv("PATH", dir);
    return full;
}

/** 写一个 POSIX 可执行文件（不动 PATH）。 */
function writeExecutable(file: string): string {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, 0o755);
    return file;
}

interface FakeChild extends EventEmitter {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    pid: number;
}
type OnSpawn = (child: FakeChild, command: string, args: string[]) => void;

/** 假 spawn：记录每次调用的 command/args/opts；onSpawn 在下一个宏任务模拟进程的输出与退出。 */
function fakeSpawn(onSpawn?: OnSpawn) {
    const calls: Array<{ command: string; args: string[] | undefined; opts: Record<string, unknown> | undefined }> = [];
    const children: FakeChild[] = [];
    const spawnImpl = ((command: string, args?: string[], opts?: Record<string, unknown>) => {
        calls.push({ command, args, opts });
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(), pid: 4242 }) as unknown as FakeChild;
        children.push(child);
        if (onSpawn) setImmediate(() => onSpawn(child, command, args ?? []));
        return child;
    }) as unknown as typeof spawn;
    return { calls, children, spawnImpl };
}

/** 模拟一次成功的 npm install：落盘完整布局 + 退出码 0。 */
const npmInstalls = (installDir: string): OnSpawn => (child) => {
    writeNpmLayout(installDir, { version: "0.115.1" });
    child.emit("close", 0);
};
const noopVerify = async () => {};

/** 在临时目录放一个假 npm.cmd 并注入 PATH/PATHEXT，使 stubPlatform("win32") 用例在 Windows/POSIX 上确定性命中 PATH。 */
function stubWinNpmOnPath(): string {
    const dir = tempDir("adapter-win-path-");
    const npmCmd = join(dir, "npm.cmd");
    writeFileSync(npmCmd, "@echo off\r\n");
    vi.stubEnv("PATH", dir);
    vi.stubEnv("PATHEXT", ".com;.exe;.bat;.cmd");
    return npmCmd;
}

// ─── 安装位 ──────────────────────────────────────────────────────────────

describe("adapterInstallDir", () => {
    it("默认 <DATA_DIR>/vendor/acp-agents/adapters/<id>；ACP_AGENTS_INSTALL_DIR 可覆盖", () => {
        vi.stubEnv("ACP_AGENTS_INSTALL_DIR", undefined);
        expect(adapterInstallDir("claude")).toBe(join(FAKE_VENDOR_ROOT, "adapters", "claude"));
        vi.stubEnv("ACP_AGENTS_INSTALL_DIR", "/tmp/acp-agents-custom");
        expect(adapterInstallDir("claude")).toBe(join("/tmp/acp-agents-custom", "adapters", "claude"));
    });
});

// ─── readAdapterStatus ───────────────────────────────────────────────────

describe("readAdapterStatus（npm 型）", () => {
    it("受管位优先于 PATH：package.json 版本 + .bin/<bin> 都在 → managed:true，不再查 PATH", () => {
        const installDir = tempDir("adapter-status-managed-");
        writeNpmLayout(installDir, { version: "0.115.1" });
        const findExecutable = vi.fn(() => "/usr/local/bin/claude-agent-acp");
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable })).toEqual({
            installed: true,
            managed: true,
            version: "0.115.1",
            path: binPathOf(installDir),
        });
        expect(findExecutable).not.toHaveBeenCalled();
    });

    it("未注入 installDir → 取 adapterInstallDir(preset.id)（ACP_AGENTS_INSTALL_DIR 覆盖生效）", () => {
        const base = tempDir("adapter-status-default-");
        vi.stubEnv("ACP_AGENTS_INSTALL_DIR", base);
        writeNpmLayout(join(base, "adapters", "claude"), { version: "2.0.0" });
        expect(readAdapterStatus(NPM_PRESET, { findExecutable: () => undefined })).toEqual({
            installed: true,
            managed: true,
            version: "2.0.0",
            path: binPathOf(join(base, "adapters", "claude")),
        });
    });

    it("受管位残缺（缺 .bin / package.json 损坏 / 缺 version）→ 回退 PATH 探测 managed:false", () => {
        const noBin = tempDir("adapter-status-nobin-");
        writeNpmLayout(noBin, { bin: false });
        const broken = tempDir("adapter-status-broken-");
        mkdirSync(pkgDirOf(broken), { recursive: true });
        writeFileSync(join(pkgDirOf(broken), "package.json"), "{broken");
        const noVersion = tempDir("adapter-status-noversion-");
        writeNpmLayout(noVersion, { version: null });
        const findExecutable = vi.fn(() => "/usr/local/bin/claude-agent-acp");
        for (const dir of [noBin, broken, noVersion]) {
            expect(readAdapterStatus(NPM_PRESET, { installDir: dir, findExecutable })).toEqual({
                installed: true,
                managed: false,
                path: "/usr/local/bin/claude-agent-acp",
            });
        }
        expect(findExecutable).toHaveBeenCalledTimes(3);
        expect(findExecutable).toHaveBeenCalledWith("claude-agent-acp");
    });

    it("未受管安装：PATH 命中 → managed:false 带路径（无版本）；PATH 也没有 → installed:false", () => {
        const installDir = tempDir("adapter-status-path-");
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => "/usr/local/bin/claude-agent-acp" })).toEqual({
            installed: true,
            managed: false,
            path: "/usr/local/bin/claude-agent-acp",
        });
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toEqual({ installed: false, managed: false });
    });
});

describe("readAdapterStatus（script 型）", () => {
    it("installed.json 标记且指向的文件在 → managed:true（标记有 version 则带，没有则缺省）", () => {
        const installDir = tempDir("adapter-status-marker-");
        const agy = writeExecutable(join(tempDir("adapter-status-marker-bin-"), "agy"));
        const findExecutable = vi.fn(() => undefined);
        writeFileSync(markerPath(installDir), JSON.stringify({ installedAt: "2026-12-08T00:00:00.000Z", path: agy, version: "1.2.3" }));
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir, findExecutable })).toEqual({ installed: true, managed: true, version: "1.2.3", path: agy });
        expect(findExecutable).not.toHaveBeenCalled();

        writeFileSync(markerPath(installDir), JSON.stringify({ installedAt: "2026-12-08T00:00:00.000Z", path: agy }));
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir, findExecutable })).toEqual({ installed: true, managed: true, path: agy });
    });

    it("标记在但指向的文件已不在（用户卸了）/ 标记损坏 → 不冒充已安装，回退 PATH 探测", () => {
        const stale = tempDir("adapter-status-stale-");
        writeFileSync(markerPath(stale), JSON.stringify({ installedAt: "2026-12-08T00:00:00.000Z", path: join(stale, "gone", "agy") }));
        const broken = tempDir("adapter-status-badmarker-");
        writeFileSync(markerPath(broken), "{broken");
        const findExecutable = vi.fn(() => "/opt/homebrew/bin/agy");
        for (const dir of [stale, broken]) {
            expect(readAdapterStatus(SCRIPT_PRESET, { installDir: dir, findExecutable })).toEqual({ installed: true, managed: false, path: "/opt/homebrew/bin/agy" });
        }
        expect(findExecutable).toHaveBeenCalledWith("agy");
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir: stale, findExecutable: () => undefined })).toEqual({ installed: false, managed: false });
    });

    it("无标记：PATH 命中 → managed:false；都没有 → installed:false", () => {
        const installDir = tempDir("adapter-status-nomarker-");
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir, findExecutable: () => "/usr/local/bin/agy" })).toEqual({
            installed: true,
            managed: false,
            path: "/usr/local/bin/agy",
        });
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir, findExecutable: () => undefined })).toEqual({ installed: false, managed: false });
    });
});

// ─── installAdapter：npm 型 ──────────────────────────────────────────────

describe.skipIf(IS_WIN32)("installAdapter（npm 型，POSIX：参数数组直接 spawn npm）", () => {
    it("成功：命令形态逐字；回读落盘版本；binPath 指向 .bin/<bin>；verify 对 binPath 调一次", async () => {
        const installDir = tempDir("adapter-install-ok-");
        const io = fakeSpawn(npmInstalls(installDir));
        const verify = vi.fn(noopVerify);
        const result = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir, registryBase: "https://registry.test", verify });
        expect(io.calls).toHaveLength(1);
        expect(io.calls[0].command).toBe("npm");
        expect(io.calls[0].args).toEqual([
            "install",
            "--prefix",
            installDir,
            `${PKG}@latest`,
            "--registry",
            "https://registry.test",
            "--no-audit",
            "--no-fund",
            "--no-progress",
            "--loglevel=error",
        ]);
        // stdout 不留管道（防大输出撑爆 highWaterMark）、stderr 留管道排障；POSIX 不走 shell 且 detached:true 便于杀整组
        expect(io.calls[0].opts).toMatchObject({ stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: true });
        expect(io.calls[0].opts?.shell).toBeUndefined();
        expect(result).toEqual({ version: "0.115.1", installDir, binPath: binPathOf(installDir) });
        expect(verify).toHaveBeenCalledTimes(1);
        expect(verify).toHaveBeenCalledWith(binPathOf(installDir));
    });

    it("未指定 registry → DEFAULT_REGISTRY（registry.npmjs.org）", async () => {
        expect(DEFAULT_REGISTRY).toBe("https://registry.npmjs.org");
        expect(ADAPTER_INSTALL_TIMEOUT_MS).toBe(10 * 60 * 1000);
        const installDir = tempDir("adapter-install-default-registry-");
        const io = fakeSpawn(npmInstalls(installDir));
        await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir });
        const args = io.calls[0].args!;
        expect(args[args.indexOf("--registry") + 1]).toBe(DEFAULT_REGISTRY);
    });

    it("未注入 verify → 不额外起进程（缺省不拿 --version 当硬自检）", async () => {
        const installDir = tempDir("adapter-install-noverify-");
        const io = fakeSpawn(npmInstalls(installDir));
        const result = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir });
        expect(io.calls).toHaveLength(1);
        expect(result.version).toBe("0.115.1");
    });
});

describe("installAdapter（npm 型，平台无关路径）", () => {
    it("非零退出 → AdapterInstallError 带退出码与 stderr 尾部；不进入自检", async () => {
        const installDir = tempDir("adapter-install-fail-");
        const io = fakeSpawn((child) => {
            child.stderr.emit("data", Buffer.from("npm ERR! code E404\nnpm ERR! 404 Not Found\n"));
            child.emit("close", 1);
        });
        const verify = vi.fn(noopVerify);
        const failure = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir, verify }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toMatch(/退出码 1/);
        expect((failure as AdapterInstallError).stderrTail).toContain("E404");
        expect(verify).not.toHaveBeenCalled();
    });

    it("npm 不在 PATH（spawn ENOENT）→ 报错点破「npm 不在 PATH」", async () => {
        const io = fakeSpawn((child) => child.emit("error", Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" })));
        const failure = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir: tempDir("adapter-install-enoent-") }).catch(
            (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("启动失败");
        expect((failure as Error).message).toContain("npm 不在 PATH");
    });

    it("超时 → 杀子进程并报超时；10 分钟内不误杀", async () => {
        vi.useFakeTimers();
        const installDir = tempDir("adapter-install-timeout-");
        const io = fakeSpawn(); // npm 卡住：既不退出也不报错
        const pending = installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir });
        const settled = vi.fn();
        void pending.then(settled, settled);
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS - 60_000);
        expect(settled).not.toHaveBeenCalled();
        expect(io.children[0].kill).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2 * 60_000);
        await expect(pending).rejects.toThrow(/安装超时/);
        if (!IS_WIN32) expect(io.children[0].kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("退出码 0 但安装位没有包 → 布局漂移", async () => {
        const installDir = tempDir("adapter-install-drift-");
        const io = fakeSpawn((child) => child.emit("close", 0));
        const failure = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("布局漂移");
        expect((failure as Error).message).toContain(PKG);
    });

    it("退出码 0 但 package.json 缺 version → 同样按布局漂移报错", async () => {
        const installDir = tempDir("adapter-install-noversion-");
        const io = fakeSpawn((child) => {
            writeNpmLayout(installDir, { version: null });
            child.emit("close", 0);
        });
        await expect(installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir })).rejects.toThrow(/布局漂移/);
    });

    it("退出码 0 但 .bin/<bin> 缺失 → 找不到可执行文件", async () => {
        const installDir = tempDir("adapter-install-nobin-");
        const io = fakeSpawn((child) => {
            writeNpmLayout(installDir, { bin: false });
            child.emit("close", 0);
        });
        const failure = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("找不到可执行文件");
        expect((failure as Error).message).toContain(BIN);
    });

    it("verify 抛错 → 包装成 AdapterInstallError 并带上原因", async () => {
        const installDir = tempDir("adapter-install-badverify-");
        const io = fakeSpawn(npmInstalls(installDir));
        const failure = await installAdapter(NPM_PRESET, {
            spawnImpl: io.spawnImpl,
            installDir,
            verify: async () => {
                throw new Error("Command failed: claude-agent-acp --version");
            },
        }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("自检失败");
        expect((failure as Error).message).toContain("Command failed");
    });

    it("默认自检（无子进程）：.bin/<bin> 为空文件或目录时报错并回滚，且 readAdapterStatus 不视作健康受管安装", async () => {
        const installDir = tempDir("adapter-install-emptybin-");
        writeNpmLayout(installDir, { version: "0.110.0" });
        const io = fakeSpawn((child) => {
            writeNpmLayout(installDir, { version: "0.115.1", bin: false });
            mkdirSync(join(installDir, "node_modules", ".bin"), { recursive: true });
            writeFileSync(binPathOf(installDir), ""); // 0 字节空文件
            child.emit("close", 0);
        });
        const failure = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("自检失败");
        expect((failure as Error).message).toContain("0 字节");
        expect(io.calls).toHaveLength(1); // 不额外起子进程
        // 升级失败自动回滚保留原可用版本
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toMatchObject({
            installed: true,
            managed: true,
            version: "0.110.0",
        });

        // 单独检查 readAdapterStatus 对 0 字节 .bin 的判定
        const emptyOnlyDir = tempDir("adapter-status-emptybin-");
        writeNpmLayout(emptyOnlyDir, { version: "0.115.1", bin: false });
        mkdirSync(join(emptyOnlyDir, "node_modules", ".bin"), { recursive: true });
        writeFileSync(binPathOf(emptyOnlyDir), "");
        expect(readAdapterStatus(NPM_PRESET, { installDir: emptyOnlyDir, findExecutable: () => undefined })).toEqual({
            installed: false,
            managed: false,
        });
    });

    it("POSIX npm 以 detached:true 启动，超时优先杀整棵进程组 -pid 并支持回退 SIGKILL", async () => {
        stubPlatform("linux");
        vi.useFakeTimers();
        const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        const io1 = fakeSpawn();
        const p1 = installAdapter(NPM_PRESET, { spawnImpl: io1.spawnImpl, installDir: tempDir("adapter-posix-pg-") });
        void p1.catch(() => {});
        expect(io1.calls[0].opts).toMatchObject({ detached: true });
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(p1).rejects.toThrow(/安装超时/);
        expect(killSpy).toHaveBeenCalledWith(-4242, "SIGKILL");
        expect(io1.children[0].kill).not.toHaveBeenCalled();

        killSpy.mockImplementation(() => {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        });
        const io2 = fakeSpawn();
        const p2 = installAdapter(NPM_PRESET, { spawnImpl: io2.spawnImpl, installDir: tempDir("adapter-posix-fb-") });
        void p2.catch(() => {});
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(p2).rejects.toThrow(/安装超时/);
        expect(io2.children[0].kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("stdout/stderr 流触发 error 事件时静默吸收，不抛未捕获异常", async () => {
        const installDir = tempDir("adapter-stream-err-");
        const io = fakeSpawn((child) => {
            child.stdout.emit("error", new Error("EPIPE"));
            child.stderr.emit("error", new Error("EPIPE"));
            writeNpmLayout(installDir, { version: "0.115.1" });
            child.emit("close", 0);
        });
        await expect(installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir })).resolves.toMatchObject({ version: "0.115.1" });
    });
});

describe("installAdapter（npm 型，win32 分支：模拟 platform）", () => {
    it("走 cmd.exe /d /s /v:off /c + windowsVerbatimArguments（锁定 PATH 上 npm.cmd 绝对路径防 cwd 劫持 + 安全转义）", async () => {
        stubPlatform("win32");
        const npmCmd = stubWinNpmOnPath();
        const installDir = tempDir("adapter-install-win-");
        const io = fakeSpawn(npmInstalls(installDir));
        const result = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir, registryBase: "https://registry.test" });
        expect(io.calls).toHaveLength(1);
        expect(io.calls[0].command).toBe(process.env.ComSpec || "cmd.exe");
        expect(io.calls[0].args?.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"]);
        expect(io.calls[0].args?.[4]?.toLowerCase()).toContain(`"${npmCmd.toLowerCase()}" `);
        expect(io.calls[0].args?.[4]).toContain(installDir);
        expect(io.calls[0].args?.[4]).toContain(`${PKG}@latest`);
        expect(io.calls[0].args?.[4]).toContain("https://registry.test");
        expect(io.calls[0].opts).toMatchObject({ windowsVerbatimArguments: true, stdio: ["ignore", "ignore", "pipe"] });
        expect(result.binPath).toBe(binPathOf(installDir));
    });

    it("PATH 找不到 npm 时直接以 ENOENT 报错且不调 cmd.exe（防 cwd 劫持）", async () => {
        stubPlatform("win32");
        vi.stubEnv("PATH", tempDir("adapter-win-empty-path-"));
        vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
        vi.stubEnv("LOCALAPPDATA", "");
        const io = fakeSpawn();
        const err = await installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir: tempDir("adapter-win-no-npm-") }).catch(
            (error: unknown) => error,
        );
        expect(err).toBeInstanceOf(AdapterInstallError);
        expect((err as Error).message).toContain("启动失败");
        expect((err as Error).message).toContain("ENOENT");
        expect((err as Error).message).toContain("npm 不在 PATH");
        expect(io.calls).toHaveLength(0);
    });

    it("超时 → taskkill /T /F 杀整棵进程树；taskkill 触发 error 事件时优雅回退 SIGKILL 不崩进程", async () => {
        stubPlatform("win32");
        stubWinNpmOnPath();
        vi.useFakeTimers();
        const io = fakeSpawn(); // 卡住
        const pending = installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir: tempDir("adapter-install-win-timeout-") });
        void pending.catch(() => {}); // 先挂处理器，推进假时钟触发的拒绝才不会变成 unhandled rejection
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(pending).rejects.toThrow(/安装超时/);
        expect(io.children[0].kill).not.toHaveBeenCalled();
        expect(io.calls[1]).toMatchObject({ command: expect.stringMatching(/taskkill(\.exe)?$/i), args: ["/pid", "4242", "/T", "/F"] });
        // taskkill 异步 ENOENT 必须被监听并回退直杀，不抛未捕获异常
        io.children[1].emit("error", Object.assign(new Error("spawn taskkill ENOENT"), { code: "ENOENT" }));
        expect(io.children[0].kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("超时 → taskkill 非零退出码时回退 child.kill(SIGKILL)，退出码 0 不重复直杀", async () => {
        stubPlatform("win32");
        stubWinNpmOnPath();
        vi.useFakeTimers();
        const ioFail = fakeSpawn();
        const pFail = installAdapter(NPM_PRESET, { spawnImpl: ioFail.spawnImpl, installDir: tempDir("adapter-win-tk-exit1-") });
        void pFail.catch(() => {});
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(pFail).rejects.toThrow(/安装超时/);
        expect(ioFail.calls[1]).toMatchObject({ command: expect.stringMatching(/taskkill(\.exe)?$/i), args: ["/pid", "4242", "/T", "/F"] });
        ioFail.children[1].emit("exit", 128);
        expect(ioFail.children[0].kill).toHaveBeenCalledTimes(1);
        expect(ioFail.children[0].kill).toHaveBeenCalledWith("SIGKILL");

        const ioOk = fakeSpawn();
        const pOk = installAdapter(NPM_PRESET, { spawnImpl: ioOk.spawnImpl, installDir: tempDir("adapter-win-tk-exit0-") });
        void pOk.catch(() => {});
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(pOk).rejects.toThrow(/安装超时/);
        ioOk.children[1].emit("exit", 0);
        expect(ioOk.children[0].kill).not.toHaveBeenCalled();
    });

    it("超时前子进程已触发 exit（仅孙进程占管道致 close 未到）：跳过 taskkill/SIGKILL 防误杀复用 PID", async () => {
        stubPlatform("win32");
        stubWinNpmOnPath();
        vi.useFakeTimers();
        const io = fakeSpawn();
        const pending = installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir: tempDir("adapter-win-exited-timeout-") });
        void pending.catch(() => {});
        io.children[0].emit("exit", 0);
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(pending).rejects.toThrow(/安装超时/);
        expect(io.calls).toHaveLength(1); // 未派生 taskkill
        expect(io.children[0].kill).not.toHaveBeenCalled();
    });

    it("npm 不在 PATH（cmd.exe 退出码 9009 / stderr 提示找不到命令）→ 追加「npm 不在 PATH」根因提示", async () => {
        stubPlatform("win32");
        stubWinNpmOnPath();
        const io9009 = fakeSpawn((child) => {
            child.stderr.emit("data", Buffer.from("'npm' is not recognized as an internal or external command.\r\n"));
            child.emit("close", 9009);
        });
        const err9009 = await installAdapter(NPM_PRESET, { spawnImpl: io9009.spawnImpl, installDir: tempDir("adapter-win-9009-") }).catch(
            (error: unknown) => error,
        );
        expect(err9009).toBeInstanceOf(AdapterInstallError);
        expect((err9009 as Error).message).toContain("退出码 9009");
        expect((err9009 as Error).message).toContain("npm 不在 PATH");

        const ioZh = fakeSpawn((child) => {
            child.stderr.emit("data", Buffer.from("'npm' 不是内部或外部命令，也不是可运行的程序或批处理文件。\r\n"));
            child.emit("close", 1);
        });
        const errZh = await installAdapter(NPM_PRESET, { spawnImpl: ioZh.spawnImpl, installDir: tempDir("adapter-win-zh-") }).catch(
            (error: unknown) => error,
        );
        expect(errZh).toBeInstanceOf(AdapterInstallError);
        expect((errZh as Error).message).toContain("npm 不在 PATH");
    });

    it("超时强杀后等待子进程 close 再回滚并释放互斥锁（close 到达即刻收尾，不等满兜底宽限）", async () => {
        vi.useFakeTimers();
        const installDir = tempDir("adapter-install-timeout-grace-");
        writeNpmLayout(installDir, { version: "0.110.0" });
        const io = fakeSpawn();
        const pending = installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir });
        const settled = vi.fn();
        void pending.then(settled, settled);
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 200);
        // 子进程尚未 close 且未满 2000ms 宽限：互斥锁仍占用、尚未抢跑回滚
        expect(settled).not.toHaveBeenCalled();
        await expect(installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir })).rejects.toThrow(/正在进行中/);
        io.children[0].emit("close", null);
        await expect(pending).rejects.toThrow(/安装超时/);
        // 回滚完成：恢复 0.110.0
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toMatchObject({
            installed: true,
            managed: true,
            version: "0.110.0",
        });
    });

    it("升级失败回滚：已有可用受管版本在升级失败后仍保持原状不损坏", async () => {
        const installDir = tempDir("adapter-install-rollback-");
        writeNpmLayout(installDir, { version: "0.110.0" });
        const io = fakeSpawn((child) => {
            child.stderr.emit("data", Buffer.from("network error"));
            child.emit("close", 1);
        });
        await expect(installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir })).rejects.toThrow(/退出码 1/);
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toMatchObject({
            installed: true,
            managed: true,
            version: "0.110.0",
        });
    });

    it("崩溃残留 node_modules.bak-* 自动恢复 + 进行中不窃取备份且不泄露 .bak-* 路径 + 成功升级后清理残留备份", async () => {
        const installDir = tempDir("adapter-install-orphan-");
        writeNpmLayout(installDir, { version: "0.110.0" });
        // 模拟升级中途被强杀：live node_modules 残缺、完好备份留在 .bak-*
        renameSync(join(installDir, "node_modules"), join(installDir, "node_modules.bak-1700000000000-abcd"));
        mkdirSync(join(installDir, "node_modules"), { recursive: true });

        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toEqual({
            installed: true,
            managed: true,
            version: "0.110.0",
            path: binPathOf(installDir),
        });
        expect(existsSync(join(installDir, "node_modules.bak-1700000000000-abcd"))).toBe(false);

        // 模拟正在升级中：readAdapterStatus 只读回看备份（不闪回未安装）、不窃取备份，且不泄露 .bak- 路径
        const io = fakeSpawn();
        const pending = installAdapter(NPM_PRESET, { spawnImpl: io.spawnImpl, installDir });
        const midStatus = readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined });
        expect(midStatus).toMatchObject({ installed: true, managed: true, version: "0.110.0" });
        expect(midStatus.path ?? "").not.toContain("node_modules.bak-");
        expect(readdirSync(installDir).filter((name) => name.startsWith("node_modules.bak-")).length).toBe(1);
        // 额外塞一个陈旧备份目录，验证本次升级成功后全部清理
        mkdirSync(join(installDir, "node_modules.bak-1600000000000-old1"), { recursive: true });
        writeNpmLayout(installDir, { version: "0.115.1" });
        io.children[0].emit("close", 0);
        await expect(pending).resolves.toMatchObject({ version: "0.115.1" });
        expect(readdirSync(installDir).filter((name) => name.startsWith("node_modules.bak-"))).toEqual([]);
    });

    it("回滚时 rmSync(live) 抛 EBUSY/EPERM：降级重命名移走残留 live 并成功移回备份；双失败时告警且保留备份", () => {
        const installDir = tempDir("adapter-rollback-ebusy-");
        const liveDir = join(installDir, "node_modules");
        const backupDir = join(installDir, "node_modules.bak-1700000000000-bk");
        writeNpmLayout(installDir, { version: "0.110.0" });
        renameSync(liveDir, backupDir);
        mkdirSync(liveDir, { recursive: true });
        writeFileSync(join(liveDir, "locked.tmp"), "partial");

        let rmCalls = 0;
        const ok = restoreAdapterModulesBackup(installDir, liveDir, backupDir, {
            existsSync,
            renameSync,
            rmSync: ((path, opts) => {
                rmCalls += 1;
                if (rmCalls === 1) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
                rmSync(path, opts);
            }) as typeof rmSync,
        });
        expect(ok).toBe(true);
        expect(readAdapterStatus(NPM_PRESET, { installDir, findExecutable: () => undefined })).toMatchObject({
            installed: true,
            managed: true,
            version: "0.110.0",
        });
        expect(existsSync(backupDir)).toBe(false);

        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
        const dir2 = tempDir("adapter-rollback-fail-");
        const live2 = join(dir2, "node_modules");
        const bak2 = join(dir2, "node_modules.bak-1700000000000-bk2");
        mkdirSync(live2, { recursive: true });
        mkdirSync(bak2, { recursive: true });
        const failed = restoreAdapterModulesBackup(dir2, live2, bak2, {
            existsSync,
            rmSync: (() => {
                throw Object.assign(new Error("EPERM"), { code: "EPERM" });
            }) as typeof rmSync,
            renameSync: (() => {
                throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            }) as typeof renameSync,
        });
        expect(failed).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(existsSync(bak2)).toBe(true);
    });
});

// ─── installAdapter：script 型 ───────────────────────────────────────────

describe.skipIf(IS_WIN32)("installAdapter（script 型，POSIX）", () => {
    it("成功：sh -c <脚本>，stdout/stderr 都留管道；PATH 命中 verifyBin → 写 installed.json，回传路径与 --version 探到的版本", async () => {
        const installDir = tempDir("adapter-script-ok-");
        const agy = putOnPath(tempDir("adapter-script-bin-"), "agy");
        const io = fakeSpawn((child, command) => {
            if (command === "sh") {
                child.stderr.emit("data", Buffer.from("Installing agy…\n"));
                child.emit("close", 0);
                return;
            }
            expect(command).toBe(agy); // 第二个进程只能是版本探测
            child.stdout.emit("data", Buffer.from("agy 1.2.3\n"));
            child.emit("close", 0);
        });
        const result = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir });
        expect(io.calls[0]).toMatchObject({ command: "sh", args: ["-c", SCRIPT], opts: { stdio: ["ignore", "pipe", "pipe"], windowsHide: true } });
        expect(io.calls[0].opts?.shell).toBeUndefined();
        expect(io.calls[1]).toMatchObject({ command: agy, args: ["--version"] });
        expect(result).toEqual({ version: "1.2.3", installDir, binPath: agy });
        const marker = JSON.parse(readFileSync(markerPath(installDir), "utf8")) as Record<string, unknown>;
        expect(marker.path).toBe(agy);
        expect(marker.version).toBe("1.2.3");
        expect(typeof marker.installedAt).toBe("string");
        // 标记可被 readAdapterStatus 识别为受管安装（不再依赖 PATH）
        expect(readAdapterStatus(SCRIPT_PRESET, { installDir, findExecutable: () => undefined })).toEqual({ installed: true, managed: true, version: "1.2.3", path: agy });
    });

    it("脚本非零退出 → 错误带退出码与 stdout+stderr 尾部；不写标记", async () => {
        const installDir = tempDir("adapter-script-fail-");
        const io = fakeSpawn((child) => {
            child.stdout.emit("data", Buffer.from("downloading…\n"));
            child.stderr.emit("data", Buffer.from("curl: (22) The requested URL returned error: 404\n"));
            child.emit("close", 22);
        });
        const failure = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toMatch(/退出码 22/);
        expect((failure as AdapterInstallError).stderrTail).toContain("downloading");
        expect((failure as AdapterInstallError).stderrTail).toContain("curl: (22)");
        expect(io.calls).toHaveLength(1);
        expect(existsSync(markerPath(installDir))).toBe(false);
    });

    it("脚本退出 0 但 PATH 上找不到 verifyBin → 报错点名 verifyBin；不写标记", async () => {
        const installDir = tempDir("adapter-script-nobin-");
        vi.stubEnv("PATH", tempDir("adapter-script-emptypath-"));
        vi.stubEnv("HOME", tempDir("adapter-script-emptyhome-"));
        const io = fakeSpawn((child) => child.emit("close", 0));
        const failure = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain(`脚本执行成功但 PATH 上找不到 agy`);
        expect(existsSync(markerPath(installDir))).toBe(false);
    });

    it("超时 → SIGKILL 并报超时", async () => {
        vi.useFakeTimers();
        const io = fakeSpawn(); // 脚本卡住（比如等交互）
        const pending = installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir: tempDir("adapter-script-timeout-") });
        void pending.catch(() => {}); // 先挂处理器，推进假时钟触发的拒绝才不会变成 unhandled rejection
        await vi.advanceTimersByTimeAsync(ADAPTER_INSTALL_TIMEOUT_MS + 3000);
        await expect(pending).rejects.toThrow(/超时/);
        expect(io.children[0].kill).toHaveBeenCalledWith("SIGKILL");
    });

    it("--version 探测失败 / 无输出 / 起不来 → version 为 unknown，标记照样写", async () => {
        const binDir = tempDir("adapter-script-bin-unknown-");
        const agy = putOnPath(binDir, "agy");
        const outcomes: OnSpawn[] = [
            (child) => child.emit("close", 1), // 不认 --version
            (child) => {
                child.stdout.emit("data", Buffer.from("   \n"));
                child.emit("close", 0);
            }, // 空输出
            (child) => child.emit("error", Object.assign(new Error("EACCES"), { code: "EACCES" })),
        ];
        for (const [index, outcome] of outcomes.entries()) {
            const installDir = tempDir(`adapter-script-unknown-${index}-`);
            const io = fakeSpawn((child, command, args) => (command === "sh" ? child.emit("close", 0) : outcome(child, command, args)));
            const result = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir });
            expect(result.version).toBe("unknown");
            expect(JSON.parse(readFileSync(markerPath(installDir), "utf8"))).toMatchObject({ path: agy, version: "unknown" });
        }
    });

    it("注入 verify 时对最终 binPath 调一次；抛错 → 包装成 AdapterInstallError 且不写标记", async () => {
        const installDir = tempDir("adapter-script-verify-");
        const agy = putOnPath(tempDir("adapter-script-bin-verify-"), "agy");
        const io = fakeSpawn((child) => child.emit("close", 0));
        const verify = vi.fn(async (binPath: string) => {
            throw new Error(`binary refuses to start: ${binPath}`);
        });
        const failure = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir, verify }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toContain("自检失败");
        expect((failure as Error).message).toContain("binary refuses to start");
        expect(verify).toHaveBeenCalledTimes(1);
        expect(verify).toHaveBeenCalledWith(agy);
        expect(existsSync(markerPath(installDir))).toBe(false);
    });
});

describe("installAdapter（script 型，win32）", () => {
    it("直接拒绝：提示只支持 macOS/Linux 并给出手动安装命令；不起任何进程", async () => {
        stubPlatform("win32");
        const installDir = tempDir("adapter-script-win-");
        const io = fakeSpawn();
        const failure = await installAdapter(SCRIPT_PRESET, { spawnImpl: io.spawnImpl, installDir }).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AdapterInstallError);
        expect((failure as Error).message).toBe(`官方安装脚本只支持 macOS/Linux，请手动安装：${SCRIPT}`);
        expect(io.calls).toHaveLength(0);
    });
});

// ─── fetchAdapterLatest ──────────────────────────────────────────────────

describe("fetchAdapterLatest", () => {
    it("请求 <registry>/<包名>（@scope/name 编码成 @scope%2Fname），取 dist-tags.latest", async () => {
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ "dist-tags": { latest: "0.115.1", next: "0.116.0-beta.1" } }), { status: 200 }));
        expect(await fetchAdapterLatest(PKG, "https://registry.test", fetchImpl as unknown as typeof fetch)).toBe("0.115.1");
        expect(fetchImpl).toHaveBeenCalledWith(`https://registry.test/@agentclientprotocol%2Fclaude-agent-acp`, expect.anything());
    });

    it("未指定 registry → DEFAULT_REGISTRY；registry 末尾多余的 / 不产生 //", async () => {
        const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ "dist-tags": { latest: "1.0.0" } }), { status: 200 }));
        expect(await fetchAdapterLatest("plain-pkg", undefined, fetchImpl as unknown as typeof fetch)).toBe("1.0.0");
        expect(fetchImpl).toHaveBeenLastCalledWith(`${DEFAULT_REGISTRY}/plain-pkg`, expect.anything());
        await fetchAdapterLatest("plain-pkg", "https://registry.test/", fetchImpl as unknown as typeof fetch);
        expect(fetchImpl).toHaveBeenLastCalledWith(`https://registry.test/plain-pkg`, expect.anything());
    });

    it("HTTP 非 2xx / 网络异常 / JSON 损坏 / 缺 dist-tags.latest → undefined（不抛）", async () => {
        const notOk = vi.fn(async () => new Response("nope", { status: 500 }));
        expect(await fetchAdapterLatest(PKG, "https://registry.test", notOk as unknown as typeof fetch)).toBeUndefined();
        const offline = vi.fn(async () => {
            throw new TypeError("fetch failed");
        });
        expect(await fetchAdapterLatest(PKG, "https://registry.test", offline as unknown as typeof fetch)).toBeUndefined();
        const broken = vi.fn(async () => new Response("<html>not json</html>", { status: 200 }));
        expect(await fetchAdapterLatest(PKG, "https://registry.test", broken as unknown as typeof fetch)).toBeUndefined();
        const noTags = vi.fn(async () => new Response(JSON.stringify({ versions: { "1.0.0": {} } }), { status: 200 }));
        expect(await fetchAdapterLatest(PKG, "https://registry.test", noTags as unknown as typeof fetch)).toBeUndefined();
        const emptyLatest = vi.fn(async () => new Response(JSON.stringify({ "dist-tags": { latest: "" } }), { status: 200 }));
        expect(await fetchAdapterLatest(PKG, "https://registry.test", emptyLatest as unknown as typeof fetch)).toBeUndefined();
    });
});
