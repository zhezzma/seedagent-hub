import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, isAbsolute } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setMcpServerContext } from "@/extensions/mcp-server/ctx.js";
import { validateManualRootPath, type ResolvedRoot } from "@/extensions/mcp-server/config.js";
import { McpPathGuardError, resolveAllowedPath } from "@/extensions/mcp-server/path-guard.js";
import { buildSanitizedShellEnv, GuardedExecutionEnv } from "@/extensions/mcp-server/guarded-env.js";
import { createSlotLimiter } from "@/extensions/mcp-server/slot-limiter.js";
import { createMockExtensionContext } from "../../helpers/mock-ctx.js";

function simpleResolveSafe(base: string, rel: string): string {
    const absBase = resolve(base);
    const absTarget = resolve(absBase, rel || ".");
    const diff = relative(absBase, absTarget);
    if (diff.startsWith("..") || isAbsolute(diff)) {
        const err = new Error(`Path escapes root: ${rel}`) as Error & { httpStatus?: number; name: string };
        err.name = "PathSafetyError";
        err.httpStatus = 403;
        throw err;
    }
    return absTarget;
}

describe("mcp-server path-guard & GuardedExecutionEnv", () => {
    let baseTmp: string;
    let rootA: string;
    let rootB: string;
    let outsideDir: string;
    let roots: ResolvedRoot[];

    let fakeDataRoot: string;

    beforeEach(() => {
        baseTmp = mkdtempSync(join(tmpdir(), "mcp-server-guard-"));
        fakeDataRoot = join(baseTmp, "seedagent-data");
        setMcpServerContext(createMockExtensionContext({
            id: "mcp-server",
            dataRoot: fakeDataRoot,
            overrides: {
                config: {
                    host: () => ({ shellPath: undefined }),
                },
                paths: {
                    dataDir: join(fakeDataRoot, "data", "mcp-server"),
                    rootDir: fakeDataRoot,
                },
                host: {
                    resolveSafePath: simpleResolveSafe,
                },
            },
        }));
        rootA = join(baseTmp, "rootA");
        rootB = join(baseTmp, "rootB");
        outsideDir = join(baseTmp, "outside");
        mkdirSync(join(rootA, "sub"), { recursive: true });
        mkdirSync(rootB, { recursive: true });
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(join(rootA, "hello.txt"), "hello world\n", "utf8");
        writeFileSync(join(rootB, "b.txt"), "from B\n", "utf8");
        writeFileSync(join(outsideDir, "secret.txt"), "top secret\n", "utf8");

        roots = [
            { id: "root-1", label: "rootA", path: rootA, source: "manual" },
            { id: "root-2", label: "rootB", path: rootB, source: "manual" },
        ];
    });

    afterEach(() => {
        rmSync(baseTmp, { recursive: true, force: true });
    });

    it("resolves relative paths against defaultRoot and absolute paths against matching root", () => {
        const rel = resolveAllowedPath("sub/file.txt", roots);
        expect(rel.root.id).toBe("root-1");
        expect(rel.relPath).toBe("sub/file.txt");

        const absB = resolveAllowedPath(join(rootB, "b.txt"), roots);
        expect(absB.root.id).toBe("root-2");
        expect(absB.relPath).toBe("b.txt");
    });

    it("blocks traversal, outside roots, root-self when disallowed, and NUL bytes", () => {
        expect(() => resolveAllowedPath("../outside/secret.txt", roots)).toThrow(McpPathGuardError);
        expect(() => resolveAllowedPath(join(outsideDir, "secret.txt"), roots)).toThrow(McpPathGuardError);
        expect(() => resolveAllowedPath(".", roots, { allowRootSelf: false })).toThrow(McpPathGuardError);
        expect(() => resolveAllowedPath(rootA, roots, { allowRootSelf: false })).toThrow(McpPathGuardError);
        expect(() => resolveAllowedPath("hello\0.txt", roots)).toThrow(McpPathGuardError);
        expect(() => resolveAllowedPath("hello.txt", [])).toThrow(McpPathGuardError);
    });

    it("blocks symlinks escaping allowed roots (when OS allows creating symlinks)", () => {
        const linkPath = join(rootA, "escape-link.txt");
        let created = false;
        try {
            symlinkSync(join(outsideDir, "secret.txt"), linkPath);
            created = true;
        } catch {
            // Windows 无开发者模式/管理员权限时可能 EPERM，跳过 symlink 断言
        }
        if (created) {
            expect(() => resolveAllowedPath("escape-link.txt", roots)).toThrow(McpPathGuardError);
        }
    });

    it("GuardedExecutionEnv enforces read/write/delete/shell permission boundaries", async () => {
        const readOnlyEnv = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });

        const r1 = await readOnlyEnv.readTextFile("hello.txt", BACKGROUND_CONTEXT);
        expect(r1.ok).toBe(true);
        if (r1.ok) expect(r1.value).toBe("hello world\n");

        const rOutside = await readOnlyEnv.readTextFile(join(outsideDir, "secret.txt"), BACKGROUND_CONTEXT);
        expect(rOutside.ok).toBe(false);

        const wBlocked = await readOnlyEnv.writeFile("new.txt", "data", BACKGROUND_CONTEXT);
        expect(wBlocked.ok).toBe(false);

        const dBlocked = await readOnlyEnv.remove("hello.txt", undefined, BACKGROUND_CONTEXT);
        expect(dBlocked.ok).toBe(false);

        const sBlocked = await readOnlyEnv.exec("echo hi", undefined, BACKGROUND_CONTEXT);
        expect(sBlocked.ok).toBe(false);

        const fullEnv = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: true,
                allowDelete: true,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });

        // 禁止写/删根目录自身
        const delRoot = await fullEnv.remove(rootA, { recursive: true }, BACKGROUND_CONTEXT);
        expect(delRoot.ok).toBe(false);

        // 交互命令被拦截
        const interactive = await fullEnv.exec("vim hello.txt", undefined, BACKGROUND_CONTEXT);
        expect(interactive.ok).toBe(false);

        // 越界 cwd 被拦截
        const badCwd = await fullEnv.exec("echo hi", { cwd: outsideDir }, BACKGROUND_CONTEXT);
        expect(badCwd.ok).toBe(false);

        await readOnlyEnv.cleanup(BACKGROUND_CONTEXT);
        await fullEnv.cleanup(BACKGROUND_CONTEXT);
    });

    it("buildSanitizedShellEnv strips BEARER_TOKEN, DATA_DIR, and API secrets; withCwd does not mutate parent env", async () => {
        const sanitized = buildSanitizedShellEnv(
            {
                PATH: "/usr/bin",
                HOME: "/home/u",
                BEARER_TOKEN: "super-secret-bearer",
                DATA_DIR: "/data/seedagent",
                OPENAI_API_KEY: "sk-123",
                MY_CUSTOM_SECRET: "nope",
                GITHUB_TOKEN: "ghp_xxx",
            },
            {
                CUSTOM_OK: "yes",
                BEARER_TOKEN: "injected-override",
            },
        );
        expect(sanitized.PATH).toBe("/usr/bin");
        expect(sanitized.HOME).toBe("/home/u");
        expect(sanitized.CUSTOM_OK).toBe("yes");
        expect(sanitized.BEARER_TOKEN).toBeUndefined();
        expect(sanitized.DATA_DIR).toBeUndefined();
        expect(sanitized.OPENAI_API_KEY).toBeUndefined();
        expect(sanitized.MY_CUSTOM_SECRET).toBeUndefined();
        expect(sanitized.GITHUB_TOKEN).toBeUndefined();

        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const forked = env.withCwd(rootB);
        expect(forked.cwd).toBe(rootB);
        expect(env.cwd).toBe(rootA); // 父 env 未被变异
        expect(() => env.withCwd(outsideDir)).toThrow(McpPathGuardError);

        // validateManualRootPath 拒绝文件系统根目录
        const fsRoot = process.platform === "win32" ? "C:\\" : "/";
        expect(validateManualRootPath(fsRoot).ok).toBe(false);

        await env.cleanup(BACKGROUND_CONTEXT);
    });

    it("blocks nested root ancestor deletion, hardens Windows segments, and resolves relative paths against withCwd", async () => {
        // 1. 嵌套白名单根保护：禁止删除/移动子根的祖先目录
        const nestedChild = join(rootA, "sub", "child-root");
        mkdirSync(nestedChild, { recursive: true });
        const nestedRoots: ResolvedRoot[] = [
            { id: "root-1", label: "rootA", path: rootA, source: "manual" },
            { id: "root-2", label: "child-root", path: nestedChild, source: "manual" },
        ];
        expect(() => resolveAllowedPath("sub", nestedRoots, { allowRootSelf: false })).toThrow(McpPathGuardError);
        expect(resolveAllowedPath("sub", nestedRoots, { allowRootSelf: true }).relPath).toBe("sub");

        // 2. 危险路径段防护：`.. ` 变形全平台拦截；Windows 额外拦截尾随点/空格与设备保留名
        expect(() => resolveAllowedPath("sub/.. /x.txt", roots)).toThrow(McpPathGuardError);
        if (process.platform === "win32") {
            expect(() => resolveAllowedPath("lit.txt.", roots)).toThrow(McpPathGuardError);
            expect(() => resolveAllowedPath("NUL", roots)).toThrow(McpPathGuardError);
            expect(() => resolveAllowedPath("sub/CON.txt", roots)).toThrow(McpPathGuardError);
        }

        // 3. withCwd 派生环境的相对路径解析以新 cwd 为基准，且 createTempDir 会被 cleanup 清理
        const subDir = join(rootA, "sub");
        writeFileSync(join(subDir, "inner.txt"), "inside sub", "utf8");
        const baseEnv = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: true,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const subEnv = baseEnv.withCwd(subDir);
        const readInner = await subEnv.readTextFile("inner.txt", BACKGROUND_CONTEXT);
        expect(readInner.ok).toBe(true);
        if (readInner.ok) expect(readInner.value).toBe("inside sub");

        const tmpDirRes = await subEnv.createTempDir("mcp-test-", BACKGROUND_CONTEXT);
        expect(tmpDirRes.ok).toBe(true);

        // createDir({ recursive: true }) 对根目录自身幂等放行，非 recursive 仍禁止操作根自身
        const mkdirRootRec = await baseEnv.createDir(rootA, { recursive: true }, BACKGROUND_CONTEXT);
        expect(mkdirRootRec.ok).toBe(true);
        const mkdirRootNonRec = await baseEnv.createDir(rootA, { recursive: false }, BACKGROUND_CONTEXT);
        expect(mkdirRootNonRec.ok).toBe(false);

        await baseEnv.cleanup(BACKGROUND_CONTEXT);

        // 4. DATA_DIR 敏感目录硬隔离：即使手动白名单是 DATA_DIR 的父目录，也禁止访问 DATA_DIR 内凭据/配置
        mkdirSync(fakeDataRoot, { recursive: true });
        const dataParent = dirname(fakeDataRoot);
        const parentRoots: ResolvedRoot[] = [
            { id: "root-parent", label: "parent", path: dataParent, source: "manual" },
        ];
        expect(() => resolveAllowedPath(join(fakeDataRoot, "application.json"), parentRoots)).toThrow(McpPathGuardError);

        // 5. Win32 \\?\ 扩展长路径前缀切片对齐：合法路径正常放行，含非法尾随点仍被拦截
        if (process.platform === "win32") {
            const extendedOk = `\\\\?\\${join(rootA, "hello.txt")}`;
            const resolvedExt = resolveAllowedPath(extendedOk, roots);
            expect(resolvedExt.relPath).toBe("hello.txt");

            const extendedBad = `\\\\?\\${join(rootA, "badname.")}`;
            expect(() => resolveAllowedPath(extendedBad, roots)).toThrow(McpPathGuardError);
        }
    });

    it("filters forbidden DATA_DIR and escaping symlinks in listDir, openDirReader, listFiles, and openFileSearch (incl. limit:0)", async () => {
        const escapeLink = join(rootA, "escape-link.txt");
        let symlinkCreated = false;
        try {
            symlinkSync(join(outsideDir, "secret.txt"), escapeLink);
            symlinkCreated = true;
        } catch {
            // Windows 无 symlink 权限时跳过 symlink 项，仍验证 DATA_DIR 与 limit:0
        }

        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: false,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });

        try {
            if (symlinkCreated) {
                const listed = await env.listDir(rootA, BACKGROUND_CONTEXT);
                expect(listed.ok).toBe(true);
                if (listed.ok) {
                    const names = listed.value.map((e) => e.name);
                    expect(names).toContain("hello.txt");
                    expect(names).not.toContain("escape-link.txt");
                }

                // openDirReader 逐页过滤（单页上限 1 也能跳过受禁条目、不提前返回空页）
                const readerRes = await env.openDirReader(rootA, BACKGROUND_CONTEXT);
                expect(readerRes.ok).toBe(true);
                if (readerRes.ok) {
                    const collected: string[] = [];
                    while (true) {
                        const page = await readerRes.value.next(1, BACKGROUND_CONTEXT);
                        expect(page.ok).toBe(true);
                        if (!page.ok) break;
                        for (const item of page.value.entries) collected.push(item.name);
                        if (page.value.done) break;
                    }
                    await readerRes.value.close(BACKGROUND_CONTEXT);
                    expect(collected).toContain("hello.txt");
                    expect(collected).not.toContain("escape-link.txt");
                }
            }

            // 注入 inner.listFiles / inner.openFileSearch 验证过滤、过采样切片与 limit<=0 边界
            const queryCalls: Array<{ text: string; options?: { limit?: number } }> = [];
            const inner = (env as unknown as { inner: Record<string, unknown> }).inner;
            inner.listFiles = async () => ({
                ok: true,
                value: {
                    entries: [
                        { path: "hello.txt", kind: "file" },
                        ...(symlinkCreated ? [{ path: "escape-link.txt", kind: "symlink" }] : []),
                    ],
                    truncated: false,
                },
            });
            inner.openFileSearch = async () => ({
                ok: true,
                value: {
                    query: async (text: string, opts?: { limit?: number }) => {
                        queryCalls.push({ text, options: opts });
                        return {
                            ok: true,
                            value: {
                                matches: [
                                    ...(symlinkCreated ? [{ path: "escape-link.txt", dir: false }] : []),
                                    { path: "hello.txt", dir: false },
                                    { path: "sub", dir: true },
                                ],
                                scanned: 3,
                                complete: true,
                                truncated: false,
                            },
                        };
                    },
                    close: async () => {},
                },
            });

            const filesRes = await env.listFiles(rootA, undefined, BACKGROUND_CONTEXT);
            expect(filesRes.ok).toBe(true);
            if (filesRes.ok) {
                expect(filesRes.value.entries.map((e) => e.path)).toEqual(["hello.txt"]);
            }

            const searchRes = await env.openFileSearch(rootA, undefined, BACKGROUND_CONTEXT);
            expect(searchRes.ok).toBe(true);
            if (searchRes.ok) {
                // 正常 limit=1：受禁条目被过滤后仍能返回 1 条合法匹配
                const q1 = await searchRes.value.query("h", { limit: 1 }, BACKGROUND_CONTEXT);
                expect(q1.ok).toBe(true);
                if (q1.ok) {
                    expect(q1.value.matches.map((m) => m.path)).toEqual(["hello.txt"]);
                }
                expect(queryCalls[0]?.options?.limit).toBeGreaterThan(1);

                // limit: 0：原样透传不放大拉取，且返回空 matches 同时保留 scanned/complete
                const q0 = await searchRes.value.query("h", { limit: 0 }, BACKGROUND_CONTEXT);
                expect(q0.ok).toBe(true);
                if (q0.ok) {
                    expect(q0.value.matches).toEqual([]);
                    expect(q0.value.scanned).toBe(3);
                    expect(q0.value.complete).toBe(true);
                }
                expect(queryCalls[1]?.options).toEqual({ limit: 0 });

                // limit: NaN / -Infinity / 0.5：原样透传且返回空 matches；+Infinity 封顶 10_000
                const qNaN = await searchRes.value.query("h", { limit: Number.NaN }, BACKGROUND_CONTEXT);
                expect(qNaN.ok).toBe(true);
                if (qNaN.ok) expect(qNaN.value.matches).toEqual([]);
                expect(Number.isNaN(queryCalls[2]?.options?.limit)).toBe(true);

                const qNegInf = await searchRes.value.query("h", { limit: Number.NEGATIVE_INFINITY }, BACKGROUND_CONTEXT);
                expect(qNegInf.ok).toBe(true);
                if (qNegInf.ok) expect(qNegInf.value.matches).toEqual([]);
                expect(queryCalls[3]?.options?.limit).toBe(Number.NEGATIVE_INFINITY);

                const qFrac = await searchRes.value.query("h", { limit: 0.5 }, BACKGROUND_CONTEXT);
                expect(qFrac.ok).toBe(true);
                if (qFrac.ok) expect(qFrac.value.matches).toEqual([]);
                expect(queryCalls[4]?.options).toEqual({ limit: 0.5 });

                const qInf = await searchRes.value.query("h", { limit: Number.POSITIVE_INFINITY }, BACKGROUND_CONTEXT);
                expect(qInf.ok).toBe(true);
                if (qInf.ok) expect(qInf.value.matches.map((m) => m.path)).toEqual(["hello.txt", "sub"]);
                expect(queryCalls[5]?.options?.limit).toBe(10_000);

                await searchRes.value.close(BACKGROUND_CONTEXT);
            }
        } finally {
            await env.cleanup(BACKGROUND_CONTEXT);
        }
    });

    it("allows only the executing shell call env to read back its own trusted spill with identity checks", async () => {
        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const spillPath = join(baseTmp, "pi-output-trusted.log");
        writeFileSync(spillPath, "spilled-output", "utf8");
        const inner = (env as unknown as { inner: Record<string, unknown> }).inner;
        const originalExec = inner.exec;
        inner.exec = async () => ({ ok: true, value: { exitCode: 0, spillPath } });
        try {
            const execResult = await env.exec("echo hi", undefined, BACKGROUND_CONTEXT);
            expect(execResult.ok).toBe(true);
        } finally {
            inner.exec = originalExec;
        }

        // 同一 shell 调用 env 可回读自身 spill
        const readerResult = await env.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
        expect(readerResult.ok).toBe(true);
        if (readerResult.ok) {
            const info = await readerResult.value.info(BACKGROUND_CONTEXT);
            expect(info.ok).toBe(true);
            if (info.ok) expect(info.value.size).toBe(14);
            const read = await readerResult.value.read(0, 100, BACKGROUND_CONTEXT);
            expect(read.ok).toBe(true);
            if (read.ok) expect(new TextDecoder().decode(read.value)).toBe("spilled-output");
            await readerResult.value.close(BACKGROUND_CONTEXT);
        }

        // 一次性身份失效后，同 env 与其他调用 env 都不能再读；通用路径权限也未放宽
        const again = await env.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
        expect(again.ok).toBe(false);
        const otherEnv = env.withCwd(rootA);
        const other = await otherEnv.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
        expect(other.ok).toBe(false);
        const outsideRead = await env.readTextFile(join(outsideDir, "secret.txt"), BACKGROUND_CONTEXT);
        expect(outsideRead.ok).toBe(false);
        await env.cleanup(BACKGROUND_CONTEXT);
    });

    it("rejects a spill replaced by symlink or another file after exec returns", async () => {
        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const spillPath = join(baseTmp, "pi-output-replaced.log");
        const replacementPath = join(baseTmp, "pi-output-replacement.log");
        writeFileSync(spillPath, "original", "utf8");
        writeFileSync(replacementPath, "replacement", "utf8");
        const inner = (env as unknown as { inner: Record<string, unknown> }).inner;
        const originalExec = inner.exec;
        inner.exec = async () => ({ ok: true, value: { exitCode: 0, spillPath } });
        try {
            const execResult = await env.exec("echo hi", undefined, BACKGROUND_CONTEXT);
            expect(execResult.ok).toBe(true);
        } finally {
            inner.exec = originalExec;
        }

        unlinkSync(spillPath);
        let symlinkCreated = false;
        try {
            symlinkSync(join(outsideDir, "secret.txt"), spillPath);
            symlinkCreated = true;
        } catch {
            // Windows 无 symlink 权限时仅验证普通文件替换
        }
        if (symlinkCreated) {
            const linked = await env.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
            expect(linked.ok).toBe(false);
            unlinkSync(spillPath);
        }
        renameSync(replacementPath, spillPath);
        const replaced = await env.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
        expect(replaced.ok).toBe(false);
        await env.cleanup(BACKGROUND_CONTEXT);
    });

    it("closes an unconsumed trusted spill reader when the shell call scope ends", async () => {
        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const spillPath = join(baseTmp, "pi-output-unconsumed.log");
        writeFileSync(spillPath, "unused", "utf8");
        const inner = (env as unknown as { inner: Record<string, unknown> }).inner;
        const originalExec = inner.exec;
        inner.exec = async () => ({ ok: true, value: { exitCode: 0, spillPath } });
        try {
            const execResult = await env.exec("echo hi", undefined, BACKGROUND_CONTEXT);
            expect(execResult.ok).toBe(true);
        } finally {
            inner.exec = originalExec;
        }
        await env.closeUnconsumedSpillReader(BACKGROUND_CONTEXT);
        const afterClose = await env.openBinaryReader(spillPath, undefined, BACKGROUND_CONTEXT);
        expect(afterClose.ok).toBe(false);
        await env.cleanup(BACKGROUND_CONTEXT);
    });

    it("validates configured shellPath through resolveBashShellPath instead of bypassing it", () => {
        const missingShell = join(baseTmp, "missing-shell");
        setMcpServerContext(createMockExtensionContext({
            id: "mcp-server",
            dataRoot: fakeDataRoot,
            overrides: {
                config: {
                    host: () => ({ shellPath: missingShell }),
                },
                paths: {
                    dataDir: join(fakeDataRoot, "data", "mcp-server"),
                    rootDir: fakeDataRoot,
                },
                host: {
                    resolveSafePath: simpleResolveSafe,
                },
            },
        }));
        const env = new GuardedExecutionEnv({
            roots,
            defaultRoot: roots[0]!,
            permissions: {
                allowRead: true,
                allowWrite: false,
                allowDelete: false,
                allowShell: true,
                allowCodemode: false,
                allowAgents: false,
            },
            defaultShellTimeoutSec: 30,
        });
        const inner = (env as unknown as { inner: { shellPath?: string } }).inner;
        expect(inner.shellPath).not.toBe(missingShell);
    });

    it("createSlotLimiter enforces FIFO order, supports AbortSignal cancellation and wait timeout", async () => {
        const limiter = createSlotLimiter(1, 50);
        expect(await limiter.acquire()).toBe("acquired");

        const order: string[] = [];
        const ac = new AbortController();
        const w1 = limiter.acquire().then((r) => {
            order.push(`w1:${r}`);
            return r;
        });
        const w2 = limiter.acquire(ac.signal).then((r) => {
            order.push(`w2:${r}`);
            return r;
        });
        const w3 = limiter.acquire().then((r) => {
            order.push(`w3:${r}`);
            return r;
        });

        ac.abort();
        expect(await w2).toBe("aborted");

        limiter.release();
        expect(await w1).toBe("acquired");
        // w3 stays queued past 50ms timeout while w1 holds the slot
        expect(await w3).toBe("timeout");
        expect(order).toEqual(["w2:aborted", "w1:acquired", "w3:timeout"]);
        limiter.release();
    });
});
