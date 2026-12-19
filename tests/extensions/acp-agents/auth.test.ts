/**
 * acp_login 的登录流程（真实子进程 + 官方 SDK）：
 * 终端型方式由本端起交互进程（用 agent 的启动命令 + 方式自带的参数），输出流回工具、等待粘贴码、
 * 以退出码判定成败；agent 自处理的方式走 authenticate（v1）/ auth/login（v2）；
 * 没报登录方式时退回预设的登录命令；等待超时 / 取消 / 错误码都有确定的结局，且不留进程。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { AcpSessionPool, type PromptInput } from "@/extensions/acp-agents/session-pool.js";
import { AcpLoginSessions, type AcpLoginPool } from "@/extensions/acp-agents/auth.js";
import { resolveWinSystemExe } from "@/shared/win-process.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

setAcpContext({ log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }, paths: { logsDir: tmpdir(), vendorDir: (s = "") => join(tmpdir(), s) }, config: { get: () => ({}), host: () => ({}) } } as any);

/** 断言指定 PID 的子进程确实已退出（process.kill(pid, 0) 抛 ESRCH）。 */
function expectPidDead(pid: number): void {
    let err: (Error & { code?: string }) | undefined;
    try {
        process.kill(pid, 0);
    } catch (error) {
        err = error as Error & { code?: string };
    }
    expect(err).toBeDefined();
    expect(err?.code).toBe("ESRCH");
}

const here = dirname(fileURLToPath(import.meta.url));
const agentScript = join(here, "fake-acp-agent.mjs");
const LOGIN_CODE = "code-42";
const spawnOptions = (mode: string, env: Record<string, string>, protocols?: "auto" | "v1" | "v2") => ({
    command: process.execPath,
    args: [agentScript, mode],
    env: { ACP_FAKE_LOGIN_CODE: LOGIN_CODE, ...env },
    ...(protocols === "v1" ? { protocol: "v1" as const } : {}),
});
const tempDirs: string[] = [];
const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-auth-"));
    tempDirs.push(dir);
    return dir;
};
const idle = () => new AbortController().signal;

const pools: AcpSessionPool[] = [];
const sessions: AcpLoginSessions[] = [];
afterEach(async () => {
    for (const login of sessions.splice(0)) await login.cancelAll();
    await Promise.all(pools.splice(0).map((pool) => pool.closeAll()));
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** 登录前的固定搭配：池子 + 登录会话 + 一个未登录的 auth 模式 agent。 */
function setup(env: Record<string, string>, protocols?: "auto" | "v1" | "v2") {
    const pool = new AcpSessionPool({});
    const login = new AcpLoginSessions(pool, { timeoutMs: 4000 });
    pools.push(pool);
    sessions.push(login);
    pool.register("agy", spawnOptions("auth", env, protocols));
    return { pool, login };
}
const ask = (pool: AcpSessionPool, prompt: string, extra: Partial<PromptInput> = {}) =>
    pool.prompt("agy", { prompt, cwd: here, ownerKey: "owner", abortSignal: idle(), ...extra });

describe("acp-agents auth（登录流程，真实子进程）", () => {
    for (const protocols of ["auto", "v1"] as const) {
        it(`[${protocols}] 终端型登录：不指定方式时优先终端型 → 输出流回、等码 → 粘贴正确代码 → 登录成功，之后 prompt 可用`, async () => {
            const dir = tempDir();
            const { pool, login } = setup({ ACP_FAKE_AUTH_MARKER: join(dir, "auth.json") }, protocols);
            const lines: string[] = [];
            const first = await login.start("agy", { method: undefined, onOutput: (line) => lines.push(line) });
            expect(first.status).toBe("waiting-for-code");
            expect(first.status === "waiting-for-code" && first.prompt).toContain("https://example.test/login");
            expect(lines.join("\n")).toContain("粘贴代码");
            expect(login.pendingLogins()).toEqual([{ alias: "agy", methodId: "terminal-login", since: expect.any(Number) }]);
            const wrong = await login.submitCode("agy", "nope");
            expect(wrong).toMatchObject({ status: "failed", exitCode: 1, message: expect.stringContaining("代码不对") });
            expect(login.pendingLogins()).toEqual([]);
            // 重新发起，再粘贴正确的码
            const second = await login.start("agy", {});
            expect(second.status).toBe("waiting-for-code");
            const ok = await login.submitCode("agy", LOGIN_CODE);
            expect(ok).toEqual({ status: "ok", methodId: "terminal-login" });
            expect(existsSync(join(dir, "auth.json"))).toBe(true);
            // 登录标记已存在：同一个 agent 进程现在可以正常应答
            const outcome = await ask(pool, "你好");
            expect(outcome.text).toContain("回复(auth)");
        }, 20_000);
    }

    it("[v2] agent 自处理的登录方式：走 auth/login，完成后 agent 可用", async () => {
        const dir = tempDir();
        const { pool, login } = setup({ ACP_FAKE_AUTH_MARKER: join(dir, "auth.json") });
        const result = await login.start("agy", { method: "oauth-personal" });
        expect(result).toEqual({ status: "ok", methodId: "oauth-personal" });
        expect(existsSync(join(dir, "auth.json"))).toBe(true);
        expect((await ask(pool, "你好")).text).toContain("回复(auth)");
    });

    it("[v1] agent 自处理的登录方式：走 authenticate；按显示名也能选中", async () => {
        const dir = tempDir();
        const { login } = setup({ ACP_FAKE_AUTH_MARKER: join(dir, "auth.json") }, "v1");
        // 按显示名（不分大小写）而不是 id
        const ok = await login.start("agy", { method: "Gemini API key" });
        expect(ok).toEqual({ status: "ok", methodId: "gemini-api-key" });
        expect(existsSync(join(dir, "auth.json"))).toBe(true);
    });

    it("logout：v2 登出成功（标记文件被 agent 删除）；v1 协议给出指引文本而不是抛错", async () => {
        // v2：先登录再登出——agent 的 auth/logout 删除标记文件
        const dirV2 = tempDir();
        const loginV2 = setup({ ACP_FAKE_AUTH_MARKER: join(dirV2, "auth.json") }, "v2").login;
        await loginV2.start("agy", { method: "Gemini API key" });
        expect(existsSync(join(dirV2, "auth.json"))).toBe(true);
        expect(await loginV2.logout("agy")).toContain("已登出");
        expect(existsSync(join(dirV2, "auth.json"))).toBe(false);
        // v1：协议没有登出方法——返回指引文本，不抛错（错误已在包装层转成消息）
        const dirV1 = tempDir();
        const loginV1 = setup({ ACP_FAKE_AUTH_MARKER: join(dirV1, "auth.json") }, "v1").login;
        expect(await loginV1.logout("agy")).toMatch(/ACP v1/);
    });

    it("不认识的方式 id：直接失败并列出 agent 报告的全部方式，不起任何登录进程", async () => {
        const { login } = setup({ ACP_FAKE_AUTH_MARKER: join(tempDir(), "auth.json") });
        const result = await login.start("agy", { method: "no-such-method" });
        expect(result.status).toBe("failed");
        expect(result.status === "failed" && result.message).toContain("terminal-login");
        expect(result.status === "failed" && result.message).toContain("oauth-personal");
        expect(login.pendingLogins()).toEqual([]);
    });

    it("等码超时：登录进程被结束，状态为 failed，pending 清空", async () => {
        const dir = tempDir();
        const pool = new AcpSessionPool({});
        const login = new AcpLoginSessions(pool, { timeoutMs: 600 });
        pools.push(pool);
        sessions.push(login);
        pool.register("agy", spawnOptions("auth", { ACP_FAKE_AUTH_MARKER: join(dir, "auth.json") }));
        const first = await login.start("agy", {});
        expect(first.status).toBe("waiting-for-code");
        await expect(login.waitDone("agy")).resolves.toMatchObject({ status: "failed", message: expect.stringContaining("超时") });
        expect(login.pendingLogins()).toEqual([]);
    });

    it("取消：等码中的登录被 cancel，之后可重新发起", async () => {
        const { login } = setup({ ACP_FAKE_AUTH_MARKER: join(tempDir(), "auth.json") });
        await login.start("agy", {});
        expect(await login.cancel("agy")).toBe(true);
        expect(login.pendingLogins()).toEqual([]);
        expect(await login.cancel("agy")).toBe(false);
        expect((await login.start("agy", {})).status).toBe("waiting-for-code");
    });

    it("agent 连不上（命令不存在）：登录失败并带出连接错误", async () => {
        const pool = new AcpSessionPool({});
        const login = new AcpLoginSessions(pool);
        pools.push(pool);
        sessions.push(login);
        pool.register("ghost", { command: join(tempDir(), "missing") });
        const result = await login.start("ghost", {});
        expect(result).toMatchObject({ status: "failed", message: expect.stringContaining("命令不存在或没有执行权限") });
    });
});

describe("acp-agents auth（登录会话单元，无 SDK 依赖）", () => {
    it("取消：非终端型 agent 自处理登录挂起时，cancel 立即返回而不等待超时", async () => {
        const fakePool = {
            loginHandle: async () => ({ protocol: "v2" as const, authMethods: [{ type: "agent", id: "oauth-hang", name: "OAuth" }], launch: { command: "noop" } }),
            request: () => new Promise(() => {}),
        } as unknown as AcpSessionPool;
        const login = new AcpLoginSessions(fakePool, { timeoutMs: 60_000 });
        sessions.push(login);
        const pending = login.start("hang-auth", { method: "oauth-hang" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(login.pendingLogins()).toHaveLength(1);
        const started = Date.now();
        expect(await login.cancel("hang-auth")).toBe(true);
        const result = await pending;
        expect(Date.now() - started).toBeLessThan(2000);
        expect(result).toMatchObject({ status: "failed", message: expect.stringContaining("已取消") });
        expect(login.pendingLogins()).toEqual([]);
    });

    it("没有在途登录时提交代码：报错而不是挂住", async () => {
        const { login } = setup({ ACP_FAKE_AUTH_MARKER: join(tempDir(), "auth.json") });
        expect(await login.submitCode("agy", LOGIN_CODE)).toEqual({ status: "failed", message: expect.stringContaining("没有进行中的登录") });
    });

    it("M11 / M5(1)/(2)：并发 start 期间 loginViaAgent 复用同一 promise（不误返 waiting-for-code）、不残留 lastSettled、notifyStderr 仅路由给 agent 型登录", async () => {
        let resolveReq!: () => void;
        const fakePool = {
            loginHandle: async () => ({
                protocol: "v2" as const,
                authMethods: [{ type: "agent", id: "oauth-a", name: "OAuth A" }],
                launch: { command: "noop" },
            }),
            request: () =>
                new Promise<void>((resolve) => {
                    resolveReq = resolve;
                }),
        } as unknown as AcpSessionPool;
        const login = new AcpLoginSessions(fakePool, { timeoutMs: 10_000 });
        sessions.push(login);
        const agentLines: string[] = [];
        const p1 = login.start("agent-auth", { method: "oauth-a", onOutput: (line) => agentLines.push(line) });
        await new Promise((r) => setTimeout(r, 20));
        // 并发第二次 start：应拿到同一个在途 promise，而非误返 waiting-for-code（M11）
        const p2 = login.start("agent-auth", { method: "oauth-a" });
        login.notifyStderr("agent-auth", "open https://auth.example");
        expect(agentLines).toEqual(["open https://auth.example"]);
        resolveReq();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual({ status: "ok", methodId: "oauth-a" });
        expect(r2).toEqual({ status: "ok", methodId: "oauth-a" });
        // loginViaAgent 完成后不残留 lastSettled（M5(1)）
        expect(await login.waitDone("agent-auth")).toMatchObject({ status: "failed", message: expect.stringContaining("没有进行中的登录") });

        // 终端型登录不接收后台 agent 的 notifyStderr（M5(2)）
        const termLines: string[] = [];
        const fakeTermPool = {
            loginHandle: async () => ({
                protocol: "v1" as const,
                authMethods: [{ type: "terminal", id: "term-a", args: ["-e", "console.log('enter code'); setInterval(()=>{}, 1000)"] }],
                launch: { command: process.execPath },
            }),
        } as unknown as AcpSessionPool;
        const termLogin = new AcpLoginSessions(fakeTermPool, { timeoutMs: 10_000 });
        sessions.push(termLogin);
        const started = await termLogin.start("term-auth", { onOutput: (line) => termLines.push(line) });
        expect(started.status).toBe("waiting-for-code");
        termLogin.notifyStderr("term-auth", "UNRELATED_AGENT_STDERR");
        expect(termLines).not.toContain("UNRELATED_AGENT_STDERR");
        await termLogin.cancel("term-auth");
    });

    it("M5(3)/(5)/(6)：runFallback 透传 cwd/env、method.env 过滤危险加载器变量、spawnImpl 同步抛错不崩", async () => {
        // 1. method.env 过滤危险加载器/运行时覆盖变量，保留正常 OAuth/API 变量（M5(6)）
        const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
        const fakeSpawnCapture = ((_cmd: string, _args: readonly string[], opts?: { env?: NodeJS.ProcessEnv; cwd?: string }) => {
            seenEnvs.push(opts?.env);
            throw new Error("STOP_AFTER_CAPTURE");
        }) as unknown as typeof import("node:child_process").spawn;
        const fakePool = {
            loginHandle: async () => ({
                protocol: "v2" as const,
                authMethods: [
                    {
                        type: "terminal",
                        id: "term-env",
                        env: {
                            NODE_OPTIONS: "--require /evil.js",
                            LD_PRELOAD: "/evil.so",
                            PATH: "/evil/bin",
                            ComSpec: "evil.exe",
                            OAUTH_CLIENT_ID: "good-client-id",
                        },
                    },
                ],
                launch: { command: "my-agent", cwd: tempDir(), env: { LAUNCH_FLAG: "yes" } },
            }),
            launchOptions: () => ({ command: "my-agent", cwd: tempDir(), env: { FALLBACK_ENV: "from-launch" } }),
        } as unknown as AcpSessionPool;
        const login = new AcpLoginSessions(fakePool, { spawnImpl: fakeSpawnCapture, platform: "linux" });
        sessions.push(login);
        // spawnImpl 同步抛错也优雅返回 failed，不抛出未捕获异常（M5(5)）
        const res = await login.start("env-check", {});
        expect(res).toMatchObject({ status: "failed", message: expect.stringContaining("STOP_AFTER_CAPTURE") });
        expect(seenEnvs).toHaveLength(1);
        expect(seenEnvs[0]?.OAUTH_CLIENT_ID).toBe("good-client-id");
        expect(seenEnvs[0]?.LAUNCH_FLAG).toBe("yes");
        expect(seenEnvs[0]?.NODE_OPTIONS).not.toBe("--require /evil.js");
        expect(seenEnvs[0]?.LD_PRELOAD).not.toBe("/evil.so");
        expect(seenEnvs[0]?.PATH).not.toBe("/evil/bin");
        expect(seenEnvs[0]?.ComSpec).not.toBe("evil.exe");

        // 2. runFallback 透传已登记 agent 的 cwd 与 env（M5(3)）
        const fallbackCwd = tempDir();
        let capturedFallbackOpts: { cwd?: string; env?: NodeJS.ProcessEnv } | undefined;
        const fallbackSpawn = ((_cmd: string, _args: readonly string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
            capturedFallbackOpts = opts;
            throw new Error("FALLBACK_CAPTURED");
        }) as unknown as typeof import("node:child_process").spawn;
        const noMethodPool = {
            loginHandle: async () => ({
                protocol: "v1" as const,
                authMethods: [],
                launch: { command: "my-agent", cwd: fallbackCwd, env: { FALLBACK_ENV: "kept" } },
            }),
        } as unknown as AcpSessionPool;
        const fbLogin = new AcpLoginSessions(noMethodPool, { spawnImpl: fallbackSpawn, platform: "linux" });
        sessions.push(fbLogin);
        const fbRes = await fbLogin.start("fb-agent", { fallbackCommand: "my-agent --login" });
        expect(fbRes).toMatchObject({ status: "failed", message: expect.stringContaining("FALLBACK_CAPTURED") });
        expect(capturedFallbackOpts?.cwd).toBe(fallbackCwd);
        expect(capturedFallbackOpts?.env?.FALLBACK_ENV).toBe("kept");
    });

    it("I-2：终端登录、agent 自处理登录、预设退路登录成功时均调用 pool.resetBreaker(alias)，失败时不调用", async () => {
        // 1. 终端型登录退出码 0 → resetBreaker("term-ok")
        const termReset = vi.fn();
        const termPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [{ type: "terminal", id: "t-ok", args: ["-e", "console.log('done'); process.exit(0)"] }],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
            resetBreaker: termReset,
        };
        const termLogin = new AcpLoginSessions(termPool, { timeoutMs: 5000 });
        sessions.push(termLogin);
        expect(await termLogin.start("term-ok", {})).toEqual({ status: "ok", methodId: "t-ok" });
        expect(termReset).toHaveBeenCalledTimes(1);
        expect(termReset).toHaveBeenCalledWith("term-ok");

        // 2. agent 自处理登录成功 → resetBreaker("agent-ok")；失败不调用
        const agentReset = vi.fn();
        let shouldFail = true;
        const agentPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v2",
                authMethods: [{ type: "agent", id: "oauth-x" }],
                launch: { command: process.execPath },
            }),
            request: async () => {
                if (shouldFail) throw new Error("denied");
                return undefined;
            },
            logout: async () => undefined,
            resetBreaker: agentReset,
        };
        const agentLogin = new AcpLoginSessions(agentPool, { timeoutMs: 5000 });
        sessions.push(agentLogin);
        expect((await agentLogin.start("agent-ok", { method: "oauth-x" })).status).toBe("failed");
        expect(agentReset).not.toHaveBeenCalled();
        shouldFail = false;
        expect(await agentLogin.start("agent-ok", { method: "oauth-x" })).toEqual({ status: "ok", methodId: "oauth-x" });
        expect(agentReset).toHaveBeenCalledTimes(1);
        expect(agentReset).toHaveBeenCalledWith("agent-ok");

        // 3. 预设 fallbackCommand 登录成功 → resetBreaker("fb-ok")
        const fbReset = vi.fn();
        const fbPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
            resetBreaker: fbReset,
        };
        const fbLogin = new AcpLoginSessions(fbPool, { timeoutMs: 5000 });
        sessions.push(fbLogin);
        expect(await fbLogin.start("fb-ok", { fallbackCommand: `"${process.execPath}" -e "process.exit(0)"` })).toEqual({
            status: "ok",
            methodId: "preset",
        });
        expect(fbReset).toHaveBeenCalledTimes(1);
        expect(fbReset).toHaveBeenCalledWith("fb-ok");
    });

    it("M32：submitCode 剥离首尾 \\r\\n 并拒绝内嵌换行符（防多行注入，且不写入 stdin）", async () => {
        const readCodeScript = [
            "const rl = require('node:readline').createInterface({ input: process.stdin });",
            "console.log('PROMPT_CODE');",
            "rl.on('line', (line) => { if (line === 'clean-123') process.exit(0); process.exit(2); });",
        ].join(" ");
        const resetBreaker = vi.fn();
        const pool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [{ type: "terminal", id: "term-code", args: ["-e", readCodeScript] }],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
            resetBreaker,
        };
        const login = new AcpLoginSessions(pool, { timeoutMs: 5000 });
        sessions.push(login);
        expect((await login.start("code-test", {})).status).toBe("waiting-for-code");

        // 内嵌 \n 或 \r 直接拒绝，不写入 stdin，也不破坏在途登录
        expect(await login.submitCode("code-test", "clean-123\ninjected")).toMatchObject({
            status: "failed",
            message: expect.stringContaining("换行"),
        });
        expect(await login.submitCode("code-test", "clean-123\rinjected")).toMatchObject({
            status: "failed",
            message: expect.stringContaining("换行"),
        });
        expect(login.pendingLogins()).toHaveLength(1);

        // 首尾 \r\n 被剥离，单行码正常送入并登录成功
        expect(await login.submitCode("code-test", "\r\nclean-123\r\n")).toEqual({ status: "ok", methodId: "term-code" });
        expect(resetBreaker).toHaveBeenCalledWith("code-test");
    });

    it("I-9：终端登录超时 / 取消后真实子进程确实已死（ESRCH），且孙进程占住 stdio 不阻塞已退出登录", async () => {
        // 1. 取消场景：真实子进程打印 PID 后挂起，cancel() 返回后 PID 已死
        let cancelPid = 0;
        const hangPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [{ type: "terminal", id: "term-hang", args: ["-e", "console.log('PID:' + process.pid); setInterval(() => {}, 1000)"] }],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
        };
        const cancelLogin = new AcpLoginSessions(hangPool, { timeoutMs: 10_000 });
        sessions.push(cancelLogin);
        await cancelLogin.start("hang-cancel", {
            onOutput: (line) => {
                if (line.startsWith("PID:")) cancelPid = Number(line.slice(4));
            },
        });
        expect(cancelPid).toBeGreaterThan(0);
        expect(await cancelLogin.cancel("hang-cancel")).toBe(true);
        expectPidDead(cancelPid);

        // 2. 超时场景：超时落定后 PID 已死
        let timeoutPid = 0;
        const timeoutLogin = new AcpLoginSessions(hangPool, { timeoutMs: 450 });
        sessions.push(timeoutLogin);
        await timeoutLogin.start("hang-timeout", {
            onOutput: (line) => {
                if (line.startsWith("PID:")) timeoutPid = Number(line.slice(4));
            },
        });
        expect(timeoutPid).toBeGreaterThan(0);
        await expect(timeoutLogin.waitDone("hang-timeout")).resolves.toMatchObject({
            status: "failed",
            message: expect.stringContaining("超时"),
        });
        expectPidDead(timeoutPid);

        // 3. 孙进程继承 stdio 管道但不退出时，父登录进程 exit(0) 应在短排空宽限后立刻返回 ok，不等满 timeoutMs
        const spawnGrandchildScript = [
            "const { spawn } = require('node:child_process');",
            "const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit', detached: true });",
            "gc.unref();",
            "process.exit(0);",
        ].join(" ");
        const gcPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [{ type: "terminal", id: "term-gc", args: ["-e", spawnGrandchildScript] }],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
        };
        const gcLogin = new AcpLoginSessions(gcPool, { timeoutMs: 10_000 });
        sessions.push(gcLogin);
        const started = Date.now();
        expect(await gcLogin.start("gc-ok", {})).toEqual({ status: "ok", methodId: "term-gc" });
        expect(Date.now() - started).toBeLessThan(2500);
    }, 15_000);

    it("P-20(扩) killAllSync：同步 SIGKILL 杀掉在途登录子进程并清空 pending；Windows 下调用 spawnSync(taskkill)", async () => {
        // 1. 真实子进程同步强杀（POSIX SIGKILL）
        let targetPid = 0;
        const hangPool: AcpLoginPool = {
            loginHandle: async () => ({
                protocol: "v1",
                authMethods: [{ type: "terminal", id: "term-hang", args: ["-e", "console.log('PID:' + process.pid); setInterval(() => {}, 1000)"] }],
                launch: { command: process.execPath },
            }),
            request: async () => undefined,
            logout: async () => undefined,
        };
        const syncLogin = new AcpLoginSessions(hangPool, { timeoutMs: 10_000 });
        sessions.push(syncLogin);
        await syncLogin.start("sync-kill", {
            onOutput: (line) => {
                if (line.startsWith("PID:")) targetPid = Number(line.slice(4));
            },
        });
        expect(targetPid).toBeGreaterThan(0);
        expect(syncLogin.pendingLogins()).toHaveLength(1);

        syncLogin.killAllSync();
        expect(syncLogin.pendingLogins()).toEqual([]);
        await vi.waitFor(() => {
            expectPidDead(targetPid);
        }, { timeout: 2_000 });

        // 2. Windows 平台分支：验证同步调 spawnSync("taskkill", ["/PID", ..., "/T", "/F"])
        const { EventEmitter } = await import("node:events");
        const { PassThrough } = await import("node:stream");
        const fakeWinChild = Object.assign(new EventEmitter(), {
            pid: 43210,
            exitCode: null,
            signalCode: null,
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            stdin: new PassThrough(),
            kill: vi.fn(() => true),
        });
        const spawnSyncMock = vi.fn(() => ({ status: 0 }) as any);
        const winLogin = new AcpLoginSessions(
            {
                loginHandle: async () => ({
                    protocol: "v1",
                    authMethods: [{ type: "terminal", id: "term-win", args: [] }],
                    launch: { command: process.execPath },
                }),
                request: async () => undefined,
                logout: async () => undefined,
            },
            {
                timeoutMs: 10_000,
                platform: "win32",
                spawnImpl: (() => {
                    setTimeout(() => fakeWinChild.stdout.write("please login\n"), 5);
                    return fakeWinChild as any;
                }) as any,
                spawnSyncImpl: spawnSyncMock as any,
            },
        );
        sessions.push(winLogin);
        const started = await winLogin.start("win-kill", {});
        expect(started.status).toBe("waiting-for-code");
        winLogin.killAllSync();
        expect(spawnSyncMock).toHaveBeenCalledWith(
            resolveWinSystemExe("System32\\taskkill.exe", "taskkill"),
            ["/PID", "43210", "/T", "/F"],
            expect.objectContaining({ stdio: "ignore", windowsHide: true }),
        );
        expect(fakeWinChild.kill).not.toHaveBeenCalled();

        // 3. 回归：Windows spawnSync 返回非零 status / { error } 时回退 fakeWinChild.kill("SIGKILL")
        for (const badRes of [{ status: 1 }, { error: new Error("ENOENT"), status: null }]) {
            const fakeFailChild = Object.assign(new EventEmitter(), {
                pid: 54321,
                exitCode: null,
                signalCode: null,
                stdout: new PassThrough(),
                stderr: new PassThrough(),
                stdin: new PassThrough(),
                kill: vi.fn(() => true),
            });
            const failSpawnSync = vi.fn(() => badRes as any);
            const failWinLogin = new AcpLoginSessions(
                {
                    loginHandle: async () => ({
                        protocol: "v1",
                        authMethods: [{ type: "terminal", id: "term-win-fail", args: [] }],
                        launch: { command: process.execPath },
                    }),
                    request: async () => undefined,
                    logout: async () => undefined,
                },
                {
                    timeoutMs: 10_000,
                    platform: "win32",
                    spawnImpl: (() => {
                        setTimeout(() => fakeFailChild.stdout.write("please login\n"), 5);
                        return fakeFailChild as any;
                    }) as any,
                    spawnSyncImpl: failSpawnSync as any,
                },
            );
            sessions.push(failWinLogin);
            const s = await failWinLogin.start("win-kill-fallback", {});
            expect(s.status).toBe("waiting-for-code");
            failWinLogin.killAllSync();
            expect(failSpawnSync).toHaveBeenCalledTimes(1);
            expect(fakeFailChild.kill).toHaveBeenCalledWith("SIGKILL");
        }

        // 4. 回归：Windows 裸命令 "agy" 经 ACP_EXTRA_WIN_LOCAL_DIRS 定位 %LOCALAPPDATA%\agy\bin\agy.exe，不报 ENOENT
        const fakeLocalAppData = mkdtempSync(join(tmpdir(), "acp-auth-agy-"));
        const prevLocalAppData = process.env.LOCALAPPDATA;
        try {
            const agyBin = join(fakeLocalAppData, "agy", "bin");
            mkdirSync(agyBin, { recursive: true });
            const agyExe = join(agyBin, "agy.exe");
            writeFileSync(agyExe, "");
            process.env.LOCALAPPDATA = fakeLocalAppData;

            const spawnedCommands: string[] = [];
            const agyLogin = new AcpLoginSessions(
                {
                    loginHandle: async () => ({
                        protocol: "v1",
                        authMethods: [{ type: "terminal", id: "term-agy", args: ["--login"] }],
                        launch: { command: "agy", args: ["acp"], env: { PATH: "", PATHEXT: ".exe;.cmd" } },
                    }),
                    request: async () => undefined,
                    logout: async () => undefined,
                },
                {
                    timeoutMs: 10_000,
                    platform: "win32",
                    spawnImpl: ((cmd: string) => {
                        spawnedCommands.push(cmd);
                        const c = Object.assign(new EventEmitter(), {
                            pid: 60001,
                            exitCode: 0,
                            signalCode: null,
                            stdout: new PassThrough(),
                            stderr: new PassThrough(),
                            stdin: new PassThrough(),
                            kill: vi.fn(() => true),
                        });
                        setTimeout(() => {
                            c.emit("exit", 0);
                            c.emit("close", 0);
                        }, 5);
                        return c as any;
                    }) as any,
                },
            );
            sessions.push(agyLogin);
            const agyRes = await agyLogin.start("agy", {});
            expect(agyRes).toEqual({ status: "ok", methodId: "term-agy" });
            expect(spawnedCommands).toEqual([agyExe]);
        } finally {
            if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
            else process.env.LOCALAPPDATA = prevLocalAppData;
            rmSync(fakeLocalAppData, { recursive: true, force: true });
        }
    }, 10_000);
});
