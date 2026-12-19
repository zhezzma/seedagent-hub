/**
 * connectAcpAgent 的连接层行为（真实子进程 + 官方 SDK，不经过 session-pool）：
 * 握手超时并回收子进程、stdout 混入非 JSON 行时过滤、agent 崩溃时请求干净失败、
 * 启动失败分类、agent 信息与登录方式采集、client 能力声明透传、帧级调试钩子。
 *
 * 隔离纪律：afterEach 关闭全部连接并等子进程退出。
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
    AcpLoadError,
    MAX_FRAME_BUFFER_BYTES,
    connectAcpAgent,
    isAuthRequiredError,
    killChildProcessSync,
    resolveWinBatchSpawn,
    type AcpConnection,
} from "@/extensions/acp-agents/acp-client.js";
import { ACP_EXTRA_WIN_LOCAL_DIRS } from "@/extensions/acp-agents/presets.js";
import { resolveWinSystemExe } from "@/shared/win-process.js";
import { setAcpContext } from "@/extensions/acp-agents/ctx.js";

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
setAcpContext({
    log: logger,
    paths: { logsDir: tmpdir(), vendorDir: (s = "") => join(tmpdir(), s) },
    config: { get: () => ({}), host: () => ({}) },
} as any);
import {
    setAcpSdkForTests,
    type AcpClientApp,
    type AcpClientConnection,
    type AcpSdk,
    type AcpSessionStarter,
} from "@/extensions/acp-agents/acp-sdk-runtime.js";
import type { AcpFrameDir } from "@/extensions/acp-agents/debug-log.js";

const here = dirname(fileURLToPath(import.meta.url));
const agentScript = join(here, "fake-acp-agent.mjs");
const spawnOptions = (mode: string, env?: Record<string, string>) => ({
    command: process.execPath,
    args: [agentScript, mode],
    ...(env ? { env } : {}),
});
const tempDirs: string[] = [];
const tempDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "acp-client-"));
    tempDirs.push(dir);
    return dir;
};
/** 记录的帧：send/recv 是解析成功的 JSON-RPC 帧，noise 是 stdout 里混入的非 JSON 行。 */
type Seen = { dir: AcpFrameDir; frame?: any; text?: string };

const connections: AcpConnection[] = [];
afterEach(async () => {
    setAcpSdkForTests(undefined);
    await Promise.all(connections.splice(0).map((connection) => connection.close()));
    while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const track = (connection: AcpConnection) => {
    connections.push(connection);
    return connection;
};

/** 不经 session-pool 发一轮 prompt 并把 agent 文本拼起来（stats 提示词的应答是一段 JSON）。 */
async function askJson(connection: AcpConnection, prompt: string) {
    const session = await connection.context.buildSession(here).start();
    try {
        const text = await readText(session, prompt);
        return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    } finally {
        session.dispose();
    }
}
async function readText(session: Awaited<ReturnType<AcpSessionStarter["start"]>>, prompt: string) {
    await session.prompt(prompt);
    let text = "";
    for (;;) {
        const message = await session.nextUpdate();
        if (message.kind === "stop") break;
        const update = message.update;
        if (update.sessionUpdate === "agent_message" && Array.isArray(update.content)) {
            text = (update.content as { text?: string }[]).map((block) => block.text ?? "").join("");
        } else if (update.sessionUpdate === "agent_message_chunk" && (update.content as { type?: string; text?: string } | undefined)?.type === "text") {
            text += (update.content as { text?: string }).text ?? "";
        }
    }
    return text;
}

describe("acp-agents connectAcpAgent（连接层）", () => {
    it("握手超时：agent 起来了但不应答 initialize → AcpLoadError(timeout)，子进程被回收", async () => {
        const started = Date.now();
        const error: AcpLoadError = await connectAcpAgent({ ...spawnOptions("hang-init"), handshakeTimeoutMs: 500 }).catch((e) => e);
        expect(error).toBeInstanceOf(AcpLoadError);
        expect(error.kind).toBe("timeout");
        expect(error.message).toMatch(/握手超时/);
        expect(error.message).toMatch(/500ms/);
        expect(Date.now() - started).toBeLessThan(8000);
        const exited = await error.exited;
        if (process.platform === "win32") expect(exited.code !== null || exited.signal !== null).toBe(true);
        else expect(exited).toMatchObject({ signal: expect.any(String) });
    });

    it("stdout 混入非 JSON 行：过滤掉噪声，协议照常；帧钩子能区分 send / recv / noise", async () => {
        const seen: Seen[] = [];
        const connection = track(await connectAcpAgent({ ...spawnOptions("noisy"), onFrame: (dir, payload) => seen.push({ dir, ...(dir === "noise" ? { text: payload as string } : { frame: payload }) }) }));
        expect(connection.protocol).toBe("v2");
        expect(connection.agentInfo).toEqual({ name: "fake-agent", version: "0.0.0" });
        const stats = await askJson(connection, "__stats__");
        expect(stats.pid).toBeGreaterThan(0);
        const noise = seen.filter((item) => item.dir === "noise").map((item) => item.text);
        // 第三行噪声（回合中的进度提示）只在普通 prompt 里打；stats 提示词不走那段
        expect(noise).toEqual(["Antigravity CLI 1.5.20", "(c) 2026 Google — loading..."]);
        expect(seen.filter((item) => item.dir === "send").map((item) => item.frame.method)).toEqual(["initialize", "session/new", "session/prompt"]);
        expect(seen.some((item) => item.dir === "recv" && item.frame.result?.protocolVersion === 2)).toBe(true);
        expect(seen.some((item) => item.dir === "recv" && item.frame.method === "session/update")).toBe(true);
    });

    it("agent 在 prompt 中途崩溃：请求干净地失败（不炸进程），连接层报告退出码", async () => {
        const connection = track(await connectAcpAgent(spawnOptions("die-on-prompt")));
        const session = await connection.context.buildSession(here).start();
        const error: Error = await session.prompt("跑一下").catch((e) => e);
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toMatch(/closed|关闭/i);
        session.dispose();
        await expect(connection.exited).resolves.toMatchObject({ code: 3, signal: null });
    });

    it("秒退的 agent：AcpLoadError(exited) 带退出码与 stderr 尾部", async () => {
        const error: AcpLoadError = await connectAcpAgent({
            command: process.execPath,
            args: ["-e", "process.stderr.write('config broken\\nline two\\n'); process.exit(7)"],
        }).catch((e) => e);
        expect(error).toBeInstanceOf(AcpLoadError);
        expect(error.kind).toBe("exited");
        expect(error.exitCode).toBe(7);
        expect(error.message).toContain("config broken");
        expect(error.message).toContain("line two");
    });

    it("命令不存在：AcpLoadError(other)，信息指向可执行文件而不是「握手失败」", async () => {
        const missing = join(tempDir(), "no-such-agent");
        const error: AcpLoadError = await connectAcpAgent({ command: missing }).catch((e) => e);
        expect(error).toBeInstanceOf(AcpLoadError);
        expect(error.kind).toBe("other");
        expect(error.message).toContain(missing);
    });

    it("需登录的 agent：initialize 照常，authMethods 被采集；prompt 的 -32000 判为 auth-required", async () => {
        const env = { ACP_FAKE_AUTH_MARKER: join(tempDir(), "auth.json") };
        const connection = track(await connectAcpAgent(spawnOptions("auth", env)));
        // 归一化：两版的字段名差异（v1 id / v2 methodId、v1 agent 型无 type）抹平成 {type, id, name, …}
        expect(connection.authMethods).toEqual([
            { type: "terminal", id: "terminal-login", name: "Log in from the terminal", args: ["login"], env: {} },
            { type: "agent", id: "oauth-personal", name: "Log in with Google" },
            { type: "agent", id: "gemini-api-key", name: "Gemini API key" },
        ]);
        const session = await connection.context.buildSession(here).start();
        const error: Error & { code?: number } = await session.prompt("你好").catch((e) => e);
        session.dispose();
        expect(error.code).toBe(-32000);
        expect(isAuthRequiredError(error)).toBe(true);
        expect(isAuthRequiredError(new Error("x"))).toBe(false);
    });

    it("不声明 auth.terminal（capabilities.authTerminal: false）：agent 就不报终端型登录方式", async () => {
        const env = { ACP_FAKE_AUTH_MARKER: join(tempDir(), "auth.json") };
        const connection = track(await connectAcpAgent({ ...spawnOptions("auth", env), capabilities: { authTerminal: false } }));
        expect(connection.authMethods.map((method) => method.id)).toEqual(["oauth-personal", "gemini-api-key"]);
    });

    it("v1 能力声明：capabilities.fs / terminal 透传到 initialize 的 clientCapabilities", async () => {
        const on = track(await connectAcpAgent({ ...spawnOptions("options", { ACP_FAKE_PROTOCOLS: "v1" }), protocol: "v1", capabilities: { fs: true, terminal: true } }));
        // agent 侧的 schema 会给能力补默认值（如 auth.terminal: false），所以只断言我们声明的那几项
        expect((await askJson(on, "__stats__")).clientCapabilities).toMatchObject({ fs: { readTextFile: true, writeTextFile: true }, terminal: true, auth: { terminal: true } });
        const off = track(await connectAcpAgent({ ...spawnOptions("options", { ACP_FAKE_PROTOCOLS: "v1" }), protocol: "v1" }));
        expect((await askJson(off, "__stats__")).clientCapabilities).toMatchObject({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    });

    it("输入能力采集：两版声明都归一成 promptCapabilities；未声明 = 不支持", async () => {
        // auto（协商 v2）：capabilities.session.prompt.image 存在即支持
        const v2 = track(await connectAcpAgent(spawnOptions("echo")));
        expect(v2.protocol).toBe("v2");
        expect(v2.promptCapabilities).toEqual({ image: true, audio: false });
        // v1：agentCapabilities.promptCapabilities.image 布尔
        const v1 = track(await connectAcpAgent({ ...spawnOptions("echo", { ACP_FAKE_PROTOCOLS: "v1" }), protocol: "v1" }));
        expect(v1.protocol).toBe("v1");
        expect(v1.promptCapabilities).toEqual({ image: true, audio: false });
        // 不声明（ACP_FAKE_NO_IMAGE=1）→ 不支持（池子据此过滤图片）
        const none = track(await connectAcpAgent(spawnOptions("echo", { ACP_FAKE_NO_IMAGE: "1" })));
        expect(none.promptCapabilities).toEqual({ image: false, audio: false });
    });

    it("v1 声明面：notices / compaction / plan / configOptions 能力照 Zed 声明（声明后 agent 才发对应更新）", async () => {
        const connection = track(await connectAcpAgent({ ...spawnOptions("echo", { ACP_FAKE_PROTOCOLS: "v1" }), protocol: "v1" }));
        const stats = await askJson(connection, "__stats__");
        expect(stats.clientCapabilities).toMatchObject({ session: { configOptions: {}, compaction: {}, notices: {} }, plan: {} });
    });

    it("session/new 的 modes / configOptions 原样可达（池子据此提供 model / mode 选项）", async () => {
        const connection = track(await connectAcpAgent({ ...spawnOptions("options", { ACP_FAKE_PROTOCOLS: "v1" }), protocol: "v1" }));
        // 经 SDK 的 SessionBuilder 建 session：v1 的 session/new 必填 mcpServers: []，裸 request 会被判 Invalid params
        const session = await connection.context.buildSession(here).start();
        session.dispose();
        const created = session.newSessionResponse;
        expect(created).toMatchObject({
            modes: { currentModeId: "code", availableModes: [{ id: "code", name: "Code" }, { id: "plan", name: "Plan" }] },
            configOptions: [{ id: "model", category: "model", currentValue: "agy-default", options: [{ value: "agy-default", name: "Default" }, { value: "gemini-4", name: "Gemini 4" }] }],
        });
    });

    it("协商模式（省略 protocol）对接 v1-only agent：v2 试探失败后自动回退 v1 并正常交互", async () => {
        const connection = track(await connectAcpAgent(spawnOptions("echo", { ACP_FAKE_PROTOCOLS: "v1" })));
        expect(connection.protocol).toBe("v1");
        const stats = await askJson(connection, "__stats__");
        expect(stats.pid).toBeGreaterThan(0);
    });
});

describe("acp-agents connectAcpAgent（单元层，无 SDK 依赖：H5 / H10 / M3 / L5）", () => {
    const idleChild = () => ({
        command: process.execPath,
        args: ["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 10000)"],
    });

    it("H5：sdk.client / extendV1App 同步抛错时回收已 spawn 子进程而不泄漏", async () => {
        setAcpSdkForTests({
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                throw new Error("sdk client boom");
            },
        });
        await expect(connectAcpAgent({ ...idleChild(), protocol: "v1" })).rejects.toThrow("sdk client boom");
    });

    it("H10：signal 中止在途握手并关闭连接，且阻止 v2→v1 回退拉起第二个子进程", async () => {
        let connectCalls = 0;
        let closedCount = 0;
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        connectCalls += 1;
                        return {
                            agent: {
                                request: () => new Promise(() => {}),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {
                                closedCount += 1;
                            },
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);
        const controller = new AbortController();
        const started = Date.now();
        const pending = connectAcpAgent({ ...idleChild(), handshakeTimeoutMs: 30_000, signal: controller.signal }).catch((e) => e);
        await new Promise((r) => setTimeout(r, 40));
        controller.abort();
        const err = await pending;
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(Date.now() - started).toBeLessThan(3000);
        expect(connectCalls).toBe(1);
        expect(closedCount).toBe(1);
    });

    it("M3：握手返回结构化 JSON-RPC 错误（如 -32602）且进程随 stdin EOF 正常退出（code=0）时，不被吞成 earlyExit", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => {
                                    throw Object.assign(new Error("Invalid initialize params"), { code: -32602 });
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);
        const err: AcpLoadError = await connectAcpAgent({ ...idleChild(), protocol: "v2" }).catch((e) => e);
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(err.kind).toBe("other");
        expect(err.message).toContain("Invalid initialize params");
        expect(err.message).not.toContain("启动后即退出");
    });

    it("L5：显式 protocol:'v1' 收到 ZodError 时归类为 other 而非 unsupported", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => {
                                    const err = new Error("bad v1 schema");
                                    err.name = "ZodError";
                                    Object.assign(err, { issues: [{ message: "missing field" }] });
                                    throw err;
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);
        const err: AcpLoadError = await connectAcpAgent({ ...idleChild(), protocol: "v1" }).catch((e) => e);
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(err.kind).toBe("other");
    });

    it("Minor 5：握手超时错误信息带 acp_login 自救提示", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: () => new Promise(() => {}),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);
        const err: AcpLoadError = await connectAcpAgent({ ...idleChild(), protocol: "v2", handshakeTimeoutMs: 120 }).catch((e) => e);
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(err.kind).toBe("timeout");
        expect(err.message).toMatch(/握手超时/);
        expect(err.message).toContain("acp_login");
    });

    it("Minor 43：显式 protocol:'v1' 收到 ZodError 且子进程随即退出（code=0）时，不被 earlyExit 掩盖成 exited", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => {
                                    // 等子进程立即退出后再抛出 ZodError，验证 earlyExit 不会吞掉协议校验错误
                                    await new Promise((r) => setTimeout(r, 40));
                                    const err = new Error("bad v1 schema");
                                    err.name = "ZodError";
                                    Object.assign(err, { issues: [{ message: "missing field" }] });
                                    throw err;
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);
        const err: AcpLoadError = await connectAcpAgent({
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            protocol: "v1",
        }).catch((e) => e);
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(err.kind).toBe("other");
        expect(err.message).toContain("bad v1 schema");
        expect(err.message).not.toContain("启动后即退出");
    });

    it("Minor 45：协商模式（省略 protocol）对接 v1-only agent 自动回退 v1（ZodError / -32022 supported:[1]）；不支持 v1 时不回退", async () => {
        // 1. v2 应答触发 ZodError → 自动回退 v1 并调用 extendV1App
        let seenVersions: number[] = [];
        let v1Extended = 0;
        let mode: "zod" | "reject-v2" | "reject-all" = "zod";
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async (method: string, params?: unknown) => {
                                    if (method === "initialize") {
                                        const pv = (params as { protocolVersion?: number } | undefined)?.protocolVersion ?? 0;
                                        seenVersions.push(pv);
                                        if (pv === 2) {
                                            if (mode === "zod") {
                                                const err = new Error("v1 response shape");
                                                err.name = "ZodError";
                                                Object.assign(err, { issues: [{ message: "missing info" }] });
                                                throw err;
                                            }
                                            if (mode === "reject-v2") {
                                                throw Object.assign(new Error("Unsupported protocol version"), { code: -32022, data: { supported: [1] } });
                                            }
                                            throw Object.assign(new Error("Unsupported protocol version"), { code: -32022, data: { supported: [3] } });
                                        }
                                        return {
                                            protocolVersion: 1,
                                            agentInfo: { name: "v1-only-stub", version: "1.0.0" },
                                            agentCapabilities: { promptCapabilities: { image: true } },
                                        };
                                    }
                                    return {};
                                },
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const conn1 = track(await connectAcpAgent({ ...idleChild(), extendV1App: () => { v1Extended += 1; } }));
        expect(conn1.protocol).toBe("v1");
        expect(conn1.agentInfo).toEqual({ name: "v1-only-stub", version: "1.0.0" });
        expect(conn1.promptCapabilities).toEqual({ image: true, audio: false });
        expect(seenVersions).toEqual([2, 1]);
        expect(v1Extended).toBe(1);

        // 2. -32022 + data.supported:[1] → 自动回退 v1
        mode = "reject-v2";
        seenVersions = [];
        v1Extended = 0;
        const conn2 = track(await connectAcpAgent({ ...idleChild(), extendV1App: () => { v1Extended += 1; } }));
        expect(conn2.protocol).toBe("v1");
        expect(seenVersions).toEqual([2, 1]);
        expect(v1Extended).toBe(1);

        // 3. -32022 + data.supported:[3] → 不支持 v1，不回退（只试探一次）
        mode = "reject-all";
        seenVersions = [];
        const err: AcpLoadError = await connectAcpAgent({ ...idleChild() }).catch((e) => e);
        expect(err).toBeInstanceOf(AcpLoadError);
        expect(err.kind).toBe("unsupported");
        expect(seenVersions).toEqual([2]);
    });

    it("I-10：子进程 exit 但孙进程占住 stdout/stderr 导致 close 迟迟不触发时，经短宽限兜底 resolve exited", async () => {
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => ({
                writable: output as unknown as WritableStream<unknown>,
                readable: input as unknown as ReadableStream<unknown>,
            }),
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "gc-stub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const dir = tempDir();
        const triggerFile = join(dir, "trigger");
        const gcPidFile = join(dir, "gc.pid");
        const script = [
            "const { spawn } = require('node:child_process');",
            "const { existsSync, writeFileSync } = require('node:fs');",
            "const t = setInterval(() => {",
            "  if (!existsSync(process.env.ACP_TRIGGER_FILE)) return;",
            "  clearInterval(t);",
            "  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: ['ignore', 1, 2] });",
            "  writeFileSync(process.env.ACP_GC_PID_FILE, String(g.pid));",
            "  g.unref();",
            "  process.exit(0);",
            "}, 20);",
        ].join(" ");

        const conn = track(
            await connectAcpAgent({
                command: process.execPath,
                args: ["-e", script],
                env: { ACP_TRIGGER_FILE: triggerFile, ACP_GC_PID_FILE: gcPidFile },
                protocol: "v2",
            }),
        );
        try {
            const started = Date.now();
            writeFileSync(triggerFile, "go");
            const exit = await conn.exited;
            const elapsed = Date.now() - started;
            expect(exit).toEqual({ code: 0, signal: null });
            // 孙进程会睡 10 秒，必须在短宽限（1500ms）内落定，绝不能等 10 秒
            expect(elapsed).toBeLessThan(5000);
        } finally {
            if (existsSync(gcPidFile)) {
                const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
                if (Number.isFinite(gcPid) && gcPid > 0) {
                    try {
                        process.kill(gcPid);
                    } catch {
                        /* 孙进程可能已退 */
                    }
                }
            }
        }
    }, 15000);

    it("域 2 #1 & #3：exit 宽限超时后结束 jsonFilter（冲出尾部无换行帧并让 SDK 读流结束），且宽限期内 close() 不误杀已退出 PID", async () => {
        let capturedInput: ReadableStream<Uint8Array> | undefined;
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => {
                capturedInput = input;
                return {
                    writable: output as unknown as WritableStream<unknown>,
                    readable: input as unknown as ReadableStream<unknown>,
                };
            },
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "grace-stub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const dir = tempDir();
        const triggerFile = join(dir, "trigger");
        const gcPidFile = join(dir, "gc.pid");
        const script = [
            "const { spawn } = require('node:child_process');",
            "const { existsSync, writeFileSync } = require('node:fs');",
            "const t = setInterval(() => {",
            "  if (!existsSync(process.env.ACP_TRIGGER_FILE)) return;",
            "  clearInterval(t);",
            "  const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: ['ignore', 1, 2] });",
            "  writeFileSync(process.env.ACP_GC_PID_FILE, String(g.pid));",
            "  g.unref();",
            "  process.stdout.write('{\"jsonrpc\":\"2.0\",\"id\":99,\"result\":{\"tail\":true}}');",
            "  process.exit(0);",
            "}, 20);",
        ].join(" ");

        const conn = track(
            await connectAcpAgent({
                command: process.execPath,
                args: ["-e", script],
                env: { ACP_TRIGGER_FILE: triggerFile, ACP_GC_PID_FILE: gcPidFile },
                protocol: "v2",
            }),
        );
        const killSpy = vi.spyOn(process, "kill");
        try {
            expect(capturedInput).toBeDefined();
            const reader = capturedInput!.getReader();
            const decoder = new TextDecoder();
            const readAll = (async () => {
                let text = "";
                for (;;) {
                    const chunk = await reader.read();
                    if (chunk.done) break;
                    text += decoder.decode(chunk.value, { stream: true });
                }
                text += decoder.decode();
                return text;
            })();

            const started = Date.now();
            writeFileSync(triggerFile, "go");
            // 等子进程真实退出（进入 exit 后 1.5s 宽限期，尚未 close）
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
                if (existsSync(gcPidFile)) {
                    try {
                        process.kill(conn.pid!, 0);
                    } catch {
                        break;
                    }
                }
                await new Promise((r) => setTimeout(r, 20));
            }
            killSpy.mockClear();
            // 宽限期内调用 close()：子进程已退出，不得再对其 PID 发杀信号，同时宽限到点后结束 jsonFilter
            const [exit, streamText] = await Promise.all([conn.close(), readAll]);
            const elapsed = Date.now() - started;
            expect(exit).toEqual({ code: 0, signal: null });
            expect(elapsed).toBeLessThan(5000);
            expect(streamText).toContain('"id":99');
            expect(streamText).toContain('"tail":true');
            if (process.platform !== "win32") {
                const killedTarget = killSpy.mock.calls.some(([pid]) => pid === conn.pid || pid === -conn.pid!);
                expect(killedTarget).toBe(false);
            }
        } finally {
            killSpy.mockRestore();
            if (existsSync(gcPidFile)) {
                const gcPid = Number(readFileSync(gcPidFile, "utf8").trim());
                if (Number.isFinite(gcPid) && gcPid > 0) {
                    try {
                        process.kill(gcPid);
                    } catch {
                        /* 孙进程可能已退 */
                    }
                }
            }
        }
    }, 15000);

    it("域 2 #2：stdout 超限按 UTF-8 字节上限（16MiB）丢弃 CJK 大帧并记录警告与 noise，后续合法 JSON-RPC 帧照常放行", async () => {
        let capturedInput: ReadableStream<Uint8Array> | undefined;
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => {
                capturedInput = input;
                return {
                    writable: output as unknown as WritableStream<unknown>,
                    readable: input as unknown as ReadableStream<unknown>,
                };
            },
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "limit-stub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const seen: Seen[] = [];
        const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
        try {
            // 6,000,000 个中文字符 = 6M chars（< 16M 字符），但 UTF-8 = 18 MiB（> 16 MiB 字节上限）
            const script = [
                "const big = '中'.repeat(6000000);",
                "process.stdout.write('{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"text\":\"' + big + '\"}}\\n');",
                "process.stdout.write('{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":true}}\\n');",
            ].join(" ");
            const conn = track(
                await connectAcpAgent({
                    command: process.execPath,
                    args: ["-e", script],
                    protocol: "v2",
                    onFrame: (dir, payload) => seen.push({ dir, ...(dir === "noise" ? { text: payload as string } : { frame: payload }) }),
                }),
            );
            const reader = capturedInput!.getReader();
            const decoder = new TextDecoder();
            let forwarded = "";
            for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                forwarded += decoder.decode(chunk.value, { stream: true });
            }
            forwarded += decoder.decode();
            await conn.exited;

            // 超限 CJK 帧不得穿透到 SDK 读侧；后续 id=2 合法帧正常放行
            expect(forwarded.trim()).toBe('{"jsonrpc":"2.0","id":2,"result":{"ok":true}}');
            expect(seen.some((item) => item.dir === "noise" && item.text?.includes(`${MAX_FRAME_BUFFER_BYTES} bytes discarded`))).toBe(true);
            expect(seen.filter((item) => item.dir === "recv").map((item) => item.frame.id)).toEqual([2]);
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(`${MAX_FRAME_BUFFER_BYTES} bytes`));
        } finally {
            warnSpy.mockRestore();
        }
    }, 15000);

    it("A4-send：isFrameObserved 返回 false 时 sendTap 零开销直透（不触发 JSON.parse / onFrame），切回 true 后立即恢复且不串旧残片", async () => {
        let capturedOutput: WritableStream<Uint8Array> | undefined;
        const stubSdk: AcpSdk = {
            ndJsonStream: (output, input) => {
                capturedOutput = output;
                return {
                    writable: output as unknown as WritableStream<unknown>,
                    readable: input as unknown as ReadableStream<unknown>,
                };
            },
            client: () => {
                const app: AcpClientApp = {
                    onRequest() {
                        return app;
                    },
                    connect(): AcpClientConnection {
                        return {
                            agent: {
                                request: async () => ({ info: { name: "tap-stub", version: "1.0.0" } }),
                                notify: async () => {},
                                buildSession: () => {
                                    throw new Error("unused");
                                },
                            },
                            close: () => {},
                        };
                    },
                };
                return app;
            },
        };
        setAcpSdkForTests(stubSdk);

        const dir = tempDir();
        const receivedFile = join(dir, "stdin.log");
        const script = [
            "const fs = require('node:fs');",
            "const out = fs.createWriteStream(process.env.ACP_STDIN_LOG);",
            "process.stdin.pipe(out);",
            "process.stdin.on('end', () => out.end(() => process.exit(0)));",
        ].join(" ");

        let observed = false;
        const seen: Seen[] = [];
        const conn = track(
            await connectAcpAgent({
                command: process.execPath,
                args: ["-e", script],
                env: { ACP_STDIN_LOG: receivedFile },
                protocol: "v2",
                onFrame: (dirName, payload) => seen.push({ dir: dirName, frame: payload }),
                isFrameObserved: () => observed,
            }),
        );

        const writer = capturedOutput!.getWriter();
        const encoder = new TextEncoder();
        const parseSpy = vi.spyOn(JSON, "parse");
        try {
            // 1. observed = false：发送帧直透到子进程 stdin，但既不调 JSON.parse 也不调 onFrame
            const frame1 = '{"jsonrpc":"2.0","id":1,"method":"session/new"}\n';
            await writer.write(encoder.encode(frame1));
            expect(parseSpy).not.toHaveBeenCalled();
            expect(seen).toEqual([]);

            // 2. 热切回 observed = true：下一帧立即恢复观测
            observed = true;
            const frame2 = '{"jsonrpc":"2.0","id":2,"method":"session/prompt"}\n';
            await writer.write(encoder.encode(frame2));
            expect(parseSpy).toHaveBeenCalledTimes(1);
            expect(seen).toEqual([{ dir: "send", frame: { jsonrpc: "2.0", id: 2, method: "session/prompt" } }]);

            // 3. 半帧残留后切回 false，再切回 true 发完整新帧：旧残片已被清空，不污染新帧
            parseSpy.mockClear();
            const partialBeforeOff = '{"jsonrpc":"2.0","id":999,"method":"half';
            await writer.write(encoder.encode(partialBeforeOff));
            observed = false;
            const frameWhileOff = '"\n{"jsonrpc":"2.0","id":3,"method":"ignored"}\n';
            await writer.write(encoder.encode(frameWhileOff));
            expect(parseSpy).not.toHaveBeenCalled();
            expect(seen).toHaveLength(1);

            observed = true;
            const frame4 = '{"jsonrpc":"2.0","id":4,"method":"resumed"}\n';
            await writer.write(encoder.encode(frame4));
            expect(parseSpy).toHaveBeenCalledTimes(1);
            expect(seen.map((s) => s.frame.id)).toEqual([2, 4]);

            await writer.close();
            await conn.exited;

            // 子进程 stdin 完整收到所有透传字节（关闭观测绝不影响协议流透传）
            const rawStdin = readFileSync(receivedFile, "utf8");
            expect(rawStdin).toBe(frame1 + frame2 + partialBeforeOff + frameWhileOff + frame4);
        } finally {
            parseSpy.mockRestore();
        }
    }, 15000);

    it("回归：killChildProcessSync 在 Windows spawnSync 返回 { error } 或非零 status 时必须回退 child.kill('SIGKILL')，且守卫 pid > 0", () => {
        const expectedExe = resolveWinSystemExe("System32\\taskkill.exe", "taskkill");

        // 1. spawnSync 返回 { status: 0 } → 不触发 child.kill 兜底
        const killOk = vi.fn(() => true);
        const spawnOk = vi.fn(() => ({ status: 0 }) as any);
        killChildProcessSync(
            { pid: 12345, exitCode: null, signalCode: null, kill: killOk },
            { platform: "win32", spawnSyncImpl: spawnOk as any },
        );
        expect(spawnOk).toHaveBeenCalledWith(expectedExe, ["/PID", "12345", "/T", "/F"], expect.objectContaining({ stdio: "ignore", windowsHide: true }));
        expect(killOk).not.toHaveBeenCalled();

        // 2. spawnSync 返回 { error } → 必须回退 child.kill("SIGKILL")
        const killOnError = vi.fn(() => true);
        const spawnErr = vi.fn(() => ({ error: new Error("ENOENT"), status: null }) as any);
        killChildProcessSync(
            { pid: 12346, exitCode: null, signalCode: null, kill: killOnError },
            { platform: "win32", spawnSyncImpl: spawnErr as any },
        );
        expect(spawnErr).toHaveBeenCalledTimes(1);
        expect(killOnError).toHaveBeenCalledWith("SIGKILL");

        // 3. spawnSync 返回 { status: 1 } → 必须回退 child.kill("SIGKILL")
        const killOnStatus1 = vi.fn(() => true);
        const spawnStatus1 = vi.fn(() => ({ status: 1 }) as any);
        killChildProcessSync(
            { pid: 12347, exitCode: null, signalCode: null, kill: killOnStatus1 },
            { platform: "win32", spawnSyncImpl: spawnStatus1 as any },
        );
        expect(spawnStatus1).toHaveBeenCalledTimes(1);
        expect(killOnStatus1).toHaveBeenCalledWith("SIGKILL");

        // 4. pid <= 0 守卫：绝不调 taskkill 或 process.kill(-pid)，安全落到 child.kill("SIGKILL")
        const killBadPid = vi.fn(() => true);
        const spawnBadPid = vi.fn(() => ({ status: 0 }) as any);
        killChildProcessSync(
            { pid: 0, exitCode: null, signalCode: null, kill: killBadPid },
            { platform: "win32", spawnSyncImpl: spawnBadPid as any },
        );
        expect(spawnBadPid).not.toHaveBeenCalled();
        expect(killBadPid).toHaveBeenCalledWith("SIGKILL");

        const killNegPid = vi.fn(() => true);
        const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
        try {
            killChildProcessSync(
                { pid: -1, exitCode: null, signalCode: null, kill: killNegPid },
                { platform: "linux", detachedPosixGroup: true },
            );
            expect(processKillSpy).not.toHaveBeenCalled();
            expect(killNegPid).toHaveBeenCalledWith("SIGKILL");
        } finally {
            processKillSpy.mockRestore();
        }
    });

    it("回归：Windows 裸命令 agy 经 ACP_EXTRA_WIN_LOCAL_DIRS 命中 %LOCALAPPDATA%\\agy\\bin 不报 ENOENT", () => {
        const fakeLocalAppData = tempDir();
        const agyBin = join(fakeLocalAppData, "agy", "bin");
        mkdirSync(agyBin, { recursive: true });
        const agyExe = join(agyBin, "agy.exe");
        writeFileSync(agyExe, "");

        const prevLocalAppData = process.env.LOCALAPPDATA;
        process.env.LOCALAPPDATA = fakeLocalAppData;
        try {
            // 传入小写 .exe;.cmd 兼顾 Linux 大小写敏感文件系统与 Windows 真实行为
            const resolved = resolveWinBatchSpawn("agy", ["acp"], "win32", "", undefined, ".exe;.cmd", {
                extraWinLocalDirs: ACP_EXTRA_WIN_LOCAL_DIRS,
            });
            expect(resolved.command).toBe(agyExe);
            expect(resolved.args).toEqual(["acp"]);
            expect(resolved.isBatch).toBe(false);
        } finally {
            if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
            else process.env.LOCALAPPDATA = prevLocalAppData;
        }
    });
});
