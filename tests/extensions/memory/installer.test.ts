/**
 * installer.test.ts — 回归测试：保留 optionalDependencies、Windows 安全 spawn 与孤儿备份自愈回滚。
 */
import { initMemoryTestContext } from "./setup-ctx.js";
initMemoryTestContext();
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    buildNpmInstallArgs,
    buildNpmSpawnSpec,
    fetchTdaiLatestVersion,
    installTdaiEngine,
    readTdaiInstallStatus,
    resolveInstalledTdaiPackageDir,
    recoverOrphanBackup,
    TDAI_PACKAGE,
} from "@/extensions/memory/installer.js";

/** 在目录里放一个假 npm.cmd（内容不执行，仅用于 PATH 解析命中）。 */
function writeFakeNpmCmd(dir: string): string {
    mkdirSync(dir, { recursive: true });
    const npmCmd = join(dir, "npm.cmd");
    writeFileSync(npmCmd, "@echo off\r\n", "utf8");
    return npmCmd;
}

/** 隔离 PATH/PATHEXT/HOME/USERPROFILE/LOCALAPPDATA（findExecutable 的 PATH 与兜底目录来源），返回恢复函数。 */
function isolatePathEnv(overrides: Record<string, string>): () => void {
    const keys = ["PATH", "PATHEXT", "HOME", "USERPROFILE", "LOCALAPPDATA"];
    const snapshot = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    // Linux 大小写敏感文件系统上默认无 PATHEXT 时会探大写 .CMD，显式统一为小写扩展名以匹配 npm.cmd 桩文件
    process.env.PATHEXT = overrides.PATHEXT ?? ".com;.exe;.bat;.cmd";
    for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
    return () => {
        for (const [key, value] of Object.entries(snapshot)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
}

function writeHealthyTdaiPackage(modulesDir: string, version: string): void {
    const pkgDir = join(modulesDir, TDAI_PACKAGE);
    mkdirSync(join(pkgDir, "src/core/storage"), { recursive: true });
    mkdirSync(join(pkgDir, "src/utils"), { recursive: true });
    // 声明运行时关键依赖（与上游 memory-tencentdb@1.0.3 的 dependencies 子集同构），
    // 并落对应的依赖桩目录 —— 健康检查必须覆盖依赖面。
    const deps: Record<string, string> = {
        "@tencentdb-agent-memory/tcvdb-text": "^0.1.1",
        "sqlite-vec": "0.1.7-alpha.2",
        "@node-rs/jieba": "^2.0.1",
    };
    writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({ name: TDAI_PACKAGE, version, dependencies: deps }),
        "utf8",
    );
    for (const dep of Object.keys(deps)) {
        const depDir = join(modulesDir, ...dep.split("/"));
        mkdirSync(depDir, { recursive: true });
        writeFileSync(join(depDir, "package.json"), JSON.stringify({ name: dep }), "utf8");
    }
    writeFileSync(join(pkgDir, "src/core/tdai-core.ts"), "export class TdaiCore {}", "utf8");
    writeFileSync(join(pkgDir, "src/config.ts"), "export function parseConfig() { return {}; }", "utf8");
    writeFileSync(join(pkgDir, "src/core/storage/adapter.ts"), "export class StorageAdapter {}", "utf8");
    writeFileSync(join(pkgDir, "src/utils/session-filter.ts"), "export class SessionFilter {}", "utf8");
}

describe("memory installer", () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), "memory-installer-test-"));
    });

    afterEach(() => {
        rmSync(tempDir, { recursive: true, force: true });
    });

    it("buildNpmInstallArgs：不传 --omit=optional（保留 sqlite-vec/jieba 平台二进制），保留 --ignore-scripts", () => {
        const args = buildNpmInstallArgs({
            installDir: "/tmp/my dir/vendor/memory-tencentdb",
            packageSpec: `${TDAI_PACKAGE}@latest`,
            registryBase: "https://registry.npmjs.org",
        });

        expect(args).not.toContain("--omit=optional");
        expect(args).toContain("--ignore-scripts");
        expect(args).toContain("--no-audit");
        expect(args).toContain("--no-fund");
    });

    it("buildNpmSpawnSpec：Windows 不用 shell:true，走 cmd.exe + windowsVerbatimArguments 安全转义含空格路径", () => {
        const npmDir = join(tempDir, "fake-path");
        writeFakeNpmCmd(npmDir);
        const restoreEnv = isolatePathEnv({ PATH: npmDir });
        try {
            const args = buildNpmInstallArgs({
                installDir: "C:\\Users\\Alice Smith\\AppData\\seedagent",
                packageSpec: `${TDAI_PACKAGE}@latest`,
                registryBase: "https://registry.npmjs.org",
            });

            const winSpec = buildNpmSpawnSpec(args, "win32");
            expect(winSpec.opts.shell).toBeUndefined();
            expect(winSpec.opts.windowsVerbatimArguments).toBe(true);
            expect(winSpec.args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"]);
            expect(winSpec.args[4]).toContain("Alice Smith");

            const linuxSpec = buildNpmSpawnSpec(args, "linux");
            expect(linuxSpec.command).toBe("npm");
            expect(linuxSpec.opts.detached).toBe(true);
            expect(linuxSpec.opts.shell).toBeUndefined();
        } finally {
            restoreEnv();
        }
    });

    it("buildNpmSpawnSpec（win32）：npm 必须经 PATH 锁定为绝对路径（防 %~dp0 退化为 CWD 与 CWD 劫持）", () => {
        // 场景回放（桌面打包版真实故障）：Tauri 以 CWD=resources\seedagent 启动服务端，
        // cmd.exe 裸名调用 PATH 命中的 npm.cmd 时 %~dp0 展开为 CWD，npm.cmd 把
        // NODE_EXE / npm-cli.js 解析进打包目录（有捆绑 node.exe、无 npm JS 文件）→
        // 双 MODULE_NOT_FOUND、退出码 1。CWD 里即使有伪造 npm.cmd 也不得被选中。
        const npmDir = join(tempDir, "real-npm");
        const fakeNpmCmd = writeFakeNpmCmd(npmDir);
        const decoyDir = join(tempDir, "decoy-cwd");
        writeFakeNpmCmd(decoyDir);

        const previousCwd = process.cwd();
        process.chdir(decoyDir);
        const restoreEnv = isolatePathEnv({ PATH: npmDir });
        try {
            const winSpec = buildNpmSpawnSpec(["install", "--prefix", tempDir], "win32");
            const cmdLine = winSpec.args[4] as string;
            // 必须内嵌 PATH 命中的 npm.cmd 绝对路径，而不是裸名 "npm.cmd"
            // （PATHEXT 提供的扩展名可能是大写 .CMD，文件系统大小写不敏感，断言按小写比较）
            expect(cmdLine.toLowerCase()).toContain(fakeNpmCmd.toLowerCase());
            expect(cmdLine).not.toContain('""npm.cmd"');
            // CWD 里的伪造 npm.cmd（劫持诱饵）不得被选中
            expect(cmdLine.toLowerCase()).not.toContain(decoyDir.toLowerCase());
            expect(winSpec.opts.shell).toBeUndefined();
        } finally {
            restoreEnv();
            process.chdir(previousCwd);
        }
    });

    it("buildNpmSpawnSpec（win32）：PATH 与兜底目录均无 npm 时同步抛 ENOENT（不落成难排查的 spawn 失败）", () => {
        const emptyDir = join(tempDir, "empty-path");
        mkdirSync(emptyDir, { recursive: true });
        const restoreEnv = isolatePathEnv({ PATH: emptyDir, HOME: emptyDir, USERPROFILE: emptyDir, LOCALAPPDATA: emptyDir });
        try {
            expect(() => buildNpmSpawnSpec(["--version"], "win32")).toThrowError(
                expect.objectContaining({ code: "ENOENT" }),
            );
        } finally {
            restoreEnv();
        }
    });

    it("fetchTdaiLatestVersion：scoped 包名编码 @scope%2Fname（@ 保持原样）且携带精简元数据 Accept 头", async () => {
        let capturedUrl = "";
        let capturedAccept: string | undefined;
        const fetchImpl = vi.fn(async (url: string | URL, init?: { headers?: Record<string, string> }) => {
            capturedUrl = String(url);
            capturedAccept = init?.headers?.Accept;
            return new Response(JSON.stringify({ "dist-tags": { latest: "1.0.3" } }), { status: 200 });
        }) as unknown as typeof fetch;

        const version = await fetchTdaiLatestVersion(fetchImpl, "https://registry.npmjs.org/");
        expect(version).toBe("1.0.3");
        // P0 回归：修复前把 "@" 编成 %40 却保留 "/"，registry 按 /:package/:version 路由必返 404
        expect(capturedUrl).toBe("https://registry.npmjs.org/@tencentdb-agent-memory%2Fmemory-tencentdb");
        expect(capturedAccept).toBe("application/vnd.npm.install-v1+json");
    });

    it("buildNpmSpawnSpec（win32）：/c 整行必须再包一层最外层引号（cmd /s 会剥最外层引号）", () => {
        const npmDir = join(tempDir, "fake-path");
        const fakeNpmCmd = writeFakeNpmCmd(npmDir);
        const restoreEnv = isolatePathEnv({ PATH: npmDir });
        try {
            const args = buildNpmInstallArgs({
                installDir: "C:\some dir",
                packageSpec: `${TDAI_PACKAGE}@latest`,
                registryBase: "https://registry.npmjs.org",
            });
            const winSpec = buildNpmSpawnSpec(args, "win32");
            const cmdLine = winSpec.args[4] as string;
            // P0 回归：修复前直接传 cmdLine，cmd.exe /s 剥引号后参数断裂。
            // 整行必须以绝对路径 npm.cmd 的引号开头（外层引号 + 可执行文件引号；PATHEXT 扩展名大小写不敏感）
            expect(cmdLine.toLowerCase().startsWith((`""${fakeNpmCmd}`).toLowerCase())).toBe(true);
            expect(cmdLine.endsWith('"')).toBe(true);
            // 含引号的参数必须双层转义：裸引号也要翻倍转义（(\*) 而非 (\+)）
            const escaped = buildNpmSpawnSpec(
                ['install', 'note "quoted" value'],
                "win32",
            );
            expect(escaped.args[4]).toContain("\\^^^\"");
        } finally {
            restoreEnv();
        }
    });

    it.skipIf(process.platform !== "win32")(
        "installTdaiEngine：npm 不可解析时给出可操作的错误提示（而不是裸 spawn 失败）",
        async () => {
            const emptyDir = join(tempDir, "empty-path");
            mkdirSync(emptyDir, { recursive: true });
            const restoreEnv = isolatePathEnv({
                PATH: emptyDir,
                HOME: emptyDir,
                USERPROFILE: emptyDir,
                LOCALAPPDATA: emptyDir,
            });
            try {
                await expect(installTdaiEngine({ installDir: tempDir })).rejects.toThrow("未找到 npm 命令");
            } finally {
                restoreEnv();
            }
        },
    );

    it("依赖完整性：依赖 package.json 被定点删除（2026-12-16 事故复现）→ healthy=false", () => {
        writeHealthyTdaiPackage(join(tempDir, "node_modules"), "1.0.3");
        // 事故现场：tcvdb-text 目录在（dist/data 都在）但唯独 package.json 被删，
        // 旧版健康检查只看自家 5 个文件 → 仍报 healthy=true，引擎加载才炸，
        // 还顺手把解析器「无 package.json」结论缓存进进程级缓存（文件恢复后也救不回来）
        rmSync(
            join(tempDir, "node_modules", "@tencentdb-agent-memory", "tcvdb-text", "package.json"),
            { force: true },
        );
        expect(readTdaiInstallStatus(tempDir)).toEqual({
            installed: true,
            version: "1.0.3",
            healthy: false,
        });
    });

    it("依赖完整性：依赖目录整个缺失 → healthy=false", () => {
        writeHealthyTdaiPackage(join(tempDir, "node_modules"), "1.0.3");
        rmSync(join(tempDir, "node_modules", "sqlite-vec"), { recursive: true, force: true });
        expect(readTdaiInstallStatus(tempDir).healthy).toBe(false);
    });

    it("坏装时 resolveInstalledTdaiPackageDir 返回 undefined（loadTdaiModules 不碰 jiti，防解析缓存中毒）", () => {
        writeHealthyTdaiPackage(join(tempDir, "node_modules"), "1.0.3");
        rmSync(
            join(tempDir, "node_modules", "@tencentdb-agent-memory", "tcvdb-text", "package.json"),
            { force: true },
        );
        expect(resolveInstalledTdaiPackageDir(tempDir)).toBeUndefined();
    });

    it("vendor 坏装时 fail-closed：返回 undefined", () => {
        const vendorDir = join(tempDir, "vendor");
        writeHealthyTdaiPackage(join(vendorDir, "node_modules"), "1.0.3");

        // 破坏 vendor 依赖（tcvdb-text/package.json 缺失）
        rmSync(
            join(vendorDir, "node_modules", "@tencentdb-agent-memory", "tcvdb-text", "package.json"),
            { force: true },
        );
        expect(readTdaiInstallStatus(vendorDir)).toEqual({
            installed: true,
            version: "1.0.3",
            healthy: false,
        });
        expect(resolveInstalledTdaiPackageDir(vendorDir)).toBeUndefined();
    });

    it("区分包目录不存在（installed=false）与包目录存在但缺 package.json（installed=true, healthy=false），两者均返回 undefined", () => {
        const vendorDir = join(tempDir, "vendor-broken-pkgjson");

        // 1. 包目录不存在 → installed=false，不再回落宿主 node_modules
        expect(readTdaiInstallStatus(vendorDir)).toEqual({ installed: false });
        expect(resolveInstalledTdaiPackageDir(vendorDir)).toBeUndefined();

        // 2. 包目录存在但 package.json 缺失 → installed=true, version=undefined, healthy=false
        const vendorPkgDir = join(vendorDir, "node_modules", TDAI_PACKAGE);
        mkdirSync(vendorPkgDir, { recursive: true });
        expect(readTdaiInstallStatus(vendorDir)).toEqual({
            installed: true,
            version: undefined,
            healthy: false,
        });
        expect(resolveInstalledTdaiPackageDir(vendorDir)).toBeUndefined();
    });

    it("vendor 健康安装时返回包根目录", () => {
        const vendorDir = join(tempDir, "healthy-vendor");
        writeHealthyTdaiPackage(join(vendorDir, "node_modules"), "1.0.3");
        expect(resolveInstalledTdaiPackageDir(vendorDir)).toBe(join(vendorDir, "node_modules", TDAI_PACKAGE));
    });

    it("孤儿备份自愈：上次升级中断仅剩 node_modules.bak-* 时，先恢复再重装，若本次仍失败可无损回滚", async () => {
        const orphanBackup = join(tempDir, "node_modules.bak-1700000000000");
        writeHealthyTdaiPackage(orphanBackup, "1.0.2");

        // live node_modules 缺失
        expect(readTdaiInstallStatus(tempDir)).toEqual({ installed: false });

        // 模拟本次 npm install 失败（非零退出）
        const failingSpawn = vi.fn(() => {
            const child = new EventEmitter() as unknown as {
                stderr: EventEmitter;
                pid: number;
                kill: ReturnType<typeof vi.fn>;
                on: EventEmitter["on"];
                emit: EventEmitter["emit"];
            };
            child.stderr = new EventEmitter();
            child.pid = 99999;
            child.kill = vi.fn();
            queueMicrotask(() => {
                child.stderr.emit("data", Buffer.from("network error"));
                child.emit("close", 1);
            });
            return child as never;
        });

        await expect(
            installTdaiEngine({
                installDir: tempDir,
                spawnImpl: failingSpawn as never,
            }),
        ).rejects.toThrow("npm install 退出码 1");

        // 孤儿备份未被清掉，而是恢复到了 live node_modules
        expect(readTdaiInstallStatus(tempDir)).toEqual({
            installed: true,
            version: "1.0.2",
            healthy: true,
        });
        expect(existsSync(join(tempDir, "node_modules", TDAI_PACKAGE, "package.json"))).toBe(true);
    });

    it("recoverOrphanBackup：当 live 已健康时不做任何覆盖", () => {
        writeHealthyTdaiPackage(join(tempDir, "node_modules"), "1.0.3");
        writeHealthyTdaiPackage(join(tempDir, "node_modules.bak-1"), "1.0.1");

        expect(recoverOrphanBackup(tempDir)).toBe(false);
        expect(readTdaiInstallStatus(tempDir).version).toBe("1.0.3");
    });
});
