// tests/extensions/tunnel/installers/devbridge-installer.test.ts
// devbridge 安装器测试：POSIX 分支断言 spawn `bash <tmp> -s`（脚本先经 fetch 下载到
// installDir 暂存）；win32 分支断言官方 install.ps1 源 + powershell -File 执行，ps1
// 404 报错并提示手动安装（不静默降级）；readDevbridgeStatus 版本探测 0.2.2-release
// → ok:true、0.1.9 → ok:false。fetch/spawn 全 mock，无网络。
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { spawn as spawnType } from "node:child_process";

import {
    DEVBRIDGE_INSTALL_PS1_URL,
    DEVBRIDGE_INSTALL_SH_URL,
    installDevbridge,
    readDevbridgeStatus,
} from "@/extensions/tunnel/installers/devbridge-installer.js";

const tmpDirs: string[] = [];
afterEach(() => {
    for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

/** fetch mock：按 URL 返回文本（默认 200），记录调用供断言。 */
function fetchText(routes: Record<string, { status?: number; body?: string }> = {}) {
    const calls: string[] = [];
    const impl = (async (url: string) => {
        calls.push(url);
        const hit = routes[url];
        if (!hit || hit.status === 404) return { ok: false, status: 404 } as unknown as Response;
        return { ok: true, status: hit.status ?? 200, text: async () => hit.body ?? "" } as unknown as Response;
    }) as unknown as typeof fetch;
    return { impl, calls };
}

/** spawn mock：按 (cmd, args) 匹配回放 stdout / 退出码，记录全部调用（含 opts.env）。 */
function spawnWith(results: Array<{ when: (cmd: string, args: string[]) => boolean; stdout?: string; code?: number }>) {
    const calls: Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const impl = ((cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
        calls.push({ cmd, args, env: opts?.env });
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

/** devbridge version 探测的通用回放（安装成功路径复用）。 */
const versionOk = (stdout: string) => ({
    when: (cmd: string, args: string[]) => cmd === "devbridge" && args[0] === "version",
    stdout,
});

describe("installDevbridge", () => {
    it("POSIX：官方 install.sh 下载到 installDir 暂存 → spawn `bash <tmp> -s` → 版本回读", async () => {
        const installDir = makeTemp("db-posix-");
        // 模拟官方脚本落位 ~/.huawei/bin/devbridge（homeDir 注入，消除真实家目录依赖）
        const homeDir = makeTemp("db-home-");
        const huaweiBinDir = join(homeDir, ".huawei", "bin");
        mkdirSync(huaweiBinDir, { recursive: true });
        writeFileSync(join(huaweiBinDir, "devbridge"), "#!/bin/sh\n", "utf8");
        const { impl: fetchImpl, calls: fetchCalls } = fetchText({
            [DEVBRIDGE_INSTALL_SH_URL]: { body: "#!/usr/bin/env bash\necho install-devbridge\n" },
        });
        const { impl: spawnImpl, calls: spawnCalls } = spawnWith([
            { when: (cmd) => cmd === "bash", code: 0 },
            versionOk("devbridge version 0.2.2-release (abc123)\n"),
        ]);
        const result = await installDevbridge({
            fetchImpl,
            spawnImpl,
            installDir,
            platform: "linux",
            homeDir,
        });
        expect(result.version).toBe("0.2.2");
        // resolveDevbridgePath 的 POSIX 落位：~/.huawei/bin/devbridge（家目录已注入）
        expect(result.path).toBe(join(homeDir, ".huawei", "bin", "devbridge"));
        // 安装源必须是官方 install.sh（gitcode 官方仓库名 devbrige 为官方拼写）
        expect(fetchCalls).toContain(DEVBRIDGE_INSTALL_SH_URL);
        // POSIX 通道：脚本落盘后以 `bash <tmp> -s` 执行（避免管道）
        const bashCall = spawnCalls.find((c) => c.cmd === "bash");
        expect(bashCall).toBeDefined();
        expect(bashCall!.args[0]).toContain(installDir);
        expect(bashCall!.args[0].endsWith(".sh")).toBe(true);
        expect(bashCall!.args[1]).toBe("-s");
        // 暂存脚本 finally 清理，不留残留
        expect(readdirSync(installDir).filter((n) => n.includes("devbridge-install"))).toEqual([]);
    });

    it("POSIX：安装脚本非零退出 → 报错", async () => {
        const installDir = makeTemp("db-fail-");
        const { impl: fetchImpl } = fetchText({ [DEVBRIDGE_INSTALL_SH_URL]: { body: "echo boom" } });
        const { impl: spawnImpl } = spawnWith([
            { when: (cmd) => cmd === "bash", code: 127 },
        ]);
        await expect(
            installDevbridge({ fetchImpl, spawnImpl, installDir, platform: "linux" }),
        ).rejects.toThrow(/安装脚本执行失败/);
    });

    it("win32：官方 install.ps1 下载暂存 → powershell -File 执行（不静默降级）", async () => {
        const installDir = makeTemp("db-win-");
        // homeDir 注入：官方落位目录置空，走 where 兑底（不泄漏真机已装状态）
        const homeDir = makeTemp("db-home-w");
        mkdirSync(join(homeDir, ".huawei", "bin"), { recursive: true });
        const { impl: fetchImpl, calls: fetchCalls } = fetchText({
            [DEVBRIDGE_INSTALL_PS1_URL]: { body: "Write-Host install-devbridge\n" },
        });
        // powershell.exe（5.1）对无 BOM 文件按 ANSI/GBK 解读，官方脚本含中文注释会被
        // 多字节错配吞掉引号/花括号 → ParserError；在 -File 执行时点读暂存脚本断言 BOM
        let stagedScript = "";
        const { impl: spawnImpl, calls: spawnCalls } = spawnWith([
            {
                when: (cmd, args) => {
                    if (cmd === "powershell.exe") {
                        const fileIdx = args.indexOf("-File");
                        if (fileIdx >= 0) stagedScript = readFileSync(args[fileIdx + 1], "utf8");
                    }
                    return cmd === "powershell.exe";
                },
                code: 0,
            },
            versionOk("devbridge version 0.2.2-release\n"),
            { when: (cmd) => cmd === "where", stdout: "C:\\Program Files\\devbridge\\devbridge.exe\n" },
        ]);
        const result = await installDevbridge({
            fetchImpl,
            spawnImpl,
            installDir,
            platform: "win32",
            homeDir,
        });
        expect(result.version).toBe("0.2.2");
        // win32 可执行路径取自 where devbridge 输出的首个非空行
        expect(result.path).toBe("C:\\Program Files\\devbridge\\devbridge.exe");
        // 探测/where 调用必须子 env PATH 前插官方落位目录：官方脚本只写注册表
        // User PATH，长期运行的宿主进程 PATH 是安装前旧值，不前插必然 ENOENT
        const binPrefix = `${join(homeDir, ".huawei", "bin")}${delimiter}`;
        const winProbeCall = spawnCalls.find((c) => c.cmd === "devbridge");
        expect(winProbeCall?.env?.PATH?.startsWith(binPrefix)).toBe(true);
        const whereCall = spawnCalls.find((c) => c.cmd === "where");
        expect(whereCall?.env?.PATH?.startsWith(binPrefix)).toBe(true);
        // win32 通道必须走官方 ps1 源（裁定：脚本不存在时报错，不静默降级）
        expect(fetchCalls).toContain(DEVBRIDGE_INSTALL_PS1_URL);
        const psCall = spawnCalls.find((c) => c.cmd === "powershell.exe");
        expect(psCall).toBeDefined();
        expect(psCall!.args).toContain("-File");
        const fileIdx = psCall!.args.indexOf("-File");
        expect(psCall!.args[fileIdx + 1].endsWith(".ps1")).toBe(true);
        expect(psCall!.args[fileIdx + 1]).toContain(installDir);
        // 暂存 ps1 必须带 UTF-8 BOM（Node utf8 读取保留 BOM 为首字符）
        expect(stagedScript.charCodeAt(0)).toBe(0xfeff);
    });

    it("win32：官方落位 ~/.huawei/bin/devbridge.exe 存在 → 直接返回绝对路径（不再查 where）", async () => {
        const installDir = makeTemp("db-win2-");
        const homeDir = makeTemp("db-home-w2");
        const binDir = join(homeDir, ".huawei", "bin");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "devbridge.exe"), "MZ", "utf8");
        const { impl: fetchImpl } = fetchText({
            [DEVBRIDGE_INSTALL_PS1_URL]: { body: "Write-Host install-devbridge\n" },
        });
        const { impl: spawnImpl, calls: spawnCalls } = spawnWith([
            { when: (cmd) => cmd === "powershell.exe", code: 0 },
            versionOk("devbridge version 0.2.2-release\n"),
        ]);
        const result = await installDevbridge({ fetchImpl, spawnImpl, installDir, platform: "win32", homeDir });
        expect(result.path).toBe(join(binDir, "devbridge.exe"));
        expect(spawnCalls.some((c) => c.cmd === "where")).toBe(false);
    });

    it("win32：官方 install.ps1 不存在（404）→ 报错并提示手动安装", async () => {
        const installDir = makeTemp("db-404-");
        const { impl: fetchImpl } = fetchText({}); // 所有 URL 404
        await expect(
            installDevbridge({ fetchImpl, spawnImpl: spawnWith([]).impl, installDir, platform: "win32" }),
        ).rejects.toThrow(/手动安装/);
    });

    it("安装脚本成功但 devbridge 命令仍不可用 → 报错（不产出假成功）", async () => {
        const installDir = makeTemp("db-ghost-");
        const { impl: fetchImpl } = fetchText({ [DEVBRIDGE_INSTALL_SH_URL]: { body: "echo ok" } });
        const { impl: spawnImpl } = spawnWith([{ when: (cmd) => cmd === "bash", code: 0 }]);
        await expect(
            installDevbridge({ fetchImpl, spawnImpl, installDir, platform: "linux" }),
        ).rejects.toThrow(/不可用/);
    });
});

describe("readDevbridgeStatus", () => {
    it("0.2.2-release → {installed:true, version:'0.2.2', ok:true}", async () => {
        const { impl } = spawnWith([versionOk("devbridge version 0.2.2-release (abc123)\n")]);
        expect(await readDevbridgeStatus({ spawnImpl: impl, platform: "linux" })).toEqual({
            installed: true,
            version: "0.2.2",
            ok: true,
        });
    });

    it("0.1.9 → ok:false（<0.2 不满足）", async () => {
        const { impl } = spawnWith([versionOk("devbridge version 0.1.9 (old)\n")]);
        const status = await readDevbridgeStatus({ spawnImpl: impl, platform: "linux" });
        expect(status.installed).toBe(true);
        expect(status.version).toBe("0.1.9");
        expect(status.ok).toBe(false);
    });

    it("1.3.0 → ok:true（1.0+ 天然满足 ≥0.2）", async () => {
        const { impl } = spawnWith([versionOk("devbridge version 1.3.0\n")]);
        expect((await readDevbridgeStatus({ spawnImpl: impl, platform: "linux" })).ok).toBe(true);
    });

    it("devbridge 不在 PATH（非零退出）→ {installed:false}", async () => {
        const { impl } = spawnWith([versionOk("")].map((r) => ({ ...r, code: 127 })));
        expect(await readDevbridgeStatus({ spawnImpl: impl, platform: "linux" })).toEqual({ installed: false });
    });
});
