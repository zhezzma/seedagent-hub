import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
    cleanupStaleGuard,
    isProcessAlive,
    killProcessTree,
    matchesShape,
    readGuardFile,
    readLiveCmdline,
    writeGuardFile,
} from "@/extensions/tunnel/process-guard.js";

/**
 * process-guard 测试：守卫文件读写 / 进程存活探测 / cmdline 形状归一化比对 /
 * 陈旧守卫清理（依赖注入 fake）。win32 分支不要求真机，用注入 spawnImpl 验证
 * PowerShell 命令行形状。
 */

function tmpGuardPath(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seedagent-guard-"));
    return path.join(dir, name);
}

describe("matchesShape", () => {
    const snapshotArgv = ["/usr/local/bin/devbridge", "host", "t1", "--api-key", "OLD", "--port", "18799"];

    it("完全相同的 argv 命中", () => {
        expect(matchesShape(snapshotArgv, [...snapshotArgv])).toBe(true);
    });

    it("tunnelId 不同（t1 vs t2）不命中", () => {
        const live = ["/usr/local/bin/devbridge", "host", "t2", "--api-key", "OLD", "--port", "18799"];
        expect(matchesShape(snapshotArgv, live)).toBe(false);
    });

    it("api-key 轮换后（OLD vs NEW）仍命中", () => {
        const live = ["/usr/local/bin/devbridge", "host", "t1", "--api-key", "NEW", "--port", "18799"];
        expect(matchesShape(snapshotArgv, live)).toBe(true);
    });

    it("token / -k / -t 的值同样归一化", () => {
        expect(matchesShape(
            ["devbridge", "host", "t1", "--token", "OLD"],
            ["devbridge", "host", "t1", "--token", "NEW"],
        )).toBe(true);
        expect(matchesShape(
            ["devbridge", "host", "t1", "-k", "OLD"],
            ["devbridge", "host", "t1", "-k", "NEW"],
        )).toBe(true);
        expect(matchesShape(
            ["devbridge", "host", "t1", "-t", "OLD"],
            ["devbridge", "host", "t1", "-t", "NEW"],
        )).toBe(true);
    });

    it("内联形态 --api-key=<v> / --token=<v> / -k=<v> / -t=<v> 均由 SECRET_FLAGS 驱动归一化", () => {
        expect(matchesShape(
            ["devbridge", "host", "t1", "--api-key=OLD"],
            ["devbridge", "host", "t1", "--api-key=NEW"],
        )).toBe(true);
        expect(matchesShape(
            ["devbridge", "host", "t1", "--token=OLD"],
            ["devbridge", "host", "t1", "--token=NEW"],
        )).toBe(true);
        expect(matchesShape(
            ["devbridge", "host", "t1", "-k=OLD"],
            ["devbridge", "host", "t1", "-k=NEW"],
        )).toBe(true);
        expect(matchesShape(
            ["devbridge", "host", "t1", "-t=OLD"],
            ["devbridge", "host", "t1", "-t=NEW"],
        )).toBe(true);
    });

    it("argv[0] 只比 basename：POSIX 路径与 win32 路径等价（含 .exe 后缀）", () => {
        expect(matchesShape(
            ["/a/b/c", "host", "t1"],
            ["C:\\a\\b\\c.exe", "host", "t1"],
        )).toBe(true);
        // basename 不同则不命中
        expect(matchesShape(
            ["/a/b/c", "host", "t1"],
            ["/a/b/other", "host", "t1"],
        )).toBe(false);
    });
});

describe("writeGuardFile / readGuardFile", () => {
    it("落盘前脱敏所有密钥参数（含 -k=/-t= 内联形态）并设置 0o600 权限，且与带真密钥的现场 argv 仍 matchesShape", () => {
        const file = tmpGuardPath("guard.json");
        writeGuardFile(file, {
            pid: 1234,
            argv: ["devbridge", "host", "t1", "--api-key", "secret", "--token=tok123", "-k=shortkey", "-t=shorttok"],
        });
        const raw = fs.readFileSync(file, "utf8");
        expect(raw).not.toContain("secret");
        expect(raw).not.toContain("tok123");
        expect(raw).not.toContain("shortkey");
        expect(raw).not.toContain("shorttok");
        const parsed = readGuardFile(file);
        expect(parsed).toEqual({
            pid: 1234,
            argv: [
                "devbridge",
                "host",
                "t1",
                "--api-key",
                "<redacted>",
                "--token=<redacted>",
                "-k=<redacted>",
                "-t=<redacted>",
            ],
        });
        expect(matchesShape(
            parsed!.argv,
            ["devbridge", "host", "t1", "--api-key", "NEW-SECRET", "--token=NEW-TOK", "-k=NEW-K", "-t=NEW-T"],
        )).toBe(true);
        if (process.platform !== "win32") {
            expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        }
    });

    it("覆写已有宽松权限（0o644）的守卫文件时，非 win32 平台显式 chmodSync 收紧到 0o600", () => {
        if (process.platform === "win32") return;
        const file = tmpGuardPath("existing-loose.json");
        fs.writeFileSync(file, "old", { encoding: "utf8", mode: 0o644 });
        fs.chmodSync(file, 0o644);
        expect(fs.statSync(file).mode & 0o777).toBe(0o644);

        writeGuardFile(file, { pid: 5678, argv: ["devbridge", "host", "t1", "-k=secret"] });
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(readGuardFile(file)).toEqual({
            pid: 5678,
            argv: ["devbridge", "host", "t1", "-k=<redacted>"],
        });
    });

    it("坏 JSON → null", () => {
        const file = tmpGuardPath("bad.json");
        fs.writeFileSync(file, "{not json", "utf8");
        expect(readGuardFile(file)).toBeNull();
    });

    it("文件不存在 / 形状不符（pid 非整数 / argv 非字符串数组）→ null", () => {
        expect(readGuardFile(path.join(os.tmpdir(), "seedagent-guard-definitely-missing.json"))).toBeNull();
        const file = tmpGuardPath("wrong-shape.json");
        fs.writeFileSync(file, JSON.stringify({ pid: "123", argv: ["a"] }), "utf8");
        expect(readGuardFile(file)).toBeNull();
        fs.writeFileSync(file, JSON.stringify({ pid: 123, argv: [1, 2] }), "utf8");
        expect(readGuardFile(file)).toBeNull();
    });
});

describe("isProcessAlive", () => {
    it("当前进程 pid 为真", () => {
        expect(isProcessAlive(process.pid)).toBe(true);
    });

    it("不存在的大 pid（4×10⁶）为假", () => {
        expect(isProcessAlive(4_000_000)).toBe(false);
    });
});

describe("readLiveCmdline", () => {
    it("POSIX：读 /proc/<pid>/cmdline（NUL 分割，非空数组）", { timeout: 5_000 }, async () => {
        const result = await readLiveCmdline(process.pid);
        // 测试进程跑在 POSIX CI 上：本用例只在非 win32 平台有意义
        if (process.platform !== "win32") {
            expect(Array.isArray(result)).toBe(true);
            expect(result!.length).toBeGreaterThan(0);
        }
    });

    it("win32 分支：注入 spawnImpl 验证 PowerShell 命令行形状并按空白切分", async () => {
        let captured: { command: string; args: string[] } | null = null;
        const spawnImpl = vi.fn((command: string, args: string[]) => {
            captured = { command, args };
            return {
                stdout: {
                    on: (event: string, cb: (chunk: Buffer) => void) => {
                        if (event === "data") setTimeout(() => cb(Buffer.from("devbridge  host   t1 --api-key NEW")), 0);
                    },
                },
                stderr: { on: () => undefined },
                on: (event: string, cb: (code: number) => void) => {
                    if (event === "close") setTimeout(() => cb(0), 5);
                },
            };
        });
        const result = await readLiveCmdline(1234, { platform: "win32", spawnImpl: spawnImpl as never });
        // 命令行形状：Get-CimInstance Win32_Process -Filter "ProcessId=1234"
        const cmdlineText = [...captured!.args].join(" ");
        expect(cmdlineText).toContain("Get-CimInstance Win32_Process -Filter \"ProcessId=1234\"");
        // CommandLine 按 /\s+/ 切分（连续空白不吃进元素）
        expect(result).toEqual(["devbridge", "host", "t1", "--api-key", "NEW"]);
    });

    it("win32 分支：argv0 带空格且被双引号包裹 → 解析出完整 argv0（I1）", async () => {
        const cmdline = '"C:\\Users\\John Smith\\data\\vendor\\tunnel\\bin\\cloudflared.exe" tunnel --no-autoupdate run --token abc';
        const spawnImpl = vi.fn(() => ({
            stdout: {
                on: (event: string, cb: (chunk: Buffer) => void) => {
                    if (event === "data") setTimeout(() => cb(Buffer.from(cmdline)), 0);
                },
            },
            stderr: { on: () => undefined },
            on: (event: string, cb: (code: number) => void) => {
                if (event === "close") setTimeout(() => cb(0), 0);
            },
        }));
        const result = await readLiveCmdline(1234, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(result).toEqual([
            "C:\\Users\\John Smith\\data\\vendor\\tunnel\\bin\\cloudflared.exe",
            "tunnel",
            "--no-autoupdate",
            "run",
            "--token",
            "abc",
        ]);
    });

    it("win32 分支：被反斜杠转义的引号不是 argv0 终止符，其余 token 不受影响（I1）", async () => {
        // 目录名含 \" 转义引号：终止符是它后面的真引号；剩余部分照常按空白切
        const cmdline = String.raw`"C:\prog\"x\"d\devbridge.exe"   host   t1`;
        const spawnImpl = vi.fn(() => ({
            stdout: {
                on: (event: string, cb: (chunk: Buffer) => void) => {
                    if (event === "data") setTimeout(() => cb(Buffer.from(cmdline)), 0);
                },
            },
            stderr: { on: () => undefined },
            on: (event: string, cb: (code: number) => void) => {
                if (event === "close") setTimeout(() => cb(0), 0);
            },
        }));
        const result = await readLiveCmdline(1234, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(result).toEqual([String.raw`C:\prog\"x\"d\devbridge.exe`, "host", "t1"]);
    });

    it("win32 分支：spawn 发 error 事件 → 不挂起，resolve null（I2）", { timeout: 2_000 }, async () => {
        const spawnImpl = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: (event: string, cb: (value: unknown) => void) => {
                if (event === "error") setTimeout(() => cb(new Error("spawn powershell.exe ENOENT")), 0);
            },
        }));
        const result = await readLiveCmdline(1234, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(result).toBeNull();
    });

    it("win32 分支：子进程永不 close + 注入短超时 → 超时 kill 子进程并按保守值 resolve null（I2）", { timeout: 2_000 }, async () => {
        const kill = vi.fn();
        const spawnImpl = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: () => undefined, // 永不 close、永不 error
            kill,
        }));
        const startedAt = Date.now();
        const result = await readLiveCmdline(
            1234,
            { platform: "win32", spawnImpl: spawnImpl as never, readTimeoutMs: 100 },
        );
        expect(result).toBeNull();
        expect(kill).toHaveBeenCalled();
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
    });

    it("win32 分支：拿不到 CommandLine（空输出）→ null", async () => {
        const spawnImpl = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: (event: string, cb: (code: number) => void) => {
                if (event === "close") setTimeout(() => cb(1), 0);
            },
        }));
        const result = await readLiveCmdline(5678, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(result).toBeNull();
    });

    it("win32 分支：argv[1..] 带双引号含空格参数（含内联等号）均正确解析为完整 token", async () => {
        const cmdline = '"C:\\Program Files\\cloudflared.exe" tunnel --config "C:\\Users\\John Smith\\my config.yml" --dir="C:\\My Data\\tunnel" run --token abc';
        const spawnImpl = vi.fn(() => ({
            stdout: {
                on: (event: string, cb: (chunk: Buffer) => void) => {
                    if (event === "data") setTimeout(() => cb(Buffer.from(cmdline)), 0);
                },
            },
            stderr: { on: () => undefined },
            on: (event: string, cb: (code: number) => void) => {
                if (event === "close") setTimeout(() => cb(0), 0);
            },
        }));
        const result = await readLiveCmdline(1234, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(result).toEqual([
            "C:\\Program Files\\cloudflared.exe",
            "tunnel",
            "--config",
            "C:\\Users\\John Smith\\my config.yml",
            "--dir=C:\\My Data\\tunnel",
            "run",
            "--token",
            "abc",
        ]);
    });

    it("darwin 分支：联合 ps comm= 与 args= 解析完整命令行", async () => {
        const captured: Array<{ command: string; args: string[] }> = [];
        const spawnImpl = vi.fn((command: string, args: string[]) => {
            captured.push({ command, args });
            const output = args.includes("comm=")
                ? "/usr/local/bin/devbridge\n"
                : "/usr/local/bin/devbridge host t1 --api-key SECRET\n";
            return {
                stdout: {
                    on: (event: string, cb: (chunk: Buffer) => void) => {
                        if (event === "data") setTimeout(() => cb(Buffer.from(output)), 0);
                    },
                },
                stderr: { on: () => undefined },
                on: (event: string, cb: (code: number) => void) => {
                    if (event === "close") setTimeout(() => cb(0), 0);
                },
            };
        });
        const result = await readLiveCmdline(9876, { platform: "darwin", spawnImpl: spawnImpl as never });
        expect(captured).toEqual([
            { command: "ps", args: ["-ww", "-o", "comm=", "-p", "9876"] },
            { command: "ps", args: ["-ww", "-o", "args=", "-p", "9876"] },
        ]);
        expect(result).toEqual(["/usr/local/bin/devbridge", "host", "t1", "--api-key", "SECRET"]);
    });

    it("darwin 分支：Application Support 含空格可执行路径不劈碎，并与快照 matchesShape 命中", async () => {
        const binPath = "/Users/alice/Library/Application Support/SeedAgent/vendor/tunnel/bin/cloudflared";
        const spawnImpl = vi.fn((_command: string, args: string[]) => {
            const output = args.includes("comm=")
                ? `${binPath}\n`
                : `${binPath} tunnel --no-autoupdate run --token SECRET-TOKEN\n`;
            return {
                stdout: {
                    on: (event: string, cb: (chunk: Buffer) => void) => {
                        if (event === "data") setTimeout(() => cb(Buffer.from(output)), 0);
                    },
                },
                stderr: { on: () => undefined },
                on: (event: string, cb: (code: number) => void) => {
                    if (event === "close") setTimeout(() => cb(0), 0);
                },
            };
        });
        const result = await readLiveCmdline(9876, { platform: "darwin", spawnImpl: spawnImpl as never });
        expect(result).toEqual([
            binPath,
            "tunnel",
            "--no-autoupdate",
            "run",
            "--token",
            "SECRET-TOKEN",
        ]);
        expect(matchesShape(
            [binPath, "tunnel", "--no-autoupdate", "run", "--token", "<redacted>"],
            result!,
        )).toBe(true);
    });

    it("darwin 分支：ps 非零退出 / 超时 → 保守返回 null", { timeout: 2_000 }, async () => {
        const failSpawn = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: (event: string, cb: (code: number) => void) => {
                if (event === "close") setTimeout(() => cb(1), 0);
            },
        }));
        expect(await readLiveCmdline(9876, { platform: "darwin", spawnImpl: failSpawn as never })).toBeNull();

        const kill = vi.fn();
        const hangSpawn = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: () => undefined,
            kill,
        }));
        expect(
            await readLiveCmdline(9876, { platform: "darwin", spawnImpl: hangSpawn as never, readTimeoutMs: 50 }),
        ).toBeNull();
        expect(kill).toHaveBeenCalled();
    });
});

describe("killProcessTree（注入 spawnImpl）", () => {
    it("win32 分支：经统一 killProcessTree 调 taskkill /pid <pid> /T /F", { timeout: 2_000 }, async () => {
        let captured: { command: string; args: string[] } | null = null;
        const spawnImpl = vi.fn((command: string, args: string[]) => {
            captured = { command, args };
            return {
                stdout: { on: () => undefined },
                stderr: { on: () => undefined },
                on: (event: string, cb: (code: number) => void) => {
                    if (event === "close") setTimeout(() => cb(0), 0);
                },
            };
        });
        await killProcessTree(4321, { platform: "win32", spawnImpl: spawnImpl as never });
        expect(captured!.command).toMatch(/(?:^|[\\/])taskkill(?:\.exe)?$/i);
        expect(captured!.args).toEqual(["/pid", "4321", "/T", "/F"]);
    });

    it("win32 分支：spawn 发 error 事件 → 不挂起，正常 resolve 不抛（I2）", { timeout: 2_000 }, async () => {
        const spawnImpl = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: (event: string, cb: (value: unknown) => void) => {
                if (event === "error") setTimeout(() => cb(new Error("spawn taskkill ENOENT")), 0);
            },
        }));
        await expect(
            killProcessTree(1234, { platform: "win32", spawnImpl: spawnImpl as never }),
        ).resolves.toBeUndefined();
    });

    it("win32 分支：taskkill 永不 close + 注入短超时 → 超时 kill 子进程并 resolve 不抛（I2）", { timeout: 2_000 }, async () => {
        const kill = vi.fn();
        const spawnImpl = vi.fn(() => ({
            stdout: { on: () => undefined },
            stderr: { on: () => undefined },
            on: () => undefined, // 永不 close、永不 error
            kill,
        }));
        const startedAt = Date.now();
        await expect(
            killProcessTree(1234, { platform: "win32", spawnImpl: spawnImpl as never, killTimeoutMs: 100 }),
        ).resolves.toBeUndefined();
        expect(kill).toHaveBeenCalled();
        // CI 定时器粒度可提前 1-2ms 触发（killTimeoutMs=100 实测可到 99ms），零容差下界会 flaky，留 10ms 容差
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
    });
});

describe("cleanupStaleGuard（注入 fake 依赖）", () => {
    const snapshotArgv = ["/usr/local/bin/devbridge", "host", "t1", "--api-key", "OLD"];

    it("pid 已死：不 kill，只删文件", async () => {
        const file = tmpGuardPath("dead.json");
        writeGuardFile(file, { pid: 1234, argv: snapshotArgv });
        const kill = vi.fn();
        await cleanupStaleGuard(file, { isAlive: () => false, kill });
        expect(kill).not.toHaveBeenCalled();
        expect(fs.existsSync(file)).toBe(false);
    });

    it("pid 活且形状匹配：kill + 删文件", async () => {
        const file = tmpGuardPath("alive-match.json");
        writeGuardFile(file, { pid: 1234, argv: snapshotArgv });
        const kill = vi.fn();
        await cleanupStaleGuard(file, {
            isAlive: () => true,
            // api-key 轮换（OLD→NEW）后归一化仍匹配 → 视为陈旧进程，应 kill
            liveCmdline: async () => ["/usr/local/bin/devbridge", "host", "t1", "--api-key", "NEW"],
            kill,
        });
        expect(kill).toHaveBeenCalledWith(1234);
        expect(fs.existsSync(file)).toBe(false);
    });

    it("pid 活但形状不匹配（可能是无关进程/PID 复用）：只删文件不 kill", async () => {
        const file = tmpGuardPath("alive-mismatch.json");
        writeGuardFile(file, { pid: 1234, argv: snapshotArgv });
        const kill = vi.fn();
        await cleanupStaleGuard(file, {
            isAlive: () => true,
            // tunnelId 不同：不是我们拉起的那个进程，绝不误杀
            liveCmdline: async () => ["/usr/local/bin/devbridge", "host", "t2", "--api-key", "OLD"],
            kill,
        });
        expect(kill).not.toHaveBeenCalled();
        expect(fs.existsSync(file)).toBe(false);
    });

    it("pid 活但 liveCmdline 返回 null（读不到 cmdline）：保守分支只删文件不 kill（终审补齐）", async () => {
        const file = tmpGuardPath("alive-null-cmdline.json");
        writeGuardFile(file, { pid: 1234, argv: snapshotArgv });
        const kill = vi.fn();
        await cleanupStaleGuard(file, {
            isAlive: () => true,
            // /proc 不可读 / PowerShell 拿不到 CommandLine 等失败 → null：
            // 无法证明是我们拉起的进程，绝不误杀，只清守卫文件
            liveCmdline: async () => null,
            kill,
        });
        expect(kill).not.toHaveBeenCalled();
        expect(fs.existsSync(file)).toBe(false);
    });
});
