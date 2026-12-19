// tests/extensions/rea/installer.test.ts
// 覆盖纯逻辑面（版本区间判定、安装位状态探测）与 installRea 的 spawn 编排
// （命令形态、超时、失败路径）；npm 真实下载不走网络。
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    checkNodeVersion,
    installRea,
    isNodeVersionSupported,
    reaEntryPath,
    readReaInstallStatus,
    ReaInstallError,
} from "@/extensions/rea/installer.js";

describe("isNodeVersionSupported（engines ^22.19.0 || ^24.11.0 || >=26.0.0）", () => {
    it("支持区间内版本", () => {
        for (const v of ["v22.19.0", "v22.20.1", "v24.11.0", "v24.12.3", "v26.0.0", "v28.1.2"]) {
            expect(isNodeVersionSupported(v), v).toBe(true);
        }
    });

    it("支持区间外版本（含本机 v23 EOL 线）", () => {
        for (const v of ["v23.0.0", "v22.18.9", "v24.10.9", "v20.11.0", "v18.0.0"]) {
            expect(isNodeVersionSupported(v), v).toBe(false);
        }
    });

    it("无法解析的输出判不支持", () => {
        expect(isNodeVersionSupported("garbage")).toBe(false);
        expect(isNodeVersionSupported("")).toBe(false);
    });
});

describe("readReaInstallStatus / reaEntryPath（真实临时目录布局）", () => {
    let installDir: string;

    afterEach(() => {
        if (installDir) rmSync(installDir, { recursive: true, force: true });
    });

    function writeInstalledPackage(pkg: object): void {
        installDir = mkdtempSync(join(tmpdir(), "rea-installer-"));
        const pkgDir = join(installDir, "node_modules", "rea-agents");
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), JSON.stringify(pkg));
    }

    it("未安装 → installed:false", () => {
        installDir = mkdtempSync(join(tmpdir(), "rea-installer-"));
        expect(readReaInstallStatus(installDir)).toEqual({ installed: false });
    });

    it("已安装 → 版本 + bin.rea 解析出的入口路径", () => {
        writeInstalledPackage({ name: "rea-agents", version: "6.4.0", bin: { rea: "scripts/rea.mjs" } });
        const status = readReaInstallStatus(installDir);
        expect(status.installed).toBe(true);
        expect(status.version).toBe("6.4.0");
        expect(status.entryPath).toBe(join(installDir, "node_modules", "rea-agents", "scripts", "rea.mjs"));
        expect(reaEntryPath(installDir)).toBe(status.entryPath);
    });

    it("bin 为字符串形态时同样解析", () => {
        writeInstalledPackage({ name: "rea-agents", version: "6.4.0", bin: "scripts/rea.mjs" });
        expect(reaEntryPath(installDir)).toContain(join("scripts", "rea.mjs"));
    });

    it("package.json 损坏 → installed:false（不抛）", () => {
        installDir = mkdtempSync(join(tmpdir(), "rea-installer-"));
        const pkgDir = join(installDir, "node_modules", "rea-agents");
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(join(pkgDir, "package.json"), "{broken");
        expect(readReaInstallStatus(installDir)).toEqual({ installed: false });
    });

    it("缺 bin 字段 → installed:true 但 entryPath 缺失（状态行提示重装）", () => {
        writeInstalledPackage({ name: "rea-agents", version: "6.4.0" });
        const status = readReaInstallStatus(installDir);
        expect(status.installed).toBe(true);
        expect(status.entryPath).toBeUndefined();
    });
});

// spawn mock 基建：close(code) / stdout / stderr 数据可控的伪子进程
class FakeChild extends EventEmitter {
    stdout = new EventEmitter();
    stderr = new EventEmitter();
    kill = vi.fn();
    constructor(
        private readonly onSpawn: (child: FakeChild) => void,
    ) {
        super();
        queueMicrotask(() => this.onSpawn(this));
    }
}

describe("installRea（spawn 编排）", () => {
    it("npm 非零退出 → ReaInstallError 携带 stderr 尾部", async () => {
        const spawnImpl = vi.fn(
            () =>
                new FakeChild((child) => {
                    child.stderr.emit("data", Buffer.from("npm err boom"));
                    child.emit("close", 1);
                }) as unknown as ReturnType<typeof import("node:child_process").spawn>,
        );
        await expect(
            installRea({ spawnImpl: spawnImpl as never, installDir: mkdtempSync(join(tmpdir(), "rea-install-")) }),
        ).rejects.toMatchObject({
            name: "ReaInstallError",
            message: expect.stringContaining("退出码 1"),
            stderrTail: expect.stringContaining("npm err boom"),
        });
    });

    it("npm install 退出 0 但安装位缺包（布局漂移）→ 显式报错", async () => {
        const emptyDir = mkdtempSync(join(tmpdir(), "rea-install-"));
        const spawnImpl = vi.fn(
            () => new FakeChild((child) => child.emit("close", 0)) as unknown as ReturnType<typeof import("node:child_process").spawn>,
        );
        await expect(installRea({ spawnImpl: spawnImpl as never, installDir: emptyDir })).rejects.toMatchObject({
            name: "ReaInstallError",
            message: expect.stringContaining("布局漂移"),
        });
        rmSync(emptyDir, { recursive: true, force: true });
    });

    it("Windows 超时触发 taskkill 异步 error 事件时不崩宿主进程并回退直杀", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rea-install-timeout-"));
        const fakeBinDir = join(dir, "fake-bin");
        mkdirSync(fakeBinDir, { recursive: true });
        writeFileSync(join(fakeBinDir, "npm.CMD"), "@echo off\r\n");
        vi.stubEnv("PATH", fakeBinDir);
        vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
        const npmChild = new FakeChild(() => {
            /* 挂起等待超时 */
        }) as FakeChild & { pid?: number };
        npmChild.pid = 4242;
        const taskkillCalls: Array<{ cmd: string; args?: readonly string[] }> = [];
        const spawnImpl = vi.fn((cmd: string, argsOrOpts?: unknown) => {
            if (Array.isArray(argsOrOpts) && /(?:^|[\\/])taskkill(?:\.exe)?$/i.test(cmd)) {
                taskkillCalls.push({ cmd, args: argsOrOpts as readonly string[] });
                const tk = new EventEmitter();
                queueMicrotask(() => tk.emit("error", new Error("spawn taskkill ENOENT")));
                return tk as unknown as ReturnType<typeof import("node:child_process").spawn>;
            }
            return npmChild as unknown as ReturnType<typeof import("node:child_process").spawn>;
        });

        try {
            await expect(
                installRea({
                    spawnImpl: spawnImpl as never,
                    installDir: dir,
                    platform: "win32",
                    timeoutMs: 20,
                }),
            ).rejects.toMatchObject({
                name: "ReaInstallError",
                message: expect.stringContaining("超时"),
            });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(taskkillCalls).toHaveLength(1);
            expect(taskkillCalls[0]!.args).toEqual(["/pid", "4242", "/T", "/F"]);
            expect(npmChild.kill).toHaveBeenCalledWith("SIGKILL");
        } finally {
            vi.unstubAllEnvs();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("checkNodeVersion（无 shell 参数数组 spawn）", () => {
    it("以参数数组直调可执行文件且不启用 shell:true，避免路径命令注入", async () => {
        const maliciousPath = `/opt/node"; touch /tmp/pwned; #`;
        const spawnImpl = vi.fn(
            () =>
                new FakeChild((child) => {
                    child.stdout.emit("data", Buffer.from("v22.19.0\n"));
                    child.emit("close", 0);
                }) as unknown as ReturnType<typeof import("node:child_process").spawn>,
        );

        const res = await checkNodeVersion(maliciousPath, spawnImpl as never);

        expect(res.ok).toBe(true);
        expect(res.version).toBe("v22.19.0");
        expect(spawnImpl).toHaveBeenCalledTimes(1);
        const [cmd, args, opts] = spawnImpl.mock.calls[0] as unknown[];
        expect(cmd).toBe(maliciousPath);
        expect(args).toEqual(["--version"]);
        expect(opts).toEqual({ stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        expect((opts as { shell?: unknown }).shell).toBeUndefined();
    });

    it("非零退出时返回 ok:false 与可读失败提示", async () => {
        const spawnImpl = vi.fn(
            () => new FakeChild((child) => child.emit("close", 127)) as unknown as ReturnType<typeof import("node:child_process").spawn>,
        );
        const res = await checkNodeVersion("/missing/node", spawnImpl as never);
        expect(res.ok).toBe(false);
        expect(res.message).toContain("退出码 127");
    });

    it("默认 spawn 且指向 process.execPath 时直接解析 process.version", async () => {
        const res = await checkNodeVersion(process.execPath);
        expect(res.version).toBe(process.version);
        expect(res.ok).toBe(isNodeVersionSupported(process.version));
    });
});
